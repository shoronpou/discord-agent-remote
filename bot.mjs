#!/usr/bin/env node
/**
 * bot.mjs — Discord Agent Remote: スマホの Discord DM から自宅 PC の Claude Code へ指示し、進捗を見て、ツール実行を承認する bot
 *
 * 外部 npm 依存ゼロ（Node 24 の WebSocket / fetch / FormData / node:sqlite だけ）。
 * Discord の Gateway v10・Interactions・Components v2・Rate Limits の公式ドキュメントに合わせて実装している。
 *
 * 層:
 *   1. Gateway   … v10 WebSocket。Hello→jitter付き Heartbeat→Identify/Resume、ACK 欠落（zombie）検知、
 *                  op7 Reconnect、op9 Invalid Session、致命的 close code では再接続しない
 *   2. 認可・安全 … 本人の User ID だけ（メッセージもボタンも）。
 *                  危険語・書き込みレーンは承認カード（Components v2）を経由。承認は SHA-256 で束縛・1回限り・期限つき
 *   3. 管制      … N→1 デバウンス集約、claude CLI へ引数配列で dispatch（シェル連結しない・runner.mjs）、同時実行数の制限
 *   4. 通知      … 1タスク1カード（DM）／1タスク1スレッド（私設サーバー）、同じメッセージを edit で進捗更新、
 *                  完了時だけ新しいメッセージ（＝スマホに通知）、差分プレビュー（```diff と .diff 添付）
 *   追加: 音声メッセージのローカル文字起こし（任意・faster-whisper）、Modal 長文入力、SQLite（WAL）で再起動後も状態維持、
 *         127.0.0.1 だけの /health と /permission（Claude Code の PermissionRequest hook の受け口）
 *
 * 使い方:
 *   node bot.mjs              # 常駐
 *   node bot.mjs --self-test
 *   node bot.mjs --check      # 設定と Discord への疎通だけ確かめて終わる（token は表示しない）
 * 秘密情報は状態ディレクトリの .env（README 参照）。repo には置かない。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TaskRunner, LANE_PROFILES, LANES, recentContext, wrapPrompt } from './runner.mjs';

export { TaskRunner, LANES, recentContext, wrapPrompt };
const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 状態ディレクトリ（.env・config.json・SQLite・結果）。環境変数 DISCORD_AGENT_HOME で変えられる */
export function defaultStateDir(env = process.env, platform = process.platform, home = os.homedir()) {
  if (env.DISCORD_AGENT_HOME) return env.DISCORD_AGENT_HOME;
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'discord-agent-remote');
  return path.join(home, '.discord-agent-remote');
}
export const STATE_DIR = defaultStateDir();
export const API_BASE = 'https://discord.com/api/v10';
export const HEALTH_PORT = 19995;

export const INTENTS = { GUILDS: 1 << 0, GUILD_MESSAGES: 1 << 9, DIRECT_MESSAGES: 1 << 12, MESSAGE_CONTENT: 1 << 15 };
export const MSG_FLAGS = { EPHEMERAL: 1 << 6, SUPPRESS_NOTIFICATIONS: 1 << 12, IS_VOICE_MESSAGE: 1 << 13, IS_COMPONENTS_V2: 1 << 15 };
export const CB = { MESSAGE: 4, DEFERRED_MESSAGE: 5, DEFERRED_UPDATE: 6, UPDATE_MESSAGE: 7, MODAL: 9 };
// opcodes-and-status-codes.mdx の Reconnect=false の行。これらで再接続すると同じ失敗を繰り返す
export const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
// 再接続はしてよいが Resume ではなく新しいセッション（Identify）にする
export const NEW_SESSION_CLOSE_CODES = new Set([4007, 4009]);

const REQUIRED_APPROVAL_LANES = ['act'];
// 個別承認は既知の組み込みツールだけ中継する。MCP等は入力schema・副作用が未知なので拒否する。
const RELAY_TOOL_NAMES = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell', 'Glob', 'Grep', 'WebFetch', 'WebSearch']);
const LANE_HELP = Object.fromEntries(Object.entries(LANE_PROFILES).map(([k, v]) => [k, v.help]));

