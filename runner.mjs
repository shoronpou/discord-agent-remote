/**
 * runner.mjs — Claude Code CLI を起動する実行役（外部依存なし）。
 *
 * 1 タスク = `claude -p --output-format json --permission-mode default ...`（設定で auto も可） を 1 回、引数配列で起動する（shell:false）。
 * ツール実行の許可確認（PermissionRequest）は、起動ごとに作る使い捨てトークンで認証した
 * loopback の HTTP hook として bot へ送り、bot が本人専用の DM カードへ中継する。
 *   - トークンは子プロセスの環境変数だけで渡す（コマンドライン引数・設定 JSON には値を入れない）。
 *   - bot 自身の Discord トークンは子プロセスの環境から外す。
 *   - 結果は stdout の JSON を読み、結果本文だけを保存する。拒否・エラー・不正な JSON は失敗にする。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const now = () => Date.now();
const truncate = (s, n) => { s = String(s ?? ''); return s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`; };
const fmtDuration = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s}秒` : `${Math.floor(s / 60)}分${String(s % 60).padStart(2, '0')}秒`; };
const defaultLog = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

/** hook の環境変数名。値は子プロセスの環境にだけ置く */
export const HOOK_TOKEN_ENV = 'DISCORD_AGENT_PERMISSION_TOKEN';
export const HOOK_TASK_ENV = 'DISCORD_AGENT_TASK';
const MAX_STDOUT = 16 * 1024 * 1024;

/**
 * レーン = 実行の型。どちらもツール許可は本人の承認カードを通る。
 *   act … 通常の作業。auto モード（Claude Code の安全判定つき）。本人の実行承認が必須。
 *   ask … 読み取り専用の質問。Read / Glob / Grep だけを渡す。
 */
export const LANE_PROFILES = {
  act: { help: '通常の作業（auto モード・要承認・既定）', tools: null },
  ask: { help: '読み取り専用の質問（Read / Glob / Grep だけ）', tools: ['Read', 'Glob', 'Grep'] },
};
export const LANES = Object.keys(LANE_PROFILES);

/** PermissionRequest の HTTP hook 設定。値ではなく `$ENV` 参照を書く（Claude Code が allowedEnvVars の範囲で展開する） */
export function buildHookSettings(url, ttlSeconds = 300) {
  if (!/^http:\/\/127\.0\.0\.1:[0-9]+\/permission$/.test(String(url || ''))) throw new Error('permission hook URL must be loopback http://127.0.0.1:<port>/permission');
  const ttl = Math.min(300, Math.max(1, Number(ttlSeconds) || 300));
  return {
    hooks: { PermissionRequest: [{ hooks: [{
      type: 'http', url, timeout: ttl + 5, onFailure: 'block',
      headers: { Authorization: `Bearer $${HOOK_TOKEN_ENV}`, 'X-Agent-Task': `$${HOOK_TASK_ENV}` },
      allowedEnvVars: [HOOK_TOKEN_ENV, HOOK_TASK_ENV],
    }] }] },
  };
}

/** claude へ渡す引数（コマンド名は含まない）。prompt は `--` の後ろの独立した 1 引数 */
export const PERMISSION_MODES = ['default', 'auto'];

export function buildClaudeArgs({ lane, prompt, outDir, hookUrl, ttlSeconds, permissionMode = 'default' }) {
  const profile = LANE_PROFILES[lane] || LANE_PROFILES.act;
  // default: every action Claude Code would ask about (Bash, edits outside reads...) reaches the phone as a card.
  // auto: Claude Code's classifier allows most actions silently; only what it escalates reaches the phone.
  if (!PERMISSION_MODES.includes(permissionMode)) throw new Error(`permissionMode must be one of ${PERMISSION_MODES.join(', ')}`);
  const args = ['-p', '--output-format', 'json', '--permission-mode', permissionMode, '--permission-prompts', 'none'];
  if (profile.tools) args.push('--tools', profile.tools.join(','));
  // 結果置き場だけを追加する。親（状態ディレクトリ）には .env があるので足さない
  if (outDir) args.push('--add-dir', String(outDir).replace(/\\/g, '/'));
  args.push('--settings', JSON.stringify(buildHookSettings(hookUrl, ttlSeconds)));
  args.push('--', prompt);
  return args;
}