const now = () => Date.now();
const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
const ts = () => new Date().toISOString();
function stableJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(',')}}`;
}
export const truncate = (s, n) => { s = String(s ?? ''); return s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`; };
const fmtDuration = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s}秒` : `${Math.floor(s / 60)}分${String(s % 60).padStart(2, '0')}秒`; };

let LOG_FILE = '';
/** 常駐時のログをファイルにも書く（5MB を超えたら 1 世代だけ退避） */
export function setLogFile(file) { LOG_FILE = file || ''; if (LOG_FILE) fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true }); }
function defaultLog(...a) {
  console.log(`[${ts()}]`, ...a);
  if (!LOG_FILE) return;
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 5 * 1024 * 1024) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    fs.appendFileSync(LOG_FILE, `[${ts()}] ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`);
  } catch { /* ログに書けなくても動作は続ける */ }
}

// ============================================================================
// 設定（秘密は状態ディレクトリの .env、それ以外は config.json）
// ============================================================================
export function parseEnvFile(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#')) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

export function loadConfig({ stateDir = STATE_DIR, env = process.env } = {}) {
  const envFile = path.join(stateDir, '.env');
  const fileEnv = fs.existsSync(envFile) ? parseEnvFile(fs.readFileSync(envFile, 'utf8')) : {};
  const get = (k) => env[k] || fileEnv[k] || '';
  let opts = {};
  const cfgFile = path.join(stateDir, 'config.json');
  if (fs.existsSync(cfgFile)) {
    try { opts = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch (e) { defaultLog(`config.json を読めない（既定値で続行）: ${e.message}`); }
  }
  const ids = (s) => String(s || '').split(/[,\s]+/).filter((x) => /^\d{17,20}$/.test(x));
  const token = get('DISCORD_AGENT_BOT_TOKEN');
  const applicationId = get('DISCORD_AGENT_APPLICATION_ID');
  const ownerIds = ids(get('DISCORD_AGENT_OWNER_IDS'));
  const allowedLanes = (opts.allowedLanes || LANES).filter((l) => LANES.includes(l));
  const cfg = {
    stateDir, envFile,
    token, applicationId, ownerIds,
    guildId: /^\d{17,20}$/.test(get('DISCORD_AGENT_GUILD_ID')) ? get('DISCORD_AGENT_GUILD_ID') : '',
    channelId: /^\d{17,20}$/.test(get('DISCORD_AGENT_CHANNEL_ID')) ? get('DISCORD_AGENT_CHANNEL_ID') : '',
    debounceMs: opts.debounceMs ?? 3000,
    debounceMaxMs: opts.debounceMaxMs ?? 15000,
    defaultLane: allowedLanes.includes(opts.defaultLane) ? opts.defaultLane : (allowedLanes.includes('act') ? 'act' : allowedLanes[0] || 'ask'),
    allowedLanes,
    approvalLanes: [...new Set([...REQUIRED_APPROVAL_LANES, ...(Array.isArray(opts.approvalLanes) ? opts.approvalLanes : [])])],
    approvalTtlMs: (opts.approvalTtlMinutes ?? 30) * 60_000,
    maxConcurrent: opts.maxConcurrent ?? 1,
    taskTimeoutMs: (opts.taskTimeoutMinutes ?? 40) * 60_000,
    maxPromptChars: opts.maxPromptChars ?? 6000,
    editIntervalMs: opts.editIntervalMs ?? 3000,
    registerCommands: opts.registerCommands ?? true,
    diffPreview: opts.diffPreview ?? true,
    ackReaction: opts.ackReaction ?? true,
    // 音声メッセージの文字起こし（任意）。faster-whisper の入った Python を voice.python に指定したときだけ使う
    voice: {
      enabled: opts.voice?.enabled ?? false,
      model: opts.voice?.model || 'large-v3-turbo',
      python: opts.voice?.python || (process.platform === 'win32' ? 'python' : 'python3'),
      maxBytes: opts.voice?.maxBytes ?? 25 * 1024 * 1024,
    },
    healthPort: opts.healthPort ?? HEALTH_PORT,
    // claude の起動コマンド（配列。例: ["claude"] や ["C:/path/to/claude.exe"]）。環境変数 DISCORD_AGENT_CLAUDE でも指定できる
    permissionMode: (get('DISCORD_AGENT_PERMISSION_MODE') || opts.permissionMode || 'default'),
    claudeCommand: Array.isArray(opts.claudeCommand) && opts.claudeCommand.length ? opts.claudeCommand.map(String)
      : [get('DISCORD_AGENT_CLAUDE') || (typeof opts.claudeCommand === 'string' && opts.claudeCommand) || 'claude'],
    // claude を動かす作業ディレクトリ。未指定なら bot を起動したときのカレントディレクトリ
    workDir: path.resolve(String(get('DISCORD_AGENT_WORKDIR') || opts.workDir || process.cwd())),
    outDir: path.join(stateDir, 'out'),
    logFile: opts.logFile === false ? '' : path.join(stateDir, 'logs', 'bot.log'),
  };
  // 作業ディレクトリと状態ディレクトリ（.env を含む）が包含関係にあると、claude が .env を許可確認なしで読める
  const inside = (a, b) => { const r = path.relative(path.resolve(a), path.resolve(b)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
  cfg.workDirProblem = inside(cfg.workDir, stateDir) || inside(stateDir, cfg.workDir)
    ? 'workDir と状態ディレクトリが重なっている（.env に claude が触れる）。workDir を別の場所にする' : '';
  cfg.configured = Boolean(token && /^\d{17,20}$/.test(applicationId) && ownerIds.length) && !cfg.workDirProblem;
  cfg.intents = INTENTS.DIRECT_MESSAGES | (cfg.channelId ? INTENTS.GUILDS | INTENTS.GUILD_MESSAGES | INTENTS.MESSAGE_CONTENT : 0);
  return cfg;
}

// ============================================================================
// 安全柵: 危険度判定・レーン指定
// ============================================================================

const RISK_RULES = [
  { kind: 'outward', label: '外部送信・公開・購入・提出', re: /(送信|送って|送っといて|メール(を|で)?(送|出)|返信して|投稿|公開|デプロイ|プッシュ|提出|購入|買って|注文|解約|申し込|\bpublish|\bdeploy|\bgit\s+push|\bpush\b|\bsubmit|\bbuy\b|\bpurchase|\border\b|\bunsubscribe|\bsend\b|\bpost\s+(to|on)\b|\btweet|\bemail\s+(to|him|her|them)\b)/i },
  { kind: 'destructive', label: '削除・上書き', re: /(削除|消して|消去|捨てて|上書き|初期化|\bdelete|\bremove\b|\brm\s|\brmdir|\bdel\s|\bdrop\s+table|\btruncate|reset\s+--hard|force[\s-]?push|--force\b|\boverwrite|\bwipe\b|\bformat\s+[a-z]:)/i },
  { kind: 'credential', label: '認証情報', re: /(トークン|パスワード|認証情報|秘密鍵|\btoken|\bpassword|\bapi[\s_-]?key|\bsecret|\bcredential)/i },
];

export function assessRisk(prompt, lane, cfg) {
  const reasons = [];
  let level = 'none';
  for (const r of RISK_RULES) if (r.re.test(prompt)) { reasons.push(r.label); level = 'high'; }
  if (REQUIRED_APPROVAL_LANES.includes(lane) || (cfg.approvalLanes || []).includes(lane)) {
    reasons.push(`ファイルを書き換えるレーン（${lane}）`);
    if (level === 'none') level = 'moderate';
  }
  return { needsApproval: reasons.length > 0, reasons, level };
}

/** 先頭の「!ask 」「ask: 」でレーンを指定できる。指定が無ければ既定レーン */
export function parseLanePrefix(text, cfg) {
  const m = String(text || '').match(/^\s*(?:!|／|\/)?([a-z][a-z0-9-]*)\s*[:：]?\s+([\s\S]+)$/i);
  if (m && /^[!／/]/.test(text.trim()) && cfg.allowedLanes.includes(m[1].toLowerCase())) {
    return { lane: m[1].toLowerCase(), prompt: m[2].trim() };
  }
  const m2 = String(text || '').match(/^\s*([a-z][a-z0-9-]*)\s*[:：]\s*([\s\S]+)$/i);
  if (m2 && cfg.allowedLanes.includes(m2[1].toLowerCase())) return { lane: m2[1].toLowerCase(), prompt: m2[2].trim() };
  return { lane: cfg.defaultLane, prompt: String(text || '').trim() };
}

// ============================================================================
// 永続化（node:sqlite・WAL）。再起動後も承認待ち・実行中の記録・Gateway セッションを保つ
// ============================================================================
export class StateStore {
  constructor(file, DatabaseSync) {
    this.file = file;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, status TEXT NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS approvals(nonce TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, binding TEXT NOT NULL,
        expires_at INTEGER NOT NULL, status TEXT NOT NULL, decided_by TEXT, decided_at INTEGER);
      CREATE TABLE IF NOT EXISTS audit(ts INTEGER NOT NULL, kind TEXT NOT NULL, json TEXT NOT NULL);
    `);
  }
  static async open(file) {
    const { DatabaseSync } = await import('node:sqlite');
    return new StateStore(file, DatabaseSync);
  }
  getKv(k) { return this.db.prepare('SELECT v FROM kv WHERE k=?').get(k)?.v ?? null; }
  setKv(k, v) { this.db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v == null ? null : String(v)); }
  saveTask(task) {
    task.updatedAt = now();
    this.db.prepare('INSERT INTO tasks(id,status,json,updated_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,json=excluded.json,updated_at=excluded.updated_at')
      .run(task.id, task.status, JSON.stringify(task), task.updatedAt);
    return task;
  }
  getTask(id) { const r = this.db.prepare('SELECT json FROM tasks WHERE id=?').get(id); return r ? JSON.parse(r.json) : null; }
  listTasks(statuses, limit = 20) {
    const rows = statuses
      ? this.db.prepare(`SELECT json FROM tasks WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY updated_at DESC LIMIT ?`).all(...statuses, limit)
      : this.db.prepare('SELECT json FROM tasks ORDER BY updated_at DESC LIMIT ?').all(limit);
    return rows.map((r) => JSON.parse(r.json));
  }
  createApproval({ taskId, kind, binding, ttlMs }) {
    const nonce = crypto.randomBytes(8).toString('hex');
    this.db.prepare('INSERT INTO approvals(nonce,task_id,kind,binding,expires_at,status) VALUES(?,?,?,?,?,?)')
      .run(nonce, taskId, kind, binding, now() + ttlMs, 'pending');
    return { nonce, taskId, kind, binding, expiresAt: now() + ttlMs, status: 'pending' };
  }
  getApproval(nonce) {
    const r = this.db.prepare('SELECT * FROM approvals WHERE nonce=?').get(nonce);
    return r ? { nonce: r.nonce, taskId: r.task_id, kind: r.kind, binding: r.binding, expiresAt: r.expires_at, status: r.status, decidedBy: r.decided_by } : null;
  }
  listPendingApprovals() {
    return this.db.prepare("SELECT nonce FROM approvals WHERE status='pending' AND expires_at>? ORDER BY expires_at").all(now()).map((r) => this.getApproval(r.nonce));
  }
  /** pending → status へ1回だけ変える（二重押しは changes=0 で弾く） */
  decideApproval(nonce, status, by) {
    return this.db.prepare("UPDATE approvals SET status=?, decided_by=?, decided_at=? WHERE nonce=? AND status='pending'").run(status, by, now(), nonce).changes === 1;
  }
  audit(kind, obj = {}) { this.db.prepare('INSERT INTO audit(ts,kind,json) VALUES(?,?,?)').run(now(), kind, JSON.stringify(obj)); }
  close() { try { this.db.close(); } catch { /* 既に閉じている */ } }
}

export function approvalBinding(task, kind) {
  return sha256(stableJson({ kind, taskId: task.id, lane: task.lane, prompt: task.prompt, authorId: task.authorId }));
}

// ============================================================================
// REST（429 は retry_after だけ待って再試行。5xx は指数バックオフ）
// ============================================================================
export class DiscordHttpError extends Error {
  constructor(status, body, route) { super(`Discord API ${status} ${route}: ${truncate(body, 300)}`); this.status = status; this.body = body; }
}

export class RestClient {
  constructor({ token, fetchImpl = globalThis.fetch, sleep = sleepReal, log = defaultLog, maxRetries = 4, base = API_BASE }) {
    Object.assign(this, { token, fetchImpl, sleep, log, maxRetries, base });
  }
  async request(method, route, { body, files, auth = true } = {}) {
    for (let attempt = 0; ; attempt++) {
      const headers = { 'User-Agent': 'DiscordBot (https://github.com/shoronpou/discord-agent-remote, 1.0)' };
      if (auth) headers.Authorization = `Bot ${this.token}`;
      const init = { method, headers };
      if (files?.length) {
        const fd = new FormData();
        fd.append('payload_json', JSON.stringify(body ?? {}));
        files.forEach((f, i) => fd.append(`files[${i}]`, new Blob([f.data], { type: f.type || 'text/plain' }), f.name));
        init.body = fd;
      } else if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const res = await this.fetchImpl(this.base + route, init);
      if (res.status === 429 && attempt < this.maxRetries) {
        let j = {};
        try { j = await res.json(); } catch { /* 本文なし */ }
        const sec = Number(j.retry_after ?? res.headers?.get?.('retry-after') ?? 1);
        this.log(`429 ${route}: ${sec}s 待って再試行${j.global ? '（global）' : ''}`);
        await this.sleep(Math.ceil(sec * 1000) + 50);
        continue;
      }
      if (res.status >= 500 && attempt < this.maxRetries) { await this.sleep(500 * 2 ** attempt); continue; }
      if (!res.ok) throw new DiscordHttpError(res.status, await res.text().catch(() => ''), `${method} ${route}`);
      if (res.status === 204) return null;
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    }
  }
  get(r) { return this.request('GET', r); }
  post(r, body, files) { return this.request('POST', r, { body, files }); }
  patch(r, body, files) { return this.request('PATCH', r, { body, files }); }
  put(r, body) { return this.request('PUT', r, { body }); }
  /** interaction の callback は 3 秒以内。token 不要の経路 */
  callback(interaction, data) { return this.request('POST', `/interactions/${interaction.id}/${interaction.token}/callback`, { body: data, auth: false }); }
}

// ============================================================================
// Gateway v10
// ============================================================================
export class GatewayClient {
  constructor({ token, intents, rest, store = null, WebSocketImpl = globalThis.WebSocket, random = Math.random, log = defaultLog,
    onDispatch = () => {}, onState = () => {}, gatewayUrl = null, backoffBaseMs = 1000, invalidSessionDelayMs = null }) {
    Object.assign(this, { token, intents, rest, store, WebSocketImpl, random, log, onDispatch, onState, backoffBaseMs, invalidSessionDelayMs });
    this.baseUrl = gatewayUrl;
    this.ws = null;
    this.state = 'idle';
    this.seq = store ? Number(store.getKv('gw_seq')) || null : null;
    this.sessionId = store?.getKv('gw_session') || null;
    this.resumeUrl = store?.getKv('gw_resume_url') || null;
    this.attempts = 0;
    this.stopped = false;
    this.fatalCode = null;
    this.hbTimer = null; this.hbFirst = null; this.reconnectTimer = null;
    this.acked = true; this.lastAckAt = null; this.user = null;
  }
  setState(s) { if (this.state !== s) { this.state = s; this.onState(s); } }
  async start() {
    this.stopped = false;
    if (!this.baseUrl) {
      const g = await this.rest.get('/gateway/bot');
      this.baseUrl = g.url;
      this.log(`gateway: url 取得・session_start_limit remaining=${g.session_start_limit?.remaining}`);
    }
    this.connect(Boolean(this.sessionId && this.resumeUrl));
  }
  connect(resume) {
    const base = resume && this.resumeUrl ? this.resumeUrl : this.baseUrl;
    const url = `${base.replace(/\/+$/, '')}/?v=10&encoding=json`;
    this.wantResume = resume;
    this.setState(resume ? 'resuming' : 'connecting');
    const ws = new this.WebSocketImpl(url);
    this.ws = ws;
    ws.addEventListener('message', (ev) => this.onRaw(ws, ev.data));
    ws.addEventListener('close', (ev) => this.onClose(ws, ev.code, ev.reason));
    ws.addEventListener('error', () => { /* close が続いて来るので、そちらで扱う */ });
  }
  send(payload) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(payload));
  }
  persist() {
    if (!this.store) return;
    this.store.setKv('gw_seq', this.seq);
    this.store.setKv('gw_session', this.sessionId);
    this.store.setKv('gw_resume_url', this.resumeUrl);
  }
  onRaw(ws, data) {
    if (ws !== this.ws) return;
    let p;
    try { p = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8')); } catch { return; }
    if (p.s != null) this.seq = p.s;
    switch (p.op) {
      case 10: { // Hello
        this.startHeartbeat(p.d.heartbeat_interval);
        if (this.wantResume && this.sessionId) {
          this.send({ op: 6, d: { token: this.token, session_id: this.sessionId, seq: this.seq } });
        } else {
          this.setState('identifying');
          this.send({ op: 2, d: { token: this.token, intents: this.intents, properties: { os: process.platform, browser: 'discord-agent-remote', device: 'discord-agent-remote' } } });
        }
        break;
      }
      case 11: this.acked = true; this.lastAckAt = now(); break;
      case 1: this.sendHeartbeat(); break; // Heartbeat Request
      case 7: this.log('gateway: op7 Reconnect → Resume'); this.reconnect(true, 0); break;
      case 9: {
        const resumable = p.d === true;
        this.log(`gateway: op9 Invalid Session（resumable=${resumable}）`);
        if (!resumable) { this.sessionId = null; this.resumeUrl = null; this.seq = null; this.persist(); }
        const delay = this.invalidSessionDelayMs ?? Math.round(1000 + this.random() * 4000);
        this.reconnect(resumable, delay);
        break;
      }
      case 0: {
        if (p.t === 'READY') {
          this.sessionId = p.d.session_id; this.resumeUrl = p.d.resume_gateway_url; this.user = p.d.user;
          this.attempts = 0; this.setState('ready');
          this.log(`gateway: READY as ${p.d.user?.username}（session 保存）`);
        } else if (p.t === 'RESUMED') {
          this.attempts = 0; this.setState('ready');
          this.log('gateway: RESUMED');
        }
        this.persist();
        try { this.onDispatch(p.t, p.d); } catch (e) { this.log(`dispatch 例外 ${p.t}: ${e.stack || e.message}`); }
        break;
      }
      default: break;
    }
  }
  sendHeartbeat() { this.send({ op: 1, d: this.seq ?? null }); }
  startHeartbeat(interval) {
    this.stopHeartbeat();
    this.acked = true;
    const beat = () => {
      if (!this.acked) { // 前の Heartbeat に ACK が来ていない = zombie 接続。1000/1001 以外で閉じて Resume
        this.log('gateway: Heartbeat ACK 欠落（zombie）→ Resume');
        this.reconnect(true, 0);
        return;
      }
      this.acked = false;
      this.sendHeartbeat();
    };
    this.hbFirst = setTimeout(() => { beat(); this.hbTimer = setInterval(beat, interval); }, Math.floor(interval * this.random()));
  }
  stopHeartbeat() { clearTimeout(this.hbFirst); clearInterval(this.hbTimer); this.hbFirst = this.hbTimer = null; }
  reconnect(resume, delayMs) {
    this.stopHeartbeat();
    const old = this.ws; this.ws = null;
    try { old?.close(4000, 'reconnect'); } catch { /* 既に閉じている */ }
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    this.setState('backoff');
    this.reconnectTimer = setTimeout(() => this.connect(resume && Boolean(this.sessionId)), delayMs);
  }
  onClose(ws, code, reason) {
    if (ws !== this.ws) return;
    this.stopHeartbeat();
    this.ws = null;
    if (this.stopped) return;
    if (FATAL_CLOSE_CODES.has(code)) {
      this.fatalCode = code;
      this.setState('fatal');
      this.log(`gateway: close ${code}（${reason || ''}）は再接続しても直らないので停止。4004=token 不正、4014=Portal で intent が無効`);
      return;
    }
    let resume = Boolean(this.sessionId);
    if (NEW_SESSION_CLOSE_CODES.has(code)) { this.sessionId = null; this.resumeUrl = null; this.seq = null; this.persist(); resume = false; }
    const delay = Math.min(60_000, this.backoffBaseMs * 2 ** Math.min(this.attempts, 6)) * (0.5 + this.random() / 2);
    this.attempts++;
    this.log(`gateway: close ${code} → ${Math.round(delay)}ms 後に ${resume ? 'Resume' : 'Identify'}`);
    this.reconnect(resume, delay);
  }
  stop() {
    this.stopped = true;
    this.stopHeartbeat();
    clearTimeout(this.reconnectTimer);
    // 1000/1001 で閉じるとセッションが消える。再起動後に Resume できるよう 4000 で閉じる
    try { this.ws?.close(4000, 'shutdown'); } catch { /* 無視 */ }
    this.ws = null;
    this.setState('stopped');
  }
}

// ============================================================================
// Components v2（IS_COMPONENTS_V2 のメッセージは content/embeds を持てない）
// ============================================================================
export const V2 = {
  container: (components, accent) => ({ type: 17, ...(accent != null ? { accent_color: accent } : {}), components }),
  text: (content) => ({ type: 10, content: truncate(content, 3800) }),
  sep: () => ({ type: 14, divider: true, spacing: 1 }),
  row: (...components) => ({ type: 1, components }),
  button: (label, customId, style = 2, disabled = false) => ({ type: 2, style, label: truncate(label, 80), custom_id: customId, ...(disabled ? { disabled: true } : {}) }),
};
const COLORS = { run: 0x5865F2, ok: 0x57F287, warn: 0xFEE75C, bad: 0xED4245, gray: 0x99AAB5 };
const SPIN = ['◐', '◓', '◑', '◒'];
const quote = (s) => String(s).split('\n').map((l) => `> ${l}`).join('\n');

export function approvalCard(task, approval, risk, state = 'pending', decidedBy = null) {
  const unix = Math.floor(approval.expiresAt / 1000);
  const head = {
    pending: `### ⚠️ 承認待ち — ${risk.reasons.join('・')}`,
    approved: `### ✅ 承認済み — 実行キューへ（<@${decidedBy}>）`,
    rejected: `### ⛔ 却下 — 実行しません（<@${decidedBy}>）`,
    expired: '### ⌛ 期限切れ — 実行しません',
  }[state];
  const accent = state === 'pending' ? (risk.level === 'high' ? COLORS.bad : COLORS.warn) : state === 'approved' ? COLORS.ok : COLORS.gray;
  const pending = state === 'pending';
  return {
    flags: MSG_FLAGS.IS_COMPONENTS_V2,
    allowed_mentions: { parse: [] },
    components: [V2.container([
      V2.text(head),
      V2.text(`**タスク** \`${task.id}\`　**レーン** \`${task.lane}\`\n**期限** <t:${unix}:R>\n-# この承認はローカル実行の許可だけ。削除・送信・公開・購入・解約の許可ではない`),
      V2.sep(),
      V2.text(quote(truncate(task.prompt, 1500))),
      V2.row(
        V2.button('承認して実行', `da:ap:${task.id}:${approval.nonce}`, 3, !pending),
        V2.button('却下', `da:rj:${task.id}:${approval.nonce}`, 4, !pending),
      ),
    ], accent)],
  };
}