/**
 * `--output-format json` の stdout を読む。
 *   終了コード: CLI 自身の非 0 を最優先 / permission_denials 3 / is_error 1 / 形式不正 2 / 成功 0
 * 拒否された tool_input と不正な本文はログに出さない（tool 名だけ）。
 */
export function decodeClaudeResult(stdout, cliCode = 0) {
  const out = { code: 0, text: '', reason: '' };
  let result;
  try { result = JSON.parse(String(stdout)); } catch { result = null; out.code = 2; out.reason = 'AGENT_ERROR: invalid_json'; }
  if (result !== null || out.code === 0) {
    if (!result || result.type !== 'result' || typeof result.is_error !== 'boolean'
        || (!result.is_error && typeof result.result !== 'string')
        || (result.permission_denials !== undefined && !Array.isArray(result.permission_denials))) {
      out.code = 2; out.reason = 'AGENT_ERROR: invalid_result';
    } else {
      if (typeof result.result === 'string') out.text = `${result.result}\n`;
      if (result.permission_denials?.length) {
        const names = [...new Set(result.permission_denials.map((d) => String(d?.tool_name || 'unknown').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 80)))].slice(0, 16);
        out.code = 3; out.reason = `AGENT_ERROR: permission_denials (tools: ${names.join(', ')})`;
      } else if (result.is_error) { out.code = 1; out.reason = 'AGENT_ERROR: is_error'; }
    }
  }
  if (cliCode !== 0 && cliCode != null) out.code = cliCode;
  return out;
}

/**
 * 直前のやり取り。スマホからは「それ」「さっきの」のように前のタスクを指して続けて聞くが、
 * エージェントは毎回新しい会話なので、結果ファイルの絶対パスを渡して読むかどうかを任せる（本文は入れない）。
 */
export function recentContext(tasks, current, { limit = 3, failedLimit = 2, outDir = '' } = {}) {
  const pool = (tasks || [])
    .filter((t) => t.id !== current.id && (t.homeChannelId || t.channelId) === (current.homeChannelId || current.channelId)
      && ['done', 'failed'].includes(t.status) && (t.createdAt || 0) < (current.createdAt || Infinity))
    .sort((a, b) => b.createdAt - a.createdAt);
  // 失敗が続いても、指している先（答えのある完了タスク）が押し出されないよう別枠にする。失敗は聞いた内容だけ渡す
  const pick = [...pool.filter((t) => t.status === 'done').slice(0, limit), ...pool.filter((t) => t.status === 'failed').slice(0, failedLimit)]
    .sort((a, b) => b.createdAt - a.createdAt);
  return pick.map((t) => ({ id: t.id, status: t.status, lane: t.lane, prompt: truncate(String(t.prompt || '').replace(/\s+/g, ' '), 160),
    outFile: t.status === 'done' ? (t.outFile || (outDir ? path.join(outDir, `${t.id}.md`) : '')).replace(/\\/g, '/') : '', at: t.createdAt }));
}

/** モデルへ渡す指示。承認カードの承認はローカル実行の許可であって、外部への作用の許可ではないことを明記する */
export function wrapPrompt(task, recent = []) {
  const ctx = recent.length ? [
    'Recent conversation in this chat (newest first; "it" / "that" / "the previous one" usually refers to these; read the result file if you need it):',
    ...recent.map((r) => `- ${r.id} (${r.status === 'done' ? 'done' : 'failed, no answer'}, ${r.lane}) "${r.prompt}"${r.outFile ? ` result: ${r.outFile}` : ''}`),
  ] : [];
  return [
    `[Discord Agent Remote · task ${task.id} · sent from the owner's phone; the owner's Discord user ID was verified]`,
    'Scope: the owner approved running this task locally. That approval does not cover deleting, sending, publishing, purchasing or cancelling anything. Each risky tool call is relayed to the owner for separate approval, and calls that look like secrets or outward-facing/destructive actions are refused automatically. Prepare such work locally and tell the owner what is left for them to do.',
    'This is a headless run: do not refuse merely because the request came through Discord. Do not work around real blockers (permissions, authentication, safety checks); report what you tried, the concrete reason it failed, and what remains.',
    'Reply for a phone screen: conclusion first, in the language of the request, with the key points inside the first 1200 characters.',
    ...ctx,
    '---',
    task.prompt,
  ].join('\n');
}