export function statusCard(task, { tick = 0, logTail = '' } = {}) {
  const elapsed = task.startedAt ? fmtDuration((task.finishedAt || now()) - task.startedAt) : '';
  const icon = { queued: '🕒', awaiting_approval: '⚠️', running: SPIN[tick % SPIN.length], done: '✅', failed: '❌', cancelled: '⛔', interrupted: '⚡', refused: '🔴', expired: '⌛', rejected: '⛔' }[task.status] || '•';
  const label = { queued: '順番待ち', awaiting_approval: '承認待ち', running: '実行中', done: '完了', failed: '失敗', cancelled: '中止', interrupted: '中断（PC 側の再起動）', refused: '拒否', expired: '承認期限切れ', rejected: '却下' }[task.status] || task.status;
  const accent = { running: COLORS.run, done: COLORS.ok, failed: COLORS.bad, refused: COLORS.bad, queued: COLORS.gray, awaiting_approval: COLORS.warn }[task.status] ?? COLORS.gray;
  const parts = [
    V2.text(`### ${icon} ${label}${elapsed ? ` · ${elapsed}` : ''}`),
    V2.text(`**タスク** \`${task.id}\`　**レーン** \`${task.lane}\`${task.voice ? '　🎤 音声から' : ''}`),
    V2.text(quote(truncate(task.prompt, 600))),
  ];
  if (task.status === 'running' && logTail) parts.push(V2.sep(), V2.text(`-# 最新ログ\n\`\`\`\n${truncate(logTail, 700).replace(/```/g, "'''")}\n\`\`\``));
  if (task.summary) parts.push(V2.sep(), V2.text(truncate(task.summary, 1800)));
  const buttons = [];
  if (['running', 'queued'].includes(task.status)) buttons.push(V2.button('中止', `da:cx:${task.id}`, 4));
  if (['failed', 'interrupted', 'cancelled'].includes(task.status)) buttons.push(V2.button('もう一度', `da:rr:${task.id}`, 1));
  if (buttons.length) parts.push(V2.row(...buttons));
  return { flags: MSG_FLAGS.IS_COMPONENTS_V2, allowed_mentions: { parse: [] }, components: [V2.container(parts, accent)] };
}

export function taskModal(prefill = '') {
  return {
    type: CB.MODAL,
    data: {
      custom_id: 'da:modal',
      title: 'Claude Code へ指示（長文）',
      components: [
        { type: 18, label: '指示', description: '改行・長文OK', component: { type: 4, custom_id: 'prompt', style: 2, min_length: 1, max_length: 4000, required: true, value: prefill || undefined, placeholder: '例: 今日のメールから締切を抜き出して一覧に' } },
        { type: 18, label: 'レーン（空なら既定）', description: 'act（要承認・既定）/ ask（読み取り専用）', component: { type: 4, custom_id: 'lane', style: 1, required: false, max_length: 20, placeholder: 'act' } },
      ],
    },
  };
}

/** Modal submit の値を取り出す（Label(18)→component と、旧来の Action Row(1)→components の両方に対応） */
export function modalValues(data) {
  const out = {};
  const walk = (c) => {
    if (!c) return;
    if (c.type === 4 && c.custom_id) out[c.custom_id] = c.value ?? '';
    if (c.component) walk(c.component);
    for (const x of c.components || []) walk(x);
  };
  for (const c of data?.components || []) walk(c);
  return out;
}

export const COMMANDS = [
  { name: 'task', description: '自宅PCの Claude Code に指示する', options: [
    { type: 3, name: 'prompt', description: '指示（長文は /form）', required: true, max_length: 4000 },
    { type: 3, name: 'lane', description: 'レーン（省略で既定）', required: false, choices: LANES.map((l) => ({ name: truncate(`${l} — ${LANE_HELP[l]}`, 100), value: l })) },
  ] },
  { name: 'form', description: '長文入力フォームを開く' },
  { name: 'status', description: '実行中・順番待ち・承認待ちと接続状態' },
  { name: 'approve', description: '承認待ちのカードを出し直す' },
  { name: 'cancel', description: 'タスクを中止する', options: [{ type: 3, name: 'task_id', description: 'タスクID（t_...）', required: true }] },
  { name: 'help', description: '使い方' },
].map((c) => ({ ...c, type: 1, contexts: [0, 1], integration_types: [0], default_member_permissions: '0' }));

// 実行（claude CLI の起動・結果の判定は runner.mjs）は上で import している。

// ============================================================================
// 差分プレビュー
// ============================================================================
function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, '-c', 'core.quotepath=false', ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : '';
}
export function snapshotRepo(repo) { return { head: git(repo, ['rev-parse', 'HEAD']).trim(), dirty: new Set(git(repo, ['status', '--porcelain']).split('\n').filter(Boolean)) }; }

/** タスク中に変わったファイルの差分（開始時 HEAD との比較。開始前から変わっていた行は除く） */
export function diffSince(repo, snap) {
  if (!snap?.head) return '';
  const after = git(repo, ['status', '--porcelain']).split('\n').filter(Boolean);
  const changedByStatus = after.filter((l) => !snap.dirty.has(l)).map((l) => l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop());
  const committed = git(repo, ['diff', '--name-only', snap.head, 'HEAD']).split('\n').filter(Boolean);
  const files = [...new Set([...changedByStatus, ...committed])].filter(Boolean).slice(0, 50);
  if (!files.length) return '';
  // 本体の index は触らない（git add -N をしない）。未追跡ファイルは --no-index で個別に差分を作る
  const untracked = new Set(git(repo, ['ls-files', '--others', '--exclude-standard', '--', ...files]).split('\n').filter(Boolean));
  let out = git(repo, ['diff', snap.head, '--', ...files.filter((f) => !untracked.has(f))]);
  for (const f of untracked) {
    const r = spawnSync('git', ['-C', repo, 'diff', '--no-index', '--', '/dev/null', f], { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    out += r.stdout || '';
  }
  return out;
}

export function diffMessage(diffText, title) {
  const stat = { add: 0, del: 0, files: 0 };
  for (const l of diffText.split('\n')) {
    if (l.startsWith('diff --git')) stat.files++;
    else if (l.startsWith('+') && !l.startsWith('+++')) stat.add++;
    else if (l.startsWith('-') && !l.startsWith('---')) stat.del++;
  }
  const head = `**🧾 差分プレビュー — ${title}**（${stat.files}ファイル・+${stat.add} −${stat.del}）\n`;
  const body = diffText.replace(/```/g, "'''");
  const fits = head.length + body.length + 12 <= 1990;
  const content = fits ? `${head}\`\`\`diff\n${body}\n\`\`\`` : `${head}\`\`\`diff\n${truncate(body, 1990 - head.length - 40)}\n\`\`\`\n-# 全文は添付の .diff`;
  return { content, files: fits ? [] : [{ name: 'changes.diff', data: diffText, type: 'text/x-diff' }], stat };
}

// ============================================================================
// 音声メッセージ（ローカル faster-whisper。音声を PC の外へ出さない）
// ============================================================================
export function isAudioAttachment(att, message) {
  return Boolean((message?.flags & MSG_FLAGS.IS_VOICE_MESSAGE) || /^audio\//.test(att?.content_type || '') || /\.(ogg|oga|opus|m4a|mp3|wav)$/i.test(att?.filename || ''));
}

export async function transcribeFile(file, cfg, spawnImpl = spawn) {
  const script = path.join(HERE, 'voice_transcribe.py');
  return new Promise((resolve, reject) => {
    const child = spawnImpl(cfg.voice.python, ['-I', script, '--model', cfg.voice.model, file], { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => child.kill(), 5 * 60_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`文字起こし失敗 rc=${code}: ${truncate(err.trim().split('\n').pop(), 200)}`));
      try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { reject(new Error('文字起こしの出力を読めない')); }
    });
  });
}

// ============================================================================
// 本体（オーケストレーター）
// ============================================================================
export class DiscordAgentBot {
  constructor(cfg, deps = {}) {
    this.cfg = cfg;
    this.log = deps.log || defaultLog;
    this.store = deps.store;
    this.rest = deps.rest || new RestClient({ token: cfg.token, log: this.log, fetchImpl: deps.fetchImpl });
    this.runner = deps.runner || new TaskRunner({ cfg, log: this.log });
    this.transcribe = deps.transcribe || ((file) => transcribeFile(file, cfg));
    this.fetchImpl = deps.fetchImpl || globalThis.fetch;
    this.diffProvider = deps.diffProvider || null;
    this.gatewayFactory = deps.gatewayFactory || ((opts) => new GatewayClient(opts));
    this.owners = new Set(cfg.ownerIds.map(String));
    this.pendingAggregations = new Map();
    this.queue = [];
    this.running = new Map();
    this.toolApprovals = new Map();
    this.ourThreads = new Set(JSON.parse(this.store?.getKv('threads') || '[]'));
    this.botUserId = null;
    this.restored = false;
    this.startedAt = now();
    this.gateway = null;
  }

  isAuthorized(userId) { return this.owners.size > 0 && this.owners.has(String(userId)); }

  // ---------- Gateway ----------
  async start() {
    this.gateway = this.gatewayFactory({
      token: this.cfg.token, intents: this.cfg.intents, rest: this.rest, store: this.store, log: this.log,
      onDispatch: (t, d) => this.onDispatch(t, d),
      onState: (state) => { if (state !== 'ready') this.denyToolApprovals(null, 'Discord connection unavailable'); },
    });
    await this.gateway.start();
  }
  stop() { this.denyToolApprovals(null, 'Bot stopped'); this.gateway?.stop(); for (const id of this.running.keys()) this.runner.kill(id); }

  denyToolApprovals(taskId, reason) {
    for (const pending of this.toolApprovals.values()) if (!taskId || pending.taskId === taskId) pending.finish(false, reason);
  }

  /** 正式なPermissionRequestのみ本人へ中継する。入力はメモリ限定で、DBにはhashだけ保存する。 */
  async handlePermissionHttp(req, res) {
    const answer = (allow, message = 'Permission denied', status = 200) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: allow ? { behavior: 'allow' } : { behavior: 'deny', message, interrupt: true } } }));
    };
    const taskId = String(req.headers['x-agent-task'] || '');
    const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const run = this.runner.permissionRuns?.get(taskId);
    const task = this.store.getTask(taskId);
    if (req.method !== 'POST' || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')
        || !run || !/^[a-f0-9]{64}$/.test(token) || token.length !== run.token.length
        || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(run.token))
        || task?.status !== 'running' || !this.isAuthorized(task.authorId)
        || (this.gateway && this.gateway.state !== 'ready')) { answer(false, 'Invalid permission request', 403); return; }
    const limit = 64 * 1024;
    if (Number(req.headers['content-length']) > limit) { answer(false, 'Request too large', 413); req.resume(); return; }
    let raw = ''; let size = 0;
    try {
      raw = await new Promise((resolve, reject) => {
        const chunks = [];
        const timer = setTimeout(() => reject(new Error('Body timeout')), 5000);
        req.on('data', chunk => {
          size += chunk.length;
          if (size > limit) { clearTimeout(timer); reject(new Error('Request too large')); }
          else chunks.push(chunk);
        });
        req.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')); });
        req.on('aborted', () => { clearTimeout(timer); reject(new Error('Request aborted')); });
        req.on('error', () => { clearTimeout(timer); reject(new Error('Request error')); });
      });
    } catch { answer(false, 'Invalid permission body', 400); return; }
    let payload;
    try { payload = JSON.parse(raw); } catch { answer(false, 'Invalid JSON', 400); return; }
    if (payload?.hook_event_name !== 'PermissionRequest' || !/^[A-Za-z0-9_.:-]{1,120}$/.test(payload.tool_name || '')
        || !payload.tool_input || typeof payload.tool_input !== 'object' || Array.isArray(payload.tool_input)) {
      answer(false, 'Invalid hook payload', 400); return;
    }
    if (!RELAY_TOOL_NAMES.has(payload.tool_name)) { answer(false, 'Unsupported tool permission cannot be forwarded'); return; }
    const input = JSON.stringify(payload.tool_input, null, 2);
    // 秘密値と認証対象ファイルはDiscordへ送らない。不明な秘密の完全検出は保証しない。
    const knownSecrets = [this.cfg.token, ...Object.entries(process.env).filter(([key]) => /TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY/i.test(key)).map(([, value]) => value)]
      .filter(value => typeof value === 'string' && value.length >= 8);
    const sensitive = /sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|(?:ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{12,}|\bAKIA[A-Z0-9]{16}\b|\bBearer\s+[A-Za-z0-9_.-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY|(?:password|passwd|api[_-]?key|(?:access[_-]?)?token|authorization|credential|secret)\s*["']?\s*[:=]\s*["']?[^\s"'}]{4,}|(?:^|[\\/ ."'])\.env(?:[\\/ ."']|$)|(?:^|[\\/"'])\.ssh[\\/]/i;
    const credentialFile = /(?:^|[\\/"'])\.?(?:credentials?|tokens?|secrets?)(?:[._-][A-Za-z0-9_-]+)*(?=[\\/"']|$)|(?:^|[\\/"'])\.(?:aws|gnupg)[\\/]|(?:^|[\\/"'])\.(?:npmrc|pypirc|netrc)(?=[\\/"']|$)|(?:^|[\\/"'])id_(?:rsa|ed25519|ecdsa)(?:\.[A-Za-z0-9]+)?(?=[\\/"']|$)/i;
    if (sensitive.test(input) || credentialFile.test(input) || knownSecrets.some(secret => input.includes(secret)) || input.includes(token)) {
      answer(false, 'Sensitive tool input cannot be shown in Discord'); return;
    }
    if (RISK_RULES.filter(rule => rule.kind === 'outward' || rule.kind === 'destructive').some(rule => rule.re.test(input))) {
      answer(false, 'Project policy requires local preparation or separate user action'); return;
    }
    if (res.destroyed || this.toolApprovals.size >= 8 || this.store.getTask(taskId)?.status !== 'running' || this.runner.permissionRuns?.get(taskId) !== run) {
      answer(false, 'Permission run no longer active'); return;
    }
    const inputHash = sha256(stableJson(payload.tool_input));
    const binding = sha256(stableJson({ task: approvalBinding(task, 'tool'), tool: payload.tool_name, inputHash }));
    const approval = this.store.createApproval({ taskId, kind: 'tool', binding, ttlMs: Math.min(this.cfg.approvalTtlMs, 300_000) });
    await new Promise(resolve => {
      const pending = { taskId, payload, inputHash, binding, approval, run, finish: null };
      pending.finish = (allow, reason = 'Permission denied', by = '') => {
        if (!this.toolApprovals.delete(approval.nonce)) return;
        clearTimeout(timer);
        this.store.decideApproval(approval.nonce, allow ? 'approved' : 'rejected', by);
        answer(allow, reason);
        resolve();
      };
      const timer = setTimeout(() => pending.finish(false, 'Permission approval expired'), Math.max(0, approval.expiresAt - now()));
      this.toolApprovals.set(approval.nonce, pending);
      run.onRevoke = () => this.denyToolApprovals(taskId, 'Task ended or cancelled');
      res.once('close', () => { if (!res.writableEnded) pending.finish(false, 'Permission connection closed'); });
      const fullInput = input.length <= 3000;
      const preview = fullInput ? `\n\`\`\`json\n${input.replace(/`/g, 'ˋ')}\n\`\`\`` : '\n操作の全文は添付JSON。全文を確認してから承認してください。';
      const card = { flags: MSG_FLAGS.IS_COMPONENTS_V2, allowed_mentions: { parse: [] }, components: [V2.container([
        V2.text(`### ツールの個別承認 — ${payload.tool_name}\nタスク: \`${taskId}\`\nこの操作1回だけを許可します。規約・安全判定の解除や永続的な許可ではありません。${preview}\nSHA-256: \`${inputHash}\`\n期限: <t:${Math.floor(approval.expiresAt / 1000)}:R>`),
        V2.row(V2.button('この操作を1回承認', `da:ta:${taskId}:${approval.nonce}`, 3), V2.button('却下', `da:td:${taskId}:${approval.nonce}`, 4)),
      ], COLORS.warn)] };
      this.rest.post(`/channels/${task.channelId}/messages`, card, fullInput ? undefined : [{ name: `tool-${approval.nonce}.json`, data: input, type: 'application/json' }])
        .catch(() => pending.finish(false, 'Could not deliver approval card'));
    });
  }

  onDispatch(t, d) {
    if (t === 'READY') { this.botUserId = d.user?.id; this.onReady().catch((e) => this.log(`READY 後処理の失敗: ${e.message}`)); }
    else if (t === 'MESSAGE_CREATE') this.handleMessage(d);
    else if (t === 'INTERACTION_CREATE') this.handleInteraction(d).catch((e) => this.log(`interaction 処理の失敗: ${e.message}`));
  }

  async onReady() {
    if (this.cfg.registerCommands && this.cfg.applicationId) {
      const hash = sha256(stableJson(COMMANDS));
      if (this.store.getKv('commands_hash') !== hash) {
        // この bot 専用の app なので一括上書き（PUT）でよい。他の bot の app には向けないこと
        await this.rest.put(`/applications/${this.cfg.applicationId}/commands`, COMMANDS);
        this.store.setKv('commands_hash', hash);
        this.log(`スラッシュコマンド ${COMMANDS.length} 個を登録`);
      }
    }
    if (!this.restored) { this.restored = true; await this.restoreAfterRestart(); }
  }

  /** 再起動前に走っていたタスクは「中断」にしてカードを直す（勝手に再実行しない）。承認待ちは SQLite にあるのでそのまま有効 */
  async restoreAfterRestart() {
    for (const approval of this.store.listPendingApprovals()) if (approval.kind === 'tool') this.store.decideApproval(approval.nonce, 'interrupted', '');
    for (const task of this.store.listTasks(['running', 'queued'], 50)) {
      task.status = 'interrupted';
      task.finishedAt = now();
      this.store.saveTask(task);
      await this.editStatus(task).catch(() => {});
    }
    for (const a of this.store.listTasks(['awaiting_approval'], 50)) {
      const pending = this.store.listPendingApprovals().some((p) => p.taskId === a.id);
      if (!pending) { a.status = 'expired'; this.store.saveTask(a); await this.editStatus(a).catch(() => {}); }
    }
  }

  // ---------- 受信: メッセージ（N→1 集約） ----------
  inScope(m) {
    if (!m.guild_id) return true; // DM
    return Boolean(this.cfg.channelId) && (m.channel_id === this.cfg.channelId || this.ourThreads.has(m.channel_id));
  }

  handleMessage(m) {
    if (!m?.author || m.author.bot || m.webhook_id || m.author.id === this.botUserId) return;
    if (!this.inScope(m)) return;
    if (!this.isAuthorized(m.author.id)) { this.store.audit('deny_message', { userId: m.author.id, channelId: m.channel_id }); return; }
    if (this.cfg.ackReaction) this.rest.put(`/channels/${m.channel_id}/messages/${m.id}/reactions/${encodeURIComponent('👀')}/@me`).catch(() => {});
    this.enqueueInboundMessage(m);
  }

  enqueueInboundMessage(m) {
    const key = m.channel_id;
    let agg = this.pendingAggregations.get(key);
    if (!agg) {
      agg = { channelId: m.channel_id, guildId: m.guild_id || null, author: m.author, messages: [], firstAt: now(), timer: null };
      this.pendingAggregations.set(key, agg);
    }
    agg.messages.push(m);
    clearTimeout(agg.timer);
    const wait = Math.max(0, Math.min(this.cfg.debounceMs, agg.firstAt + this.cfg.debounceMaxMs - now()));
    agg.timer = setTimeout(() => this.flush(key).catch((e) => this.log(`集約の処理に失敗: ${e.stack || e.message}`)), wait);
  }

  async flush(key) {
    const agg = this.pendingAggregations.get(key);
    this.pendingAggregations.delete(key);
    if (!agg?.messages.length) return null;
    const parts = [];
    let voice = false;
    for (const m of agg.messages) {
      const text = String(m.content ?? '').trim();
      if (text) parts.push(text);
      for (const att of m.attachments || []) {
        if (isAudioAttachment(att, m) && this.cfg.voice.enabled) {
          const t = await this.transcribeAttachment(att).catch((e) => ({ error: e.message }));
          if (t?.text) { parts.push(t.text.trim()); voice = true; }
          else parts.push(`[音声を文字にできなかった: ${t?.error || '不明'}]`);
        } else {
          parts.push(`[添付: ${att.filename} ${att.url}]`);
        }
      }
    }
    const merged = parts.join('\n').trim();
    if (!merged) return null;
    return this.createTask({ text: merged, channelId: agg.channelId, guildId: agg.guildId, authorId: agg.author.id,
      authorName: agg.author.username, sourceMessageId: agg.messages[0].id, voice, mergedCount: agg.messages.length });
  }

  async transcribeAttachment(att) {
    if (att.size > this.cfg.voice.maxBytes) throw new Error('音声が大きすぎる');
    const dir = path.join(this.cfg.stateDir, 'voice');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${Date.now()}_${String(att.id).replace(/\D/g, '')}${path.extname(att.filename || '.ogg') || '.ogg'}`);
    const res = await this.fetchImpl(att.url);
    if (!res.ok) throw new Error(`音声の取得に失敗 ${res.status}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    return this.transcribe(file);
  }

  // ---------- タスク生成 ----------
  newTaskId() { return `t_${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`; }

  async createTask({ text, lane: laneIn, channelId, guildId, authorId, authorName, sourceMessageId, voice = false, mergedCount = 1, retryOf = null }) {
    const parsed = laneIn ? { lane: laneIn, prompt: text } : parseLanePrefix(text, this.cfg);
    const lane = this.cfg.allowedLanes.includes(parsed.lane) ? parsed.lane : this.cfg.defaultLane;
    const task = {
      id: this.newTaskId(), lane, prompt: truncate(parsed.prompt, this.cfg.maxPromptChars), authorId: String(authorId), authorName,
      channelId, homeChannelId: channelId, guildId, voice, mergedCount, retryOf, status: 'queued', createdAt: now(),
    };
    // 私設サーバーのチャンネルなら 1タスク1スレッド（DM はスレッドを作れないので1タスク1カード）
    if (guildId && channelId === this.cfg.channelId) {
      try {
        const name = truncate(`🛰 ${task.prompt.replace(/\s+/g, ' ')}`, 90);
        const thread = sourceMessageId
          ? await this.rest.post(`/channels/${channelId}/messages/${sourceMessageId}/threads`, { name, auto_archive_duration: 1440 })
          : await this.rest.post(`/channels/${channelId}/threads`, { name, type: 11, auto_archive_duration: 1440 });
        task.channelId = thread.id;
        this.ourThreads.add(thread.id);
        this.store.setKv('threads', JSON.stringify([...this.ourThreads].slice(-500)));
      } catch (e) { this.log(`スレッドを作れない（チャンネルに直接書く）: ${e.message}`); }
    }
    const risk = assessRisk(task.prompt, lane, this.cfg);
    task.risk = risk;
    if (risk.needsApproval) {
      task.status = 'awaiting_approval';
      this.store.saveTask(task);
      const approval = this.store.createApproval({ taskId: task.id, kind: 'run', binding: approvalBinding(task, 'run'), ttlMs: this.cfg.approvalTtlMs });
      this.store.audit('approval_requested', { taskId: task.id, reasons: risk.reasons });
      const msg = await this.rest.post(`/channels/${task.channelId}/messages`, approvalCard(task, approval, risk));
      task.statusMessageId = msg?.id;
      this.store.saveTask(task);
      return task;
    }
    this.store.saveTask(task);
    await this.postStatus(task);
    this.enqueueRun(task);
    return task;
  }

  async postStatus(task) {
    const msg = await this.rest.post(`/channels/${task.channelId}/messages`, statusCard(task));
    task.statusMessageId = msg?.id;
    this.store.saveTask(task);
  }
  async editStatus(task, extra) {
    if (!task.statusMessageId) return;
    const card = statusCard(task, extra);
    delete card.flags; // 既に V2 のメッセージ。edit では components だけ送る
    await this.rest.patch(`/channels/${task.channelId}/messages/${task.statusMessageId}`, card);
  }

  // ---------- 実行キュー ----------
  enqueueRun(task) {
    task.status = 'queued';
    this.store.saveTask(task);
    this.queue.push(task.id);
    this.pump();
  }
  pump() {
    while (this.running.size < this.cfg.maxConcurrent && this.queue.length) {
      const id = this.queue.shift();
      const task = this.store.getTask(id);
      if (!task || task.status !== 'queued') continue;
      const p = this.execute(task).catch((e) => this.log(`実行の失敗 ${id}: ${e.stack || e.message}`)).finally(() => { this.running.delete(id); this.pump(); });
      this.running.set(id, p);
    }
  }

  async execute(task) {
    task.status = 'running'; task.startedAt = now();
    this.store.saveTask(task);
    this.store.audit('run_start', { taskId: task.id, lane: task.lane });
    const snap = this.cfg.diffPreview ? snapshotRepo(this.cfg.workDir) : null;
    let tick = 0; let lastLine = ''; let lastSent = '';
    const editTimer = setInterval(() => {
      tick++;
      const key = `${tick % SPIN.length}|${lastLine}|${Math.floor((now() - task.startedAt) / 10_000)}`;
      if (key === lastSent) return;
      lastSent = key;
      this.editStatus(task, { tick, logTail: lastLine }).catch(() => {});
    }, this.cfg.editIntervalMs);
    await this.editStatus(task, { tick, logTail: '起動中…' }).catch(() => {});
    let result;
    const recent = recentContext(this.store.listTasks(['done', 'failed'], 20), task, { outDir: this.cfg.outDir });
    try {
      result = await this.runner.run(task, { recent, onLine: (l) => { lastLine = l; } });
    } finally { clearInterval(editTimer); }
    const fresh = this.store.getTask(task.id) || task;
    task.finishedAt = now();
    task.exitCode = result.code;
    const output = result.output.trim();
    task.status = fresh.status === 'cancelled' || result.killed ? 'cancelled' : result.code === 0 && output ? 'done' : 'failed';
    task.summary = output ? truncate(output, 1500) + (result.code !== 0 && result.logTail ? `\n-# rc=${result.code}: ${truncate(result.logTail.split('\n').at(-1), 200)}` : '')
      :`-# 答えが無い（rc=${result.code}）。「もう一度」で同じ指示をやり直せる。最後のログ:\n\`\`\`\n${truncate(result.logTail || result.output, 900).replace(/```/g, "'''")}\n\`\`\``;
    task.outFile = result.outFile;
    this.store.saveTask(task);
    this.store.audit('run_end', { taskId: task.id, status: task.status, code: result.code, ms: result.durationMs });
    await this.editStatus(task).catch((e) => this.log(`完了カードの更新に失敗: ${e.message}`));
    // 完了は新しいメッセージにする（edit では通知が鳴らない。スマホに知らせるのはここだけ）
    const files = output.length > 1500 ? [{ name: `${task.id}.md`, data: output, type: 'text/markdown' }] : [];
    const doneText = `${task.status === 'done' ? '✅ 完了' : task.status === 'cancelled' ? '⛔ 中止' : '❌ 失敗'}: \`${task.id}\`（${fmtDuration(task.finishedAt - task.startedAt)}）${files.length ? ' — 全文は添付' : ''}`;
    await this.rest.post(`/channels/${task.channelId}/messages`, {
      content: doneText, allowed_mentions: { parse: [] },
      ...(task.statusMessageId ? { message_reference: { message_id: task.statusMessageId, fail_if_not_exists: false } } : {}),
    }, files).catch((e) => this.log(`完了通知の送信に失敗: ${e.message}`));
    if (this.cfg.diffPreview && task.status === 'done') await this.postDiff(task, snap).catch((e) => this.log(`差分プレビューの失敗: ${e.message}`));
    return task;
  }

  async postDiff(task, snap) {
    const diffText = this.diffProvider ? await this.diffProvider(task, snap) : diffSince(this.cfg.workDir, snap);
    if (!diffText.trim()) return;
    const msg = diffMessage(diffText, '作業ディレクトリ');
    await this.rest.post(`/channels/${task.channelId}/messages`, { content: msg.content, allowed_mentions: { parse: [] }, flags: MSG_FLAGS.SUPPRESS_NOTIFICATIONS }, msg.files);
  }

  cancelTask(taskId, by) {
    const task = this.store.getTask(taskId);
    if (!task) return { ok: false, msg: `\`${taskId}\` は見つからない` };
    if (!['running', 'queued', 'awaiting_approval'].includes(task.status)) return { ok: false, msg: `\`${taskId}\` は ${task.status}（中止できる状態ではない）` };
    const wasRunning = task.status === 'running';
    task.status = 'cancelled'; task.finishedAt = now();
    this.store.saveTask(task);
    this.store.audit('cancel', { taskId, by });
    this.queue = this.queue.filter((id) => id !== taskId);
    this.denyToolApprovals(taskId, 'Task cancelled');
    if (wasRunning) this.runner.kill(taskId);
    for (const a of this.store.listPendingApprovals()) if (a.taskId === taskId) this.store.decideApproval(a.nonce, 'cancelled', by);
    return { ok: true, task, msg: `⛔ \`${taskId}\` を中止した` };
  }

  // ---------- 受信: Interaction（スラッシュ・ボタン・Modal） ----------
  async handleInteraction(i) {
    const user = i.member?.user || i.user;
    const reply = (content, ephemeral = true) => this.rest.callback(i, { type: CB.MESSAGE, data: { content, flags: ephemeral ? MSG_FLAGS.EPHEMERAL : 0, allowed_mentions: { parse: [] } } });
    if (!user || !this.isAuthorized(user.id)) {
      this.store.audit('deny_interaction', { userId: user?.id, type: i.type, customId: i.data?.custom_id, command: i.data?.name });
      return reply('このボットは所有者専用です。');
    }
    const channelId = i.channel_id || i.channel?.id;
    if (i.type === 2) return this.handleCommand(i, user, channelId, reply);
    if (i.type === 3) return this.handleComponent(i, user, reply);
    if (i.type === 5 && i.data?.custom_id === 'da:modal') {
      const v = modalValues(i.data);
      const lane = (v.lane || '').trim().toLowerCase();
      if (lane && !this.cfg.allowedLanes.includes(lane)) return reply(`レーン \`${lane}\` は使えない。使えるのは: ${this.cfg.allowedLanes.join(', ')}`);
      await reply('📝 受け付けた。カードを出す。', true);
      return this.createTask({ text: v.prompt || '', lane: lane || null, channelId, guildId: i.guild_id || null, authorId: user.id, authorName: user.username });
    }
    return null;
  }

  async handleCommand(i, user, channelId, reply) {
    const opt = Object.fromEntries((i.data.options || []).map((o) => [o.name, o.value]));
    switch (i.data.name) {
      case 'task':
        await reply('📝 受け付けた。', true);
        return this.createTask({ text: String(opt.prompt || ''), lane: opt.lane || null, channelId, guildId: i.guild_id || null, authorId: user.id, authorName: user.username });
      case 'form':
        return this.rest.callback(i, taskModal());
      case 'status':
        return this.rest.callback(i, { type: CB.MESSAGE, data: this.statusPayload() });
      case 'approve': {
        const pend = this.store.listPendingApprovals().filter((a) => a.kind === 'run');
        await reply(pend.length ? `承認待ち ${pend.length} 件のカードを出し直す。` : '承認待ちは無い。', true);
        for (const a of pend.slice(0, 5)) {
          const task = this.store.getTask(a.taskId);
          if (task) await this.rest.post(`/channels/${task.channelId}/messages`, approvalCard(task, a, task.risk || { reasons: ['要承認'], level: 'moderate' }));
        }
        return null;
      }
      case 'cancel': {
        const r = this.cancelTask(String(opt.task_id || '').trim(), user.id);
        await reply(r.msg, !r.ok);
        if (r.ok) await this.editStatus(r.task).catch(() => {});
        return null;
      }
      case 'help':
      default:
        return reply(HELP_TEXT(this.cfg), true);
    }
  }

  statusPayload() {
    const run = this.store.listTasks(['running'], 5);
    const q = this.store.listTasks(['queued'], 5);
    const aw = this.store.listTasks(['awaiting_approval'], 5);
    const recent = this.store.listTasks(['done', 'failed', 'cancelled', 'interrupted'], 3);
    const line = (t) => `\`${t.id}\` ${t.lane} — ${truncate(t.prompt.replace(/\s+/g, ' '), 60)}`;
    const sec = (title, arr) => `**${title}（${arr.length}）**\n${arr.map(line).join('\n') || '-# なし'}`;
    return {
      flags: MSG_FLAGS.IS_COMPONENTS_V2 | MSG_FLAGS.EPHEMERAL,
      components: [V2.container([
        V2.text(`### 🛰 状態 — Gateway ${this.gateway?.state || '?'}・起動 <t:${Math.floor(this.startedAt / 1000)}:R>`),
        V2.text([sec('実行中', run), sec('順番待ち', q), sec('承認待ち', aw), sec('最近の結果', recent.map((t) => ({ ...t, lane: `${t.lane} ${t.status}` })))].join('\n')),
        V2.row(V2.button('📝 長文で指示', 'da:form', 1)),
      ], COLORS.run)],
    };
  }

  async handleComponent(i, user, reply) {
    const id = String(i.data?.custom_id || '');
    if (id === 'da:form') return this.rest.callback(i, taskModal());
    const [, kind, taskId, nonce] = id.split(':');
    const task = this.store.getTask(taskId);
    if (!task) return reply('このタスクは記録に無い。');
    if (kind === 'ta' || kind === 'td') {
      const pending = this.toolApprovals.get(nonce);
      const approval = this.store.getApproval(nonce || '');
      if (!pending || !approval || approval.taskId !== taskId || approval.kind !== 'tool' || approval.status !== 'pending') return reply('この承認は無効または処理済み。');
      const valid = approval.expiresAt > now() && task.status === 'running' && this.runner.permissionRuns?.get(taskId) === pending.run
        && pending.inputHash === sha256(stableJson(pending.payload.tool_input))
        && approval.binding === sha256(stableJson({ task: approvalBinding(task, 'tool'), tool: pending.payload.tool_name, inputHash: pending.inputHash }));
      pending.finish(kind === 'ta' && valid, valid ? 'Denied by owner' : 'Permission request expired or changed', user.id);
      return reply(kind === 'ta' && valid ? 'このツール操作1回を承認した。' : 'このツール操作は実行しない。');
    }
    if (kind === 'cx') {
      const r = this.cancelTask(taskId, user.id);
      if (!r.ok) return reply(r.msg);
      const card = statusCard(r.task); delete card.flags;
      return this.rest.callback(i, { type: CB.UPDATE_MESSAGE, data: card });
    }
    if (kind === 'rr') {
      await reply('🔁 同じ指示で新しいタスクを作る（安全判定もやり直す）。');
      return this.createTask({ text: task.prompt, lane: task.lane, channelId: task.channelId, guildId: task.guildId, authorId: user.id, authorName: user.username, retryOf: task.id });
    }
    if (kind !== 'ap' && kind !== 'rj') return reply('不明なボタン。');
    const approval = this.store.getApproval(nonce || '');
    if (!approval || approval.taskId !== taskId || approval.kind !== 'run') {
      this.store.audit('deny_approval_unknown', { taskId, userId: user.id });
      return reply('この承認ボタンは無効（記録と一致しない）。');
    }
    if (approval.status !== 'pending') return reply(`このカードは処理済み（${approval.status}）。`);
    if (approval.expiresAt <= now()) {
      this.store.decideApproval(nonce, 'expired', user.id);
      task.status = 'expired'; this.store.saveTask(task);
      const card = approvalCard(task, approval, task.risk || { reasons: [], level: 'moderate' }, 'expired'); delete card.flags;
      return this.rest.callback(i, { type: CB.UPDATE_MESSAGE, data: card });
    }
    // 束縛の照合: 承認を求めた時点の (kind, task, lane, prompt, author) と今の記録が同じか
    if (approvalBinding(task, approval.kind) !== approval.binding) {
      this.store.decideApproval(nonce, 'deny_drift', user.id);
      this.store.audit('deny_approval_drift', { taskId, userId: user.id });
      return reply('承認を求めた後に内容が変わっているので実行しない（deny_drift）。');
    }
    const decision = kind === 'rj' ? 'rejected' : 'approved';
    if (!this.store.decideApproval(nonce, decision, user.id)) return reply('このカードは処理済み。');
    this.store.audit(`approval_${decision}`, { taskId, kind: approval.kind, by: user.id });
    task.status = decision === 'approved' ? 'queued' : 'rejected';
    this.store.saveTask(task);
    const card = approvalCard(task, approval, task.risk || { reasons: [], level: 'moderate' }, decision, user.id); delete card.flags;
    await this.rest.callback(i, { type: CB.UPDATE_MESSAGE, data: card });
    if (decision === 'approved') {
      const msg = await this.rest.post(`/channels/${task.channelId}/messages`, statusCard(task)).catch(() => null);
      task.statusMessageId = msg?.id || task.statusMessageId;
      this.store.saveTask(task);
      this.enqueueRun(task);
    }
    return null;
  }

  health() {
    const count = (s) => this.store.listTasks([s], 500).length;
    return {
      ok: true, service: 'discord-agent-remote', pid: process.pid, configured: this.cfg.configured,
      gateway: this.gateway?.state || 'standby', fatalCode: this.gateway?.fatalCode || null, botUser: this.gateway?.user?.username || null,
      permissionRelay: true, pendingToolApprovals: this.toolApprovals.size,
      lastAckAt: this.gateway?.lastAckAt || null, mode: this.cfg.channelId ? 'dm+guild-threads' : 'dm',
      tasks: { running: count('running'), queued: count('queued'), awaiting_approval: count('awaiting_approval') },
      defaultLane: this.cfg.defaultLane, registerCommands: this.cfg.registerCommands,
      startedAt: new Date(this.startedAt).toISOString(),
    };
  }
}