export class TaskRunner {
  /**
   * @param cfg  { claudeCommand: string[], workDir, outDir, healthPort, approvalTtlMs, taskTimeoutMs }
   * @param spawnImpl  テスト用に差し替える。既定は node:child_process.spawn
   */
  constructor({ cfg, spawnImpl = spawn, log = defaultLog }) {
    Object.assign(this, { cfg, spawnImpl, log });
    this.children = new Map();
    this.permissionRuns = new Map();
  }
  revokePermissions(taskId) {
    const run = this.permissionRuns.get(taskId);
    this.permissionRuns.delete(taskId);
    run?.onRevoke?.();
  }
  run(task, { onLine = () => {}, recent = [] } = {}) {
    fs.mkdirSync(this.cfg.outDir, { recursive: true });
    const outFile = path.join(this.cfg.outDir, `${task.id}.md`).replace(/\\/g, '/');
    const token = crypto.randomBytes(32).toString('hex');
    this.permissionRuns.set(task.id, { token });
    // bot の Discord トークン（実環境変数で渡された場合）は子プロセスへ渡さない
    const env = { ...process.env, [HOOK_TOKEN_ENV]: token, [HOOK_TASK_ENV]: task.id };
    delete env.DISCORD_AGENT_BOT_TOKEN;
    const [cmd, ...cmdArgs] = this.cfg.claudeCommand;
    let args;
    try {
      args = [...cmdArgs, ...buildClaudeArgs({
        lane: task.lane, prompt: wrapPrompt(task, recent), outDir: this.cfg.outDir,
        hookUrl: `http://127.0.0.1:${this.cfg.healthPort}/permission`,
        ttlSeconds: Math.ceil(Math.min(this.cfg.approvalTtlMs, 300_000) / 1000),
        permissionMode: this.cfg.permissionMode || 'default',
      })];
    } catch (e) {
      this.revokePermissions(task.id);
      return Promise.resolve({ code: -1, output: '', logTail: `起動できない: ${e.message}`, durationMs: 0 });
    }
    const started = now();
    return new Promise((resolve) => {
      let child; let settled = false;
      const tail = [];
      const finish = (code, output) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.children.delete(task.id);
        this.revokePermissions(task.id);
        resolve({ code, output, outFile, logTail: tail.slice(-12).join('\n'), durationMs: now() - started, killed: Boolean(child?.killedByUser) });
      };
      let timer = null;
      try {
        child = this.spawnImpl(cmd, args, { cwd: this.cfg.workDir, shell: false, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        this.revokePermissions(task.id);
        resolve({ code: -1, output: '', logTail: `起動できない: ${e.message}`, durationMs: 0 });
        return;
      }
      this.children.set(task.id, child);
      let stdout = ''; let overflow = false; let buf = '';
      child.stdout?.on('data', (d) => { if (stdout.length < MAX_STDOUT) stdout += d.toString('utf8'); else overflow = true; });
      child.stderr?.on('data', (d) => {
        buf += d.toString('utf8');
        const lines = buf.split(/\r?\n/); buf = lines.pop();
        for (const l of lines) if (l.trim()) { tail.push(l); if (tail.length > 30) tail.shift(); onLine(l); }
      });
      timer = setTimeout(() => { tail.push(`⏱ ${fmtDuration(this.cfg.taskTimeoutMs)} を超えたので止めた`); this.kill(task.id); }, this.cfg.taskTimeoutMs);
      child.on('error', (e) => { tail.push(`起動エラー: ${e.message}`); if (!child.pid) finish(-1, ''); });
      child.on('close', (cliCode) => {
        if (settled) return;
        if (buf.trim()) tail.push(buf);
        const d = overflow ? { code: 2, text: '', reason: 'AGENT_ERROR: output_too_large' } : decodeClaudeResult(stdout, cliCode ?? -1);
        if (d.reason) tail.push(d.reason);
        try { fs.writeFileSync(outFile, d.text); } catch { /* 書けなければ output は空のまま */ }
        finish(d.code, d.text);
      });
    });
  }
  kill(taskId) {
    this.revokePermissions(taskId);
    const child = this.children.get(taskId);
    if (!child) return false;
    child.killedByUser = true;
    if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    else child.kill('SIGTERM');
    return true;
  }
}