const HELP_TEXT = (cfg) => [
  '**🛰 Discord Agent Remote — 使い方**',
  `• このDMに普通に書けば指示になる。3秒以内の連投は1つにまとめる${cfg.voice?.enabled ? '。音声メッセージも文字にして使う' : ''}`,
  `• レーン指定: 先頭に \`!ask \` や \`ask: \`（act＝作業・要承認、ask＝読み取り専用。既定は \`${cfg.defaultLane}\`）`,
  '• `/task` 指示・`/form` 長文フォーム・`/status` 状態・`/approve` 承認待ちの出し直し・`/cancel` 中止',
  `• 承認が要るもの: 送信・公開・購入・提出・削除・認証情報の語、作業レーン（${cfg.approvalLanes.join(', ')}）`,
].join('\n');

// ============================================================================
// 常駐（standby → 設定が置かれたら接続）と /health
// ============================================================================
export function startHealthServer(getHealth, port, permissionHandler = null) {
  const server = http.createServer((req, res) => {
    if (req.url === '/permission' && permissionHandler) {
      Promise.resolve(permissionHandler(req, res)).catch(() => {
        if (!res.writableEnded && !res.destroyed) { res.writeHead(500); res.end(); }
      });
    } else if (req.url === '/health' || req.url === '/') {
      const body = JSON.stringify(getHealth());
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
    } else { res.writeHead(404); res.end(); }
  });
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server)); });
}

async function main() {
  const lock = path.join(STATE_DIR, 'bot.pid');
  fs.mkdirSync(STATE_DIR, { recursive: true });
  let cfg = loadConfig();
  setLogFile(cfg.logFile);
  const store = await StateStore.open(path.join(STATE_DIR, 'state.sqlite3'));
  let bot = null;
  const standby = { state: 'standby' };
  const health = () => (bot ? bot.health() : { ok: true, service: 'discord-agent-remote', pid: process.pid, configured: false, gateway: standby.state,
    hint: cfg.workDirProblem || `${cfg.envFile} が無いか不完全。README の Quick start を参照` });
  await startHealthServer(health, cfg.healthPort, (req, res) => bot ? bot.handlePermissionHttp(req, res) : Promise.reject(new Error('Bot unavailable')));
  fs.writeFileSync(lock, String(process.pid));
  defaultLog(`discord-agent-remote 起動 pid=${process.pid} health=http://127.0.0.1:${cfg.healthPort}/health`);
  const tryStart = async () => {
    cfg = loadConfig();
    if (!cfg.configured) return false;
    bot = new DiscordAgentBot(cfg, { store });
    try { await bot.start(); return true; } catch (e) { defaultLog(`接続に失敗（60秒後に再試行）: ${e.message}`); bot = null; standby.state = 'error'; return false; }
  };
  if (!(await tryStart())) {
    defaultLog(`standby: 設定待ち（${cfg.envFile}）`);
    const t = setInterval(async () => { if (await tryStart()) { clearInterval(t); defaultLog('設定を検出して接続した'); } }, 15_000);
  }
  const shutdown = () => { defaultLog('停止'); bot?.stop(); store.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

/**
 * PC 側から1回だけ動かす操作（ポートは開けない。常駐の bot とは別プロセスで、終われば抜ける）。
 *   --notify <file.md>  … 本人の DM（直近のタスクのチャンネル）へ報告を送る。長ければ .md 添付
 *     [--attach a,b]    … 完成物のファイルも同じメッセージに添付する（10個まで）
 */
async function operatorCli(argv) {
  const cfg = loadConfig();
  if (!cfg.configured) { console.error(cfg.workDirProblem || '未設定（.env）'); return 1; }
  const store = await StateStore.open(path.join(STATE_DIR, 'state.sqlite3'));
  const bot = new DiscordAgentBot(cfg, { store });
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
  try {
    if (argv.includes('--notify')) {
      const file = arg('--notify');
      const text = fs.readFileSync(file, 'utf8').trim();
      const last = store.listTasks(null, 50).find((t) => cfg.ownerIds.includes(String(t.authorId)) && t.homeChannelId);
      if (!last) { console.error('送り先（本人のタスクがあったチャンネル）が無い'); return 1; }
      const files = text.length > 1900 ? [{ name: path.basename(file), data: text, type: 'text/markdown' }] : [];
      // --attach a,b: 完成物（PDF・docx・py など）をそのまま添付。Discord は1通10個まで
      const attach = String(arg('--attach') || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (files.length + attach.length > 10) { console.error('添付は1通10個まで'); return 1; }
      for (const p of attach) files.push({ name: path.basename(p), data: fs.readFileSync(p), type: 'application/octet-stream' });
      const sent = await bot.rest.post(`/channels/${last.homeChannelId}/messages`, { content: text.length > 1900 ? `${truncate(text, 1700)}\n-# 全文は添付` : text, allowed_mentions: { parse: [] } }, files);
      console.log(`送信: channel=${last.homeChannelId} ${text.length}字${files.length ? `（添付: ${(sent?.attachments || []).map((a) => `${a.filename} ${a.size}B`).join(', ')}）` : ''}`);
      return 0;
    }
    console.error('使い方: node bot.mjs --notify <file.md> [--attach a,b]');
    return 1;
  } finally { store.close(); }
}

async function check() {
  const cfg = loadConfig();
  const show = { envFile: cfg.envFile, envFileExists: fs.existsSync(cfg.envFile), token: cfg.token ? `設定あり（${cfg.token.length}文字）` : '無し',
    applicationId: cfg.applicationId || '無し', ownerIds: cfg.ownerIds.length, channelId: cfg.channelId || '（DM のみ）', intents: cfg.intents, configured: cfg.configured };
  console.log(JSON.stringify(show, null, 2));
  if (!cfg.configured) process.exit(2);
  const rest = new RestClient({ token: cfg.token });
  const me = await rest.get('/users/@me');
  const g = await rest.get('/gateway/bot');
  console.log(`Discord 疎通 OK: bot=${me.username} id=${me.id} gateway=${g.url} identify残り=${g.session_start_limit?.remaining}`);
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
// top-level await にしない: selftest.mjs がこのモジュールを import し返すので、評価が終わる前に待つと循環で止まる
if (isMain) {
  (async () => {
    if (process.argv.includes('--self-test')) {
      const { runSelfTest } = await import('./selftest.mjs');
      process.exit(await runSelfTest());
    } else if (process.argv.includes('--check')) {
      await check().catch((e) => { console.error(e.message); process.exit(1); });
    } else if (process.argv.includes('--notify')) {
      // 直後の process.exit は fetch のソケットが閉じる途中で Windows の libuv assert（async.c:94）を起こすので、自然終了を待つ
      process.exitCode = await operatorCli(process.argv);
      setTimeout(() => process.exit(), 5000).unref();
    } else {
      await main();
    }
  })().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
}
