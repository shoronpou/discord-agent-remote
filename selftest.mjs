// bot.mjs / runner.mjs の self-test。Discord へも実モデルへも一切つながない。
//   偽の Gateway・偽の REST・偽の実行器に加え、偽の `claude` 実行ファイル（fixtures/fake-claude.mjs）を本物の子プロセスとして起動する。
// node bot.mjs --self-test   （npm test）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  GatewayClient, RestClient, StateStore, DiscordAgentBot, TaskRunner, loadConfig, assessRisk, parseLanePrefix, defaultStateDir,
  approvalCard, statusCard, taskModal, modalValues, COMMANDS, diffMessage, startHealthServer, MSG_FLAGS, INTENTS,
  recentContext, wrapPrompt, LANES,
} from './bot.mjs';
import { buildHookSettings, buildClaudeArgs, decodeClaudeResult } from './runner.mjs';

const FAKE_CLAUDE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude.mjs');

const OWNER = '111111111111111111';
const STRANGER = '222222222222222222';
const BOT = '999999999999999999';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 2000, what = '条件') {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await sleep(5); }
  throw new Error(`${what} を ${ms}ms 待っても満たさない`);
}
function assert(c, msg) { if (!c) throw new Error(msg); }

// ---------- 偽 WebSocket（サーバー側の操作つき） ----------
class FakeWS {
  static all = [];
  constructor(url) { this.url = url; this.readyState = 1; this.sent = []; this.listeners = {}; this.closedWith = null; FakeWS.all.push(this); }
  addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }
  send(s) { this.sent.push(JSON.parse(s)); }
  close(code, reason) { this.readyState = 3; this.closedWith = code; this.emit('close', { code, reason }); }
  emit(t, ev) { for (const f of this.listeners[t] || []) f(ev); }
  server(p) { this.emit('message', { data: JSON.stringify(p) }); }
  serverClose(code) { this.readyState = 3; this.emit('close', { code, reason: 'test' }); }
  ops() { return this.sent.map((p) => p.op); }
}

// ---------- 偽 REST ----------
function fakeRest() {
  const calls = [];
  let n = 0;
  const rec = (method) => async (route, body, files) => { calls.push({ method, route, body, files }); return { id: `m${++n}` }; };
  return {
    calls,
    get: rec('GET'), post: rec('POST'), patch: rec('PATCH'), put: rec('PUT'),
    callback: async (i, data) => { calls.push({ method: 'CALLBACK', route: i.id, body: data }); return null; },
    of: (m, re) => calls.filter((c) => c.method === m && (!re || re.test(c.route))),
  };
}

function tmpDir(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `dar-${tag}-`)); }

async function makeBot(over = {}, deps = {}) {
  const dir = tmpDir('rt');
  const cfg = loadConfig({ stateDir: dir, env: { DISCORD_AGENT_BOT_TOKEN: 'x'.repeat(60), DISCORD_AGENT_APPLICATION_ID: '333333333333333333', DISCORD_AGENT_OWNER_IDS: OWNER } });
  Object.assign(cfg, { defaultLane: 'ask', claudeCommand: [process.execPath, FAKE_CLAUDE], debounceMs: 30, debounceMaxMs: 200, editIntervalMs: 20, diffPreview: false, ackReaction: true }, over);
  const store = deps.store || await StateStore.open(':memory:');
  const rest = fakeRest();
  const runs = [];
  const runner = deps.runner || {
    run: async (task) => { runs.push(task); await sleep(10); return { code: 0, output: `結果: ${task.prompt}`, outFile: 'x.md', logTail: '', durationMs: 10 }; },
    kill: () => true,
  };
  const bot = new DiscordAgentBot(cfg, { store, rest, runner, log: () => {}, ...deps });
  bot.botUserId = BOT;
  return { bot, cfg, store, rest, runs, dir };
}
const dm = (id, content, author = OWNER, extra = {}) => ({ id, channel_id: 'dm1', author: { id: author, username: author === OWNER ? 'me' : 'x' }, content, attachments: [], ...extra });
const interaction = (type, data, userId = OWNER, extra = {}) => ({ id: `i${Math.random().toString(36).slice(2)}`, token: 'tok', type, data, channel_id: 'dm1', user: { id: userId, username: 'u' }, ...extra });

function v2Ok(payload, { edit = false } = {}) {
  if (!edit) assert((payload.flags & MSG_FLAGS.IS_COMPONENTS_V2) === MSG_FLAGS.IS_COMPONENTS_V2, 'IS_COMPONENTS_V2 フラグが無い');
  assert(!('content' in payload) && !('embeds' in payload), 'V2 なのに content/embeds がある（400 になる）');
  const ids = [];
  const walk = (c) => { if (c.custom_id) ids.push(c.custom_id); (c.components || []).forEach(walk); };
  payload.components.forEach(walk);
  for (const id of ids) assert(id.length <= 100, `custom_id が 100 字超: ${id}`);
  return ids;
}

function gw(store, over = {}) {
  FakeWS.all = [];
  const states = [];
  const g = new GatewayClient({ token: 'TOKEN', intents: INTENTS.DIRECT_MESSAGES, rest: null, store, WebSocketImpl: FakeWS, random: () => 0,
    log: () => {}, gatewayUrl: 'wss://gw.test', onState: (s) => states.push(s), backoffBaseMs: 1, invalidSessionDelayMs: 0, ...over });
  g.states = states;
  return g;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ======================= Gateway =======================
test('Gateway: Hello→Identify（intents・token）→即時 Heartbeat→READY でセッション保存', async () => {
  const store = await StateStore.open(':memory:');
  const g = gw(store);
  await g.start();
  const ws = FakeWS.all[0];
  assert(ws.url === 'wss://gw.test/?v=10&encoding=json', `URL が違う ${ws.url}`);
  ws.server({ op: 10, d: { heartbeat_interval: 40 } });
  assert(ws.sent[0].op === 2 && ws.sent[0].d.intents === INTENTS.DIRECT_MESSAGES && ws.sent[0].d.token === 'TOKEN', 'Identify が送られていない');
  await waitFor(() => ws.ops().includes(1), 500, '最初の Heartbeat');
  ws.server({ op: 11 });
  ws.server({ op: 0, t: 'READY', s: 1, d: { session_id: 'S1', resume_gateway_url: 'wss://resume.test', user: { id: BOT, username: 'bot' } } });
  assert(g.state === 'ready' && store.getKv('gw_session') === 'S1' && store.getKv('gw_resume_url') === 'wss://resume.test' && store.getKv('gw_seq') === '1', 'セッションが保存されていない');
  ws.server({ op: 1 });
  assert(ws.sent.at(-1).op === 1 && ws.sent.at(-1).d === 1, 'op1 要求に seq つき Heartbeat を返していない');
  g.stop();
  assert(ws.closedWith === 4000, '停止時に 1000/1001 で閉じている（セッションが消える）');
});

test('Gateway: ACK が来ない（zombie）→ resume_gateway_url へ再接続して op6 Resume（seq つき）', async () => {
  const store = await StateStore.open(':memory:');
  const g = gw(store);
  await g.start();
  const ws = FakeWS.all[0];
  ws.server({ op: 10, d: { heartbeat_interval: 30 } });
  ws.server({ op: 0, t: 'READY', s: 5, d: { session_id: 'S2', resume_gateway_url: 'wss://resume.test', user: { id: BOT } } });
  await waitFor(() => FakeWS.all.length === 2, 1000, 'zombie 検知での再接続');
  assert(ws.closedWith !== 1000 && ws.closedWith !== 1001, 'zombie を 1000/1001 で閉じた');
  const ws2 = FakeWS.all[1];
  assert(ws2.url.startsWith('wss://resume.test'), `Resume 用 URL を使っていない: ${ws2.url}`);
  ws2.server({ op: 10, d: { heartbeat_interval: 1000 } });
  const r = ws2.sent[0];
  assert(r.op === 6 && r.d.session_id === 'S2' && r.d.seq === 5 && r.d.token === 'TOKEN', 'Resume の中身が違う');
  ws2.server({ op: 0, t: 'RESUMED', s: 6, d: {} });
  assert(g.state === 'ready', 'RESUMED 後に ready になっていない');
  g.stop();
});

test('Gateway: op7 Reconnect → Resume／op9(false) → 新規 Identify／op9(true) → Resume', async () => {
  const store = await StateStore.open(':memory:');
  const g = gw(store);
  await g.start();
  let ws = FakeWS.all[0];
  ws.server({ op: 10, d: { heartbeat_interval: 1000 } });
  ws.server({ op: 0, t: 'READY', s: 2, d: { session_id: 'S3', resume_gateway_url: 'wss://resume.test', user: { id: BOT } } });
  ws.server({ op: 7, d: null });
  await waitFor(() => FakeWS.all.length === 2, 500, 'op7 後の再接続');
  ws = FakeWS.all[1]; ws.server({ op: 10, d: { heartbeat_interval: 1000 } });
  assert(ws.sent[0].op === 6, 'op7 の後に Resume していない');
  ws.server({ op: 9, d: true });
  await waitFor(() => FakeWS.all.length === 3, 500, 'op9(true) 後の再接続');
  ws = FakeWS.all[2]; ws.server({ op: 10, d: { heartbeat_interval: 1000 } });
  assert(ws.sent[0].op === 6, 'op9(true) の後に Resume していない');
  ws.server({ op: 9, d: false });
  await waitFor(() => FakeWS.all.length === 4, 500, 'op9(false) 後の再接続');
  ws = FakeWS.all[3];
  assert(ws.url.startsWith('wss://gw.test'), 'op9(false) なのに resume URL を使った');
  ws.server({ op: 10, d: { heartbeat_interval: 1000 } });
  assert(ws.sent[0].op === 2 && store.getKv('gw_session') === null, 'op9(false) の後に新規 Identify していない／古いセッションが残っている');
  g.stop();
});

test('Gateway: close 4004/4014 は再接続しない・4009 は新規セッション・4000 は Resume', async () => {
  for (const code of [4004, 4014]) {
    const g = gw(await StateStore.open(':memory:'));
    await g.start();
    FakeWS.all[0].server({ op: 10, d: { heartbeat_interval: 1000 } });
    FakeWS.all[0].serverClose(code);
    await sleep(30);
    assert(FakeWS.all.length === 1 && g.state === 'fatal' && g.fatalCode === code, `close ${code} で再接続した`);
    g.stop();
  }
  const store = await StateStore.open(':memory:');
  const g = gw(store);
  await g.start();
  FakeWS.all[0].server({ op: 10, d: { heartbeat_interval: 1000 } });
  FakeWS.all[0].server({ op: 0, t: 'READY', s: 1, d: { session_id: 'S4', resume_gateway_url: 'wss://resume.test', user: { id: BOT } } });
  FakeWS.all[0].serverClose(4000);
  await waitFor(() => FakeWS.all.length === 2, 500, '4000 後の再接続');
  FakeWS.all[1].server({ op: 10, d: { heartbeat_interval: 1000 } });
  assert(FakeWS.all[1].sent[0].op === 6, '4000 の後に Resume していない');
  FakeWS.all[1].serverClose(4009);
  await waitFor(() => FakeWS.all.length === 3, 500, '4009 後の再接続');
  FakeWS.all[2].server({ op: 10, d: { heartbeat_interval: 1000 } });
  assert(FakeWS.all[2].sent[0].op === 2, '4009 の後に新規 Identify していない');
  g.stop();
});

test('Gateway: 再起動後は SQLite のセッションから Resume する', async () => {
  const file = path.join(tmpDir('gw'), 's.sqlite3');
  let store = await StateStore.open(file);
  let g = gw(store);
  await g.start();
  FakeWS.all[0].server({ op: 10, d: { heartbeat_interval: 1000 } });
  FakeWS.all[0].server({ op: 0, t: 'READY', s: 9, d: { session_id: 'S5', resume_gateway_url: 'wss://resume.test', user: { id: BOT } } });
  g.stop(); store.close();
  store = await StateStore.open(file);
  g = gw(store);
  await g.start();
  assert(FakeWS.all[0].url.startsWith('wss://resume.test'), '再起動後に resume URL を使っていない');
  FakeWS.all[0].server({ op: 10, d: { heartbeat_interval: 1000 } });
  assert(FakeWS.all[0].sent[0].op === 6 && FakeWS.all[0].sent[0].d.seq === 9, '再起動後に Resume していない');
  g.stop(); store.close();
});

// ======================= REST =======================
test('REST: 429 は retry_after だけ待って再試行・401 は例外・multipart で添付', async () => {
  const seen = []; const waits = [];
  let n = 0;
  const fetchImpl = async (url, init) => {
    seen.push({ url, init }); n++;
    if (n === 1) return new Response(JSON.stringify({ retry_after: 0.25, global: false }), { status: 429 });
    if (url.endsWith('/bad')) return new Response('unauthorized', { status: 401 });
    return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
  };
  const rest = new RestClient({ token: 'TKN', fetchImpl, sleep: async (ms) => { waits.push(ms); }, log: () => {} });
  const r = await rest.post('/channels/1/messages', { content: 'hi' });
  assert(r.id === 'ok' && seen.length === 2 && waits[0] >= 250 && waits[0] < 400, `429 の待ち方が違う waits=${waits}`);
  assert(seen[0].init.headers.Authorization === 'Bot TKN', 'Authorization ヘッダが違う');
  let threw = false;
  try { await rest.get('/bad'); } catch (e) { threw = e.status === 401; }
  assert(threw, '401 で例外にならない');
  await rest.post('/channels/1/messages', { content: 'f' }, [{ name: 'a.diff', data: 'diff', type: 'text/x-diff' }]);
  assert(seen.at(-1).init.body instanceof FormData && seen.at(-1).init.body.get('payload_json') && seen.at(-1).init.body.get('files[0]'), 'multipart になっていない');
  const cb = []; const rest2 = new RestClient({ token: 'TKN', fetchImpl: async (u, i) => { cb.push(i); return new Response(null, { status: 204 }); } });
  await rest2.callback({ id: '5', token: 'itok' }, { type: 4 });
  assert(!cb[0].headers.Authorization, 'interaction callback に Bot token を付けている');
});

// ======================= 認可 =======================
test('認可: 他人・bot・webhook・自分自身のメッセージは無視し、他人のボタン／コマンドも拒否', async () => {
  const { bot, rest, store, runs } = await makeBot();
  bot.handleMessage(dm('1', '状況を教えて', STRANGER));
  bot.handleMessage(dm('2', 'hi', BOT));
  bot.handleMessage({ ...dm('3', 'hi'), author: { id: '444444444444444444', bot: true } });
  bot.handleMessage({ ...dm('4', 'hi'), webhook_id: '5' });
  bot.handleMessage({ ...dm('5', 'guild'), guild_id: 'g1', channel_id: 'other' }); // 私設チャンネル未設定ならサーバーのメッセージは扱わない
  await sleep(80);
  assert(bot.pendingAggregations.size === 0 && store.listTasks(null).length === 0 && runs.length === 0, '本人以外の入力がタスクになった');
  await bot.handleInteraction(interaction(2, { name: 'task', options: [{ name: 'prompt', value: 'x' }] }, STRANGER));
  await bot.handleInteraction(interaction(3, { custom_id: 'da:ap:t_x:abc' }, STRANGER, { user: undefined, member: { user: { id: STRANGER } } }));
  const cbs = rest.of('CALLBACK');
  assert(cbs.length === 2 && cbs.every((c) => c.body.data.flags & MSG_FLAGS.EPHEMERAL && /所有者専用/.test(c.body.data.content)), '他人の操作を拒否していない');
  const audits = store.db.prepare("SELECT kind FROM audit").all().map((r) => r.kind);
  assert(audits.filter((k) => k === 'deny_message').length === 1 && audits.filter((k) => k === 'deny_interaction').length === 2, `拒否の監査記録が違う ${audits}`);
  const { bot: empty } = await makeBot();
  empty.owners = new Set();
  assert(!empty.isAuthorized(OWNER), '許可リストが空なのに通した');
});

// ======================= 音声 =======================
test('音声: 文字起こしの結果がそのまま指示になる・無効のときは添付 URL として扱う', async () => {
  const voice = { enabled: true, model: 'x', python: 'python', maxBytes: 1_000_000 };
  const { bot, runs } = await makeBot({ voice }, { transcribe: async () => ({ text: 'ログを読んで要点を教えて' }) });
  bot.fetchImpl = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  bot.handleMessage(dm('10', '', OWNER, { flags: MSG_FLAGS.IS_VOICE_MESSAGE, attachments: [{ id: '77', filename: 'voice-message.ogg', content_type: 'audio/ogg', size: 3, url: 'https://cdn.test/v.ogg' }] }));
  await waitFor(() => runs.length === 1, 1500, '音声由来の指示の実行');
  assert(runs[0].prompt === 'ログを読んで要点を教えて' && runs[0].voice === true, '文字起こしが指示にならない');
  const off = await makeBot({}, { transcribe: async () => { throw new Error('呼ばれてはいけない'); } });
  assert(off.cfg.voice.enabled === false, '音声が既定で有効になっている');
  off.bot.handleMessage(dm('11', '', OWNER, { flags: MSG_FLAGS.IS_VOICE_MESSAGE, attachments: [{ id: '78', filename: 'v.ogg', content_type: 'audio/ogg', size: 3, url: 'https://cdn.test/v.ogg' }] }));
  await waitFor(() => off.runs.length === 1, 1500, '無効時の添付扱い');
  assert(off.runs[0].prompt.includes('[添付: v.ogg'), '無効時に添付 URL として扱っていない');
});

// ======================= 承認カード =======================
test('承認: 送信・削除・push・購入・書き換えレーンは Components v2 の承認カード、読むだけは即実行', async () => {
  const cfg = { approvalLanes: ['act'] };
  for (const [p, lane] of [['メールを同僚に送信して', 'ask'], ['古いログを削除して', 'ask'], ['git push して', 'ask'], ['Amazon で買って', 'ask'], ['README を直して', 'act']]) {
    assert(assessRisk(p, lane, cfg).needsApproval, `承認が要るのに要らない判定: ${p}/${lane}`);
  }
  assert(!assessRisk('今日のメールを要約して', 'ask', cfg).needsApproval, '読むだけなのに承認を求めた');
  const { bot, rest, runs, store } = await makeBot();
  const t = await bot.createTask({ text: 'メールの下書きを送信して', channelId: 'dm1', authorId: OWNER });
  assert(t.status === 'awaiting_approval' && runs.length === 0, '承認前に実行した');
  const card = rest.of('POST', /messages$/)[0].body;
  const ids = v2Ok(card);
  assert(ids.some((x) => x.startsWith(`da:ap:${t.id}:`)) && ids.some((x) => x.startsWith(`da:rj:${t.id}:`)), '承認／却下ボタンが無い');
  assert(JSON.stringify(card).includes('外部送信'), '理由が書かれていない');
  assert(store.listPendingApprovals().length === 1, '承認待ちが保存されていない');
  const t2 = await bot.createTask({ text: '今日のメールを要約して', channelId: 'dm1', authorId: OWNER });
  await waitFor(() => runs.length === 1, 1000, '読むだけタスクの実行');
  assert(runs[0].id === t2.id, '読むだけのタスクが実行されていない');
});

test('承認: 本人の承認で実行・二重押し／改ざん／期限切れ／却下は実行しない', async () => {
  const { bot, rest, runs, store } = await makeBot();
  const t = await bot.createTask({ text: 'act: README の誤字を直して', channelId: 'dm1', authorId: OWNER });
  assert(t.lane === 'act' && t.status === 'awaiting_approval', 'act レーンが承認待ちにならない');
  const nonce = store.listPendingApprovals()[0].nonce;
  await bot.handleInteraction(interaction(3, { custom_id: `da:ap:${t.id}:${nonce}` }));
  await waitFor(() => runs.length === 1, 1000, '承認後の実行');
  const upd = rest.of('CALLBACK').at(-1).body;
  assert(upd.type === 7, '承認カードをその場で更新していない');
  v2Ok(upd.data, { edit: true });
  await bot.handleInteraction(interaction(3, { custom_id: `da:ap:${t.id}:${nonce}` }));
  assert(/処理済み/.test(rest.of('CALLBACK').at(-1).body.data.content) && runs.length === 1, '二重押しで2回実行した');
  // 改ざん: 承認を求めた後で prompt が書き換わった
  const t3 = await bot.createTask({ text: 'act: 設定を変えて', channelId: 'dm1', authorId: OWNER });
  const n3 = store.listPendingApprovals().find((a) => a.taskId === t3.id).nonce;
  const saved = store.getTask(t3.id); saved.prompt = '全部消して'; store.saveTask(saved);
  await bot.handleInteraction(interaction(3, { custom_id: `da:ap:${t3.id}:${n3}` }));
  assert(/deny_drift/.test(rest.of('CALLBACK').at(-1).body.data.content) && runs.length === 1, '改ざんされた承認で実行した');
  // nonce 違い
  const t4 = await bot.createTask({ text: 'act: 別の変更', channelId: 'dm1', authorId: OWNER });
  await bot.handleInteraction(interaction(3, { custom_id: `da:ap:${t4.id}:deadbeefdeadbeef` }));
  assert(/無効/.test(rest.of('CALLBACK').at(-1).body.data.content), '偽の nonce を受け付けた');
  // 期限切れ
  store.db.prepare('UPDATE approvals SET expires_at=? WHERE task_id=?').run(Date.now() - 1, t4.id);
  const n4 = store.db.prepare('SELECT nonce FROM approvals WHERE task_id=?').get(t4.id).nonce;
  await bot.handleInteraction(interaction(3, { custom_id: `da:ap:${t4.id}:${n4}` }));
  assert(store.getTask(t4.id).status === 'expired' && runs.length === 1, '期限切れの承認で実行した');
  // 却下
  const t5 = await bot.createTask({ text: 'act: もう一つ', channelId: 'dm1', authorId: OWNER });
  const n5 = store.listPendingApprovals().find((a) => a.taskId === t5.id).nonce;
  await bot.handleInteraction(interaction(3, { custom_id: `da:rj:${t5.id}:${n5}` }));
  await sleep(50);
  assert(store.getTask(t5.id).status === 'rejected' && runs.length === 1, '却下したのに実行した');
});

// ======================= N→1・進捗・完了 =======================
test('N→1: 3秒窓の連投を1タスクに集約・著者保持・本文なし添付でも落ちない・進捗は edit・完了は新規メッセージ', async () => {
  const { bot, rest, runs } = await makeBot({ debounceMs: 40 });
  bot.handleMessage(dm('21', '今日のメールを'));
  await sleep(10);
  bot.handleMessage(dm('22', '締切だけ'));
  await sleep(10);
  bot.handleMessage(dm('23', '', OWNER, { attachments: [{ id: '1', filename: 'memo.png', content_type: 'image/png', size: 10, url: 'https://cdn.test/m.png' }] }));
  await waitFor(() => runs.length === 1, 1500, '集約タスクの実行');
  const t = runs[0];
  assert(t.mergedCount === 3 && t.authorId === OWNER && t.prompt.startsWith('今日のメールを\n締切だけ') && t.prompt.includes('memo.png'), `集約が違う: ${JSON.stringify(t)}`);
  await waitFor(() => rest.of('POST', /messages$/).length >= 2, 1000, '完了通知');
  assert(rest.of('PUT', /reactions/).length === 3, '受信の 👀 リアクションが無い');
  const posts = rest.of('POST', /messages$/);
  v2Ok(posts[0].body);
  const done = posts.at(-1).body;
  const cardId = runs[0].statusMessageId;
  assert(cardId && /完了/.test(done.content) && done.message_reference?.message_id === cardId, '完了は状態カードへの返信として新規送信していない');
  const edits = rest.of('PATCH');
  assert(edits.length >= 2 && edits.every((e) => e.route.endsWith(`/${cardId}`) && !('flags' in e.body)), '進捗をカードの edit で更新していない');
  v2Ok(edits.at(-1).body, { edit: true });
  assert(JSON.stringify(edits.at(-1).body).includes('結果: 今日のメールを'), '完了カードに結果の要約が無い');
});


test('N→1: 送り続けても debounceMaxMs で打ち切る・チャンネルごとに別タスク', async () => {
  const { bot, runs } = await makeBot({ debounceMs: 40, debounceMaxMs: 90 });
  for (let k = 0; k < 8; k++) { bot.handleMessage(dm(`3${k}`, `part${k}`)); await sleep(20); }
  bot.handleMessage({ ...dm('39', '別の部屋'), channel_id: 'dm2' });
  await waitFor(() => runs.length >= 2, 2000, '打ち切りでの実行');
  assert(runs[0].mergedCount < 8, `最大待ち時間で打ち切っていない（${runs[0].mergedCount}件）`);
});

// ======================= 実行・引数注入 =======================
test('レーン: 旧 config でも act の承認は外せない・既定は act・未知のレーンは受け付けない', () => {
  assert(JSON.stringify(LANES) === '["act","ask"]', `レーン一覧が変わっている ${LANES}`);
  for (const approvalLanes of [[], ['act'], ['ask']]) {
    const dir = tmpDir('approval-config');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ approvalLanes }));
    const cfg = loadConfig({ stateDir: dir, env: {} });
    assert(cfg.approvalLanes.includes('act'), '旧 config で必須承認を外せた: act');
    assert(assessRisk('ローカルで確認して', 'act', { approvalLanes: [] }).needsApproval, '実行判定で承認を外せた: act');
    for (const lane of approvalLanes) assert(cfg.approvalLanes.includes(lane), `既存の追加承認が失われた: ${lane}`);
  }
  const dflt = loadConfig({ stateDir: tmpDir('lane-default'), env: {} });
  assert(dflt.defaultLane === 'act', '既定レーンが act でない');
  const askOnly = tmpDir('lane-ask'); fs.writeFileSync(path.join(askOnly, 'config.json'), JSON.stringify({ allowedLanes: ['ask'] }));
  assert(loadConfig({ stateDir: askOnly, env: {} }).defaultLane === 'ask', 'allowedLanes に act が無いのに act が既定');
  const cfg = { allowedLanes: ['act', 'ask'], defaultLane: 'act' };
  assert(parseLanePrefix('!ask 要約して', cfg).lane === 'ask' && parseLanePrefix('ask: 要約', cfg).lane === 'ask', '!lane / lane: 指定が効かない');
  assert(parseLanePrefix('!rm -rf', cfg).lane === 'act' && parseLanePrefix('!build 直して', cfg).lane === 'act', '未知のレーンを受け付けた');
});

test('act レーン: 本人 DM は承認待ち・他人は承認不可・本人の承認で一度だけ起動（外部送信なし）', async () => {
  const { bot, cfg, rest, runs, store } = await makeBot({ defaultLane: 'act' });
  assert(cfg.defaultLane === 'act' && cfg.allowedLanes.includes('act'), 'act が既定でない');
  await bot.handleMessage(dm('m_act', '今日の予定を確認'));
  await waitFor(() => store.listPendingApprovals().length === 1, 1000, '通常 DM の承認カード');
  const pending = store.listPendingApprovals()[0];
  assert(runs.length === 0 && store.getTask(pending.taskId).status === 'awaiting_approval', '本人の承認前に起動した');
  const approve = `da:ap:${pending.taskId}:${pending.nonce}`;
  await bot.handleInteraction(interaction(3, { custom_id: approve }, STRANGER));
  assert(runs.length === 0 && store.listPendingApprovals().length === 1, '他人の承認で起動した');
  await bot.handleInteraction(interaction(3, { custom_id: approve }));
  await waitFor(() => runs.length === 1, 1000, '本人承認後の dispatch');
  await bot.handleInteraction(interaction(3, { custom_id: approve }));
  assert(runs.length === 1 && /処理済み/.test(rest.of('CALLBACK').at(-1).body.data.content), '承認の再利用で起動した');
  await waitFor(() => store.getTask(runs[0].id)?.status === 'done', 1000, '通常 DM 完了');
  assert(runs[0].lane === 'act' && runs[0].prompt === '今日の予定を確認', '通常 DM の指示先が違う');
  store.close();
});

// ======================= 実行役（偽の claude を本物の子プロセスとして起動する） =======================
async function runFake(mode, { lane = 'act', prompt = 'fixture prompt', env = {}, cfgOver = {}, recent = [], taskId = `t_${mode}` } = {}) {
  const dir = tmpDir('runner');
  const cfg = loadConfig({ stateDir: dir, env: {} });
  Object.assign(cfg, { claudeCommand: [process.execPath, FAKE_CLAUDE], workDir: tmpDir('work'), healthPort: 19097, ...cfgOver });
  const dump = path.join(dir, 'dump.json');
  const set = { FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_DUMP: dump, ...env };
  const saved = Object.fromEntries(Object.keys(set).map((k) => [k, process.env[k]]));
  Object.assign(process.env, set);
  try {
    const runner = new TaskRunner({ cfg, log() {} });
    const lines = [];
    const res = await runner.run({ id: taskId, lane, prompt }, { onLine: (l) => lines.push(l), recent });
    return { res, cfg, runner, lines, dump: fs.existsSync(dump) ? JSON.parse(fs.readFileSync(dump, 'utf8')) : null };
  } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test('runner: claude を引数配列で起動する（auto・json・結果置き場だけ追加・token は環境変数だけ・shell 注入なし）', async () => {
  const evil = '"; rm -rf ~ ; echo `whoami` $(id) && del /s *';
  const { res, cfg, dump } = await runFake('ok', { prompt: evil, env: { DISCORD_AGENT_BOT_TOKEN: 'BOT_TOKEN_SHOULD_NOT_LEAK' } });
  assert(res.code === 0 && res.output.trim() === 'fake result' && fs.readFileSync(res.outFile, 'utf8') === res.output, `結果本文だけを保存していない: ${JSON.stringify(res)}`);
  const a = dump.argv;
  const val = (flag) => a[a.indexOf(flag) + 1];
  assert(a[0] === '-p' && val('--output-format') === 'json' && val('--permission-mode') === 'default' && val('--permission-prompts') === 'none', `基本の引数が違う: ${a.slice(0, 8)}`);
  assert(!a.includes('--tools') && !a.includes('--allowedTools') && !a.includes('--dangerously-skip-permissions') && !a.includes('--bare'), '読み取り限定・無条件の権限回避・hook 無効化を指定した');
  const dirs = a.flatMap((x, i) => (x === '--add-dir' ? [a[i + 1]] : []));
  assert(dirs.length === 1 && dirs[0] === cfg.outDir.replace(/\\/g, '/'), `結果置き場以外を追加した: ${dirs}`);
  assert(a.at(-2) === '--' && a.at(-1).endsWith(evil), '指示が独立した 1 引数になっていない（shell を経由していない）');
  assert(fs.realpathSync(dump.cwd) === fs.realpathSync(cfg.workDir), '作業ディレクトリが違う');
  assert(/^[a-f0-9]{64}$/.test(dump.token) && dump.task === 't_ok' && !JSON.stringify(a).includes(dump.token), 'token を環境変数でなく引数に出した／生成していない');
  assert(dump.hasBotToken === false, 'bot の Discord トークンを子プロセスの環境へ渡した');
  const settings = JSON.parse(val('--settings'));
  const hook = settings.hooks.PermissionRequest[0].hooks[0];
  assert(hook.type === 'http' && hook.url === `http://127.0.0.1:${cfg.healthPort}/permission` && hook.onFailure === 'block', 'PermissionRequest の HTTP hook が無い');
  assert(hook.headers.Authorization === 'Bearer $DISCORD_AGENT_PERMISSION_TOKEN' && hook.allowedEnvVars.includes('DISCORD_AGENT_PERMISSION_TOKEN'), 'token を値のまま設定した／展開を指定していない');
  assert(!JSON.stringify(settings).includes('updatedPermissions') && !settings.permissions, '永続許可または permission 設定を足した');
});

test('runner: ask レーンは Read / Glob / Grep だけを渡す・act は渡さない', async () => {
  const ask = await runFake('ok', { lane: 'ask' });
  assert(ask.dump.argv[ask.dump.argv.indexOf('--tools') + 1] === 'Read,Glob,Grep', 'ask レーンのツールが読み取り専用でない');
  assert(buildClaudeArgs({ lane: 'act', prompt: 'p', outDir: '/o', hookUrl: 'http://127.0.0.1:1/permission' }).indexOf('--tools') === -1, 'act に --tools を付けた');
  { const a = buildClaudeArgs({ lane: 'act', prompt: 'p', outDir: '/o', hookUrl: 'http://127.0.0.1:1/permission', permissionMode: 'auto' }); assert(a[a.indexOf('--permission-mode') + 1] === 'auto', 'permissionMode auto が渡らない'); }
  { let threw = false; try { buildClaudeArgs({ lane: 'act', prompt: 'p', outDir: '/o', hookUrl: 'http://127.0.0.1:1/permission', permissionMode: 'bypassPermissions' }); } catch { threw = true; } assert(threw, 'bypassPermissions を受け付けた'); }
  assert(buildClaudeArgs({ lane: 'unknown', prompt: 'p', outDir: '/o', hookUrl: 'http://127.0.0.1:1/permission' }).indexOf('--tools') === -1, '未知のレーンが読み取り限定になった（act 扱いにならない）');
});

test('runner: 結果の判定 — 拒否 3・is_error 1・形式不正 2・CLI の非 0 を最優先・拒否された入力はログに出さない', async () => {
  const cases = [
    { mode: 'denials', code: 3, reason: 'permission_denials', expectTool: 'Bash' },
    { mode: 'is_error', code: 1, reason: 'is_error' },
    { mode: 'garbage', code: 2, reason: 'invalid_json' },
    { mode: 'invalid', code: 2, reason: 'invalid_result' },
    { mode: 'exit7', code: 7 },
  ];
  for (const c of cases) {
    const { res, dump } = await runFake(c.mode);
    assert(res.code === c.code, `${c.mode}: 終了コードが違う ${res.code}`);
    if (c.reason) assert(res.logTail.includes(c.reason), `${c.mode}: 失敗理由を記録していない: ${res.logTail}`);
    if (c.expectTool) assert(res.logTail.includes(c.expectTool), '拒否された tool 名が無い');
    assert(!res.logTail.includes('SECRET_FIXTURE_INPUT') && !res.output.includes('SECRET_FIXTURE_INPUT') && !fs.readFileSync(res.outFile, 'utf8').includes('SECRET_FIXTURE_INPUT'), `${c.mode}: 拒否 tool_input／不正な本文をログ・結果へ出した`);
    assert(dump, `${c.mode}: 子プロセスが起動していない`);
  }
  assert(decodeClaudeResult('{"type":"result","is_error":false,"result":"x","permission_denials":"no"}').code === 2, 'permission_denials が配列でないのに通した');
  assert(decodeClaudeResult('{"type":"result","is_error":false,"result":"ok","permission_denials":[]}', 0).code === 0, '正常な結果を失敗にした');
  const err = await runFake('stderr');
  assert(err.res.code === 0 && err.lines.join('|') === 'progress line 1|progress line 2', `stderr の行を onLine へ渡していない: ${err.lines}`);
});

test('runner: claude が見つからない・中止・タイムアウトでも token が失効し、結果が返る', async () => {
  const missing = await runFake('ok', { cfgOver: { claudeCommand: ['definitely-not-a-real-claude-binary-0xdead'] } });
  assert(missing.res.code === -1 && /起動エラー|起動できない/.test(missing.res.logTail) && missing.runner.permissionRuns.size === 0, `起動失敗の扱いが違う: ${JSON.stringify(missing.res)}`);
  const timeout = await runFake('sleep', { cfgOver: { taskTimeoutMs: 400 } });
  assert(timeout.res.code !== 0 && timeout.res.killed === true && /超えたので止めた/.test(timeout.res.logTail) && timeout.runner.permissionRuns.size === 0, `タイムアウトで止まらない: ${JSON.stringify(timeout.res)}`);
  // 中止ボタン相当: 実行中に kill
  const dir = tmpDir('kill');
  const cfg = loadConfig({ stateDir: dir, env: {} });
  Object.assign(cfg, { claudeCommand: [process.execPath, FAKE_CLAUDE], workDir: tmpDir('work'), healthPort: 19097 });
  const runner = new TaskRunner({ cfg, log() {} });
  process.env.FAKE_CLAUDE_MODE = 'sleep';
  try {
    const p = runner.run({ id: 't_kill', lane: 'act', prompt: 'x' });
    await waitFor(() => runner.children.has('t_kill') && runner.children.get('t_kill').pid, 1000, '子プロセスの起動');
    await sleep(150);
    assert(runner.kill('t_kill') === true, 'kill が実行中の子を見つけない');
    const r = await p;
    assert(r.killed === true && r.code !== 0 && runner.permissionRuns.size === 0, `中止後の状態が違う: ${JSON.stringify(r)}`);
  } finally { delete process.env.FAKE_CLAUDE_MODE; }
});

test('runner: hook 設定は loopback の /permission だけ・TTL を 1〜300 秒に丸める・token の値を含まない', () => {
  for (const bad of ['http://example.com/permission', 'https://127.0.0.1:1/permission', 'http://127.0.0.1:1/permission/x', 'http://127.0.0.1.evil.test:1/permission', 'http://localhost:1/permission', '', undefined]) {
    let threw = false;
    try { buildHookSettings(bad); } catch { threw = true; }
    assert(threw, `loopback 以外の URL を受け付けた: ${bad}`);
  }
  const hook = (ttl) => buildHookSettings('http://127.0.0.1:19995/permission', ttl).hooks.PermissionRequest[0].hooks[0];
  assert(hook(9999).timeout === 305 && hook(0).timeout === 305 && hook(1).timeout === 6, 'TTL を丸めていない');
  assert(!/[a-f0-9]{32}/.test(JSON.stringify(hook(300))), '設定 JSON に token らしい値がある');
});

test('実行（結合）: 偽の claude が本物の hook を呼ぶ → 承認カード → 本人の承認で実行 / 却下・秘密・未知 tool は実行しない', async () => {
  const { bot, cfg, store, rest } = await makeBot({ defaultLane: 'act' });
  const runner = new TaskRunner({ cfg, log() {} });
  bot.runner = runner;
  const srv = await startHealthServer(() => ({ ok: true }), 0, (req, res) => bot.handlePermissionHttp(req, res));
  cfg.healthPort = srv.address().port;
  cfg.workDir = tmpDir('work');
  const keys = ['FAKE_CLAUDE_MODE', 'FAKE_CLAUDE_TOOL', 'FAKE_CLAUDE_INPUT'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const toolPending = () => store.listPendingApprovals().find((a) => a.kind === 'tool');
  const start = async (text) => {
    const t = await bot.createTask({ text, channelId: 'dm1', authorId: OWNER });
    assert(t.status === 'awaiting_approval', 'act が実行承認なしで始まった');
    const run = store.listPendingApprovals().find((a) => a.taskId === t.id && a.kind === 'run');
    await bot.handleInteraction(interaction(3, { custom_id: `da:ap:${t.id}:${run.nonce}` }));
    return t;
  };
  const finished = (id) => waitFor(() => ['done', 'failed', 'cancelled'].includes(store.getTask(id).status), 8000, `タスク ${id} の終了`);
  try {
    process.env.FAKE_CLAUDE_MODE = 'hook';
    // 1) 承認 → 許可
    const t1 = await start('ローカルで node のバージョンを確認');
    await waitFor(toolPending, 8000, 'ツール承認カード');
    const card = JSON.stringify(rest.of('POST').at(-1).body);
    assert(card.includes('node --version') && card.includes(`da:ta:${t1.id}:`), '承認する操作の全文とボタンを表示していない');
    await bot.handleInteraction(interaction(3, { custom_id: `da:ta:${t1.id}:${toolPending().nonce}` }, STRANGER));
    assert(toolPending(), '他人の承認でツールが許可された');
    await bot.handleInteraction(interaction(3, { custom_id: `da:ta:${t1.id}:${toolPending().nonce}` }));
    await finished(t1.id);
    assert(store.getTask(t1.id).status === 'done' && store.getTask(t1.id).summary.includes('ran: node --version'), `承認後に実行されていない: ${JSON.stringify(store.getTask(t1.id))}`);
    // 2) 却下 → CLI は拒否として扱い、タスクは失敗
    const t2 = await start('ローカルで別のバージョンを確認');
    await waitFor(toolPending, 8000, '2 件目のツール承認カード');
    await bot.handleInteraction(interaction(3, { custom_id: `da:td:${t2.id}:${toolPending().nonce}` }));
    await finished(t2.id);
    assert(store.getTask(t2.id).status === 'failed' && !store.getTask(t2.id).summary.includes('ran:'), '却下したのに成功扱い／実行された');
    // 3) 未知の MCP tool と秘密を含む入力は、カードを出さずに拒否される
    const before = rest.of('POST').length;
    process.env.FAKE_CLAUDE_TOOL = 'mcp__mail__send_email';
    const t3 = await start('ローカルで確認');
    await finished(t3.id);
    assert(store.getTask(t3.id).status === 'failed', '未知の MCP tool で成功扱いになった');
    delete process.env.FAKE_CLAUDE_TOOL;
    process.env.FAKE_CLAUDE_INPUT = JSON.stringify({ command: 'echo sk-proj-SECRET_CREDENTIAL_FIXTURE' });
    const t4 = await start('ローカルで確認その2');
    await finished(t4.id);
    assert(store.getTask(t4.id).status === 'failed', '秘密を含む入力で成功扱いになった');
    const shown = rest.of('POST').slice(before).map((c) => JSON.stringify(c.body)).join('');
    assert(!shown.includes('da:ta:') && !shown.includes('SECRET_CREDENTIAL_FIXTURE') && !shown.includes('mcp__mail'), 'カードを出すべきでない入力を Discord に表示した');
    assert(runner.permissionRuns.size === 0 && bot.toolApprovals.size === 0, '終了後に token／承認待ちが残った');
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    bot.stop(); await new Promise((r) => srv.close(r)); store.close();
  }
});

// ======================= 設定・同梱ファイル =======================
test('設定: 状態ディレクトリの既定（Windows は APPDATA・他は ~/.discord-agent-remote・環境変数で上書き）・workDir の重なりは未設定扱い・claude コマンドの指定', () => {
  assert(defaultStateDir({ APPDATA: path.join('C:', 'AppData') }, 'win32', 'H') === path.join('C:', 'AppData', 'discord-agent-remote'), 'Windows の既定が違う');
  assert(defaultStateDir({}, 'win32', path.join('H')) === path.join('H', 'AppData', 'Roaming', 'discord-agent-remote'), 'APPDATA 未設定の既定が違う');
  assert(defaultStateDir({}, 'linux', path.join('H')) === path.join('H', '.discord-agent-remote') && defaultStateDir({}, 'darwin', 'H') === path.join('H', '.discord-agent-remote'), 'Unix の既定が違う');
  assert(defaultStateDir({ DISCORD_AGENT_HOME: 'X' }, 'win32', 'H') === 'X', '環境変数での上書きが効かない');
  const base = { DISCORD_AGENT_BOT_TOKEN: 'z'.repeat(60), DISCORD_AGENT_APPLICATION_ID: '333333333333333333', DISCORD_AGENT_OWNER_IDS: OWNER };
  const state = tmpDir('state');
  const ok = loadConfig({ stateDir: state, env: { ...base, DISCORD_AGENT_WORKDIR: tmpDir('elsewhere') } });
  assert(ok.configured && !ok.workDirProblem, '別の場所の workDir を拒否した');
  for (const wd of [state, path.join(state, 'sub'), path.dirname(state)]) {
    const bad = loadConfig({ stateDir: state, env: { ...base, DISCORD_AGENT_WORKDIR: wd } });
    assert(!bad.configured && bad.workDirProblem, `状態ディレクトリと重なる workDir を許した: ${wd}`);
  }
  assert(loadConfig({ stateDir: state, env: { ...base, DISCORD_AGENT_CLAUDE: '/opt/claude' } }).claudeCommand[0] === '/opt/claude', 'DISCORD_AGENT_CLAUDE が効かない');
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ claudeCommand: ['node', 'x.mjs'] }));
  assert(loadConfig({ stateDir: state, env: {} }).claudeCommand.join(' ') === 'node x.mjs', 'config.json の claudeCommand が効かない');
});

test('同梱ファイル: config.example.json は現行のキーだけ・.env.example は名前だけで値が空', () => {
  const root = path.dirname(FAKE_CLAUDE) + '/..';
  const ex = JSON.parse(fs.readFileSync(path.join(root, 'config.example.json'), 'utf8'));
  for (const l of ex.allowedLanes) assert(LANES.includes(l), `存在しないレーン ${l}`);
  assert(ex.defaultLane === 'act' && ex.voice?.enabled === false, '例の既定値が実装と違う');
  const cfg = loadConfig({ stateDir: tmpDir('ex'), env: {} });
  for (const k of Object.keys(ex)) assert(k in cfg || ['approvalTtlMinutes', 'taskTimeoutMinutes', 'allowedLanes', 'approvalLanes'].includes(k), `config.example.json に実装に無いキー: ${k}`);
  const lines = fs.readFileSync(path.join(root, '.env.example'), 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
  assert(lines.length >= 3 && lines.every((l) => /^DISCORD_AGENT_[A-Z_]+=$/.test(l)), '.env.example に値が入っている／名前が違う');
});

test('tool承認: loopback HTTP→本人の単発承認、他人/不正token/改ざん/期限/取消/秘密/過大本文はdeny', async () => {
  const { bot, cfg, store, rest } = await makeBot();
  const token = 'ab'.repeat(32);
  bot.runner.permissionRuns = new Map();
  const task = { id: 't_tool', lane: 'act', prompt: 'ローカルの検証', authorId: OWNER, channelId: 'dm1', status: 'running' };
  store.saveTask(task);
  bot.runner.permissionRuns.set(task.id, { token });
  const srv = await startHealthServer(() => ({ ok: true }), 0, (req, res) => bot.handlePermissionHttp(req, res));
  const url = `http://127.0.0.1:${srv.address().port}/permission`;
  const input = { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'node --version' } };
  const send = (body = input, bearer = token) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}`, 'X-Agent-Task': task.id }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const decision = async (r) => (await (await r).json()).hookSpecificOutput.decision.behavior;
  const pending = () => store.listPendingApprovals().find(a => a.kind === 'tool');
  try {
    assert(await decision(send(input, 'bad')) === 'deny', '不正tokenを通した');
    const response = send();
    await waitFor(pending, 1000, 'tool承認');
    const a = pending();
    assert(JSON.stringify(rest.of('POST').at(-1).body).includes('node --version'), '承認する操作を全文表示していない');
    await bot.handleInteraction(interaction(3, { custom_id: `da:ta:${task.id}:${a.nonce}` }, STRANGER));
    assert(pending()?.nonce === a.nonce, '他人が承認を消費した');
    await bot.handleInteraction(interaction(3, { custom_id: `da:ta:${task.id}:${a.nonce}` }));
    assert(await decision(response) === 'allow', '本人承認をCLIへ返さない');
    await bot.handleInteraction(interaction(3, { custom_id: `da:ta:${task.id}:${a.nonce}` }));
    assert(/処理済み|無効/.test(rest.of('CALLBACK').at(-1).body.data.content), 'tool承認を再利用できた');
    for (const action of ['reject', 'tamper', 'input-tamper', 'expire', 'cancel']) {
      const r = send(); await waitFor(pending, 1000, action);
      const p = pending();
      if (action === 'tamper') { const t = store.getTask(task.id); t.prompt += ' changed'; store.saveTask(t); }
      if (action === 'input-tamper') bot.toolApprovals.get(p.nonce).payload.tool_input.command = 'node changed.mjs';
      if (action === 'expire') store.db.prepare('UPDATE approvals SET expires_at=? WHERE nonce=?').run(Date.now() - 1, p.nonce);
      if (action === 'cancel') bot.cancelTask(task.id, OWNER);
      else await bot.handleInteraction(interaction(3, { custom_id: `da:${action === 'reject' ? 'td' : 'ta'}:${task.id}:${p.nonce}` }));
      assert(await decision(r) === 'deny', `${action}を通した`);
    }
    task.status = 'running'; store.saveTask(task); bot.runner.permissionRuns.set(task.id, { token });
    assert(bot.health().permissionRelay === true && bot.health().pendingToolApprovals === 0, 'healthにrelay稼働が無い');
    cfg.approvalTtlMs = 30;
    assert(await decision(send()) === 'deny', 'TTL自動失効でdenyしない');
    cfg.approvalTtlMs = 300_000;
    const longInput = { ...input, tool_input: { command: `node --version # ${'safe'.repeat(1000)}` } };
    const longResponse = send(longInput); await waitFor(pending, 1000, '長い入力の全文添付');
    const longCard = rest.of('POST').at(-1);
    assert(longCard.files?.[0]?.data === JSON.stringify(longInput.tool_input, null, 2), '長い操作の全文を添付していない');
    await bot.handleInteraction(interaction(3, { custom_id: `da:td:${task.id}:${pending().nonce}` }));
    assert(await decision(longResponse) === 'deny', '長い操作の却下が返らない');
    bot.gatewayFactory = opts => ({ state: 'ready', async start() {}, stop() {}, setState(state) { this.state = state; opts.onState(state); } });
    await bot.start();
    const gatewayLost = send(); await waitFor(pending, 1000, '接続断の承認');
    bot.gateway.setState('reconnecting');
    assert(await decision(gatewayLost) === 'deny', 'Discord接続断でdenyしない');
    bot.gateway.setState('ready');
    const newRun = send(); await waitFor(pending, 1000, 'run差し替えの承認');
    bot.runner.permissionRuns.set(task.id, { token });
    await bot.handleInteraction(interaction(3, { custom_id: `da:ta:${task.id}:${pending().nonce}` }));
    assert(await decision(newRun) === 'deny', '別runに古い承認を引き継いだ');
    const disconnected = new AbortController();
    const aborted = fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Agent-Task': task.id }, body: JSON.stringify(input), signal: disconnected.signal }).catch(() => null);
    await waitFor(pending, 1000, 'HTTP切断の承認');
    disconnected.abort(); await aborted;
    await waitFor(() => bot.toolApprovals.size === 0, 1000, 'HTTP切断のdeny');
    const stopped = send(); await waitFor(pending, 1000, '終了時deny');
    bot.denyToolApprovals(task.id, 'Task ended');
    assert(await decision(stopped) === 'deny', '終了でdenyしない');
    const restartApproval = store.createApproval({ taskId: task.id, kind: 'tool', binding: 'old', ttlMs: 30_000 });
    await bot.restoreAfterRestart();
    assert(store.getApproval(restartApproval.nonce).status === 'interrupted', '再起動でtool承認が失効しない');
    task.status = 'running'; store.saveTask(task);
    const before = rest.of('POST').length;
    for (const unsupported of [
      { tool_name: 'mcp__mail__send_email', tool_input: { to: 'person@example.invalid', body: 'fixture' } },
      { tool_name: 'mcp__filesystem__delete_file', tool_input: { path: 'C:/fixture/example.txt' } },
      { tool_name: 'mcp__unknown__opaque', tool_input: { value: 'arbitrary-opaque-credential' } },
    ]) {
      const unsupportedResponse = send({ ...input, ...unsupported });
      await sleep(30);
      assert(rest.of('POST').length === before, `未対応toolをDiscordへ中継した: ${unsupported.tool_name}`);
      assert(await decision(unsupportedResponse) === 'deny', `未対応toolを通した: ${unsupported.tool_name}`);
    }
    for (const credentialPath of ['/home/fixture/.claude/.credentials.json', 'C:/fixture/credentials.json', 'C:/fixture/token.json', 'C:/fixture/token-config.json', 'C:/fixture/.ssh/id_rsa', '.env', '.credentials.json', 'credentials.json', 'token-config.json']) {
      const sensitiveResponse = send({ ...input, tool_name: 'Read', tool_input: { file_path: credentialPath } });
      await sleep(30);
      assert(rest.of('POST').length === before, `認証ファイルをDiscordへ中継した: ${credentialPath}`);
      assert(await decision(sensitiveResponse) === 'deny', `認証ファイルを通した: ${credentialPath}`);
    }
    assert(await decision(send({ ...input, tool_input: { command: 'echo sk-proj-SECRET_CREDENTIAL_FIXTURE' } })) === 'deny', '秘密を通した');
    assert(await decision(send({ ...input, tool_input: { token: 'unknown-credential-fixture' } })) === 'deny', 'credential値を通した');
    assert(rest.of('POST').length === before, '秘密入力をDiscordへ表示した');
    assert(await decision(send('x'.repeat(70_000))) === 'deny', '過大本文を通した');
    assert(await decision(send('{bad json')) === 'deny', '不正JSONを通した');
    assert(await decision(send({ ...input, hook_event_name: 'PreToolUse' })) === 'deny', '違うhookイベントを通した');
  } finally { bot.stop(); await new Promise(r => srv.close(r)); store.close(); }
});

test('tool承認: TaskRunnerのtokenは終了/kill/起動失敗で失効し、環境変数だけで渡す', async () => {
  const cfg = loadConfig({ stateDir: tmpDir('tool-token'), env: {} });
  for (const end of ['close', 'kill', 'spawn-fail']) {
    let child; let env; let revoked = 0;
    const runner = new TaskRunner({ cfg, log() {}, spawnImpl(cmd, args, opts) {
      env = opts.env;
      assert(!JSON.stringify(args).includes(env.DISCORD_AGENT_PERMISSION_TOKEN), 'tokenをCLI引数へ出した');
      if (end === 'spawn-fail') throw new Error('fixture');
      child = { h: {}, stdout: { on() {} }, stderr: { on() {} }, on(e, f) { this.h[e] = f; }, kill() {} };
      return child;
    } });
    const task = { id: `t_token_${end}`, lane: 'act', prompt: 'local test' };
    const promise = runner.run(task);
    if (end === 'spawn-fail') { await promise; assert(!runner.permissionRuns.size, '起動失敗でtokenが残った'); continue; }
    const run = runner.permissionRuns.get(task.id);
    assert(/^[a-f0-9]{64}$/.test(run.token) && env.DISCORD_AGENT_PERMISSION_TOKEN === run.token, 'tokenを生成/渡していない');
    run.onRevoke = () => { revoked++; };
    if (end === 'kill') { runner.kill(task.id); assert(!runner.permissionRuns.has(task.id), 'killでtokenが残った'); }
    child.h.close(0); await promise;
    assert(!runner.permissionRuns.has(task.id) && revoked === 1, '終了でtokenが残った/複数回取り消した');
  }
});


test('実行: 同時実行は maxConcurrent まで・中止ボタンで kill・失敗はカードに出る', async () => {
  const killed = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const started = [];
  const runner = { run: async (t) => { started.push(t.id); await gate; return { code: killed.includes(t.id) ? 1 : 2, output: '', logTail: 'boom', durationMs: 1, killed: killed.includes(t.id) }; }, kill: (id) => { killed.push(id); return true; } };
  const { bot, rest, store } = await makeBot({ maxConcurrent: 1 }, { runner });
  const a = await bot.createTask({ text: '一つ目', channelId: 'dm1', authorId: OWNER });
  const b = await bot.createTask({ text: '二つ目', channelId: 'dm1', authorId: OWNER });
  await sleep(30);
  assert(started.length === 1 && store.getTask(b.id).status === 'queued', '同時実行数を守っていない');
  await bot.handleInteraction(interaction(3, { custom_id: `da:cx:${a.id}` }));
  assert(killed.includes(a.id) && rest.of('CALLBACK').at(-1).body.type === 7, '中止ボタンで kill していない');
  release();
  await waitFor(() => started.length === 2, 1000, '2つ目の開始');
  await waitFor(() => ['failed'].includes(store.getTask(b.id).status), 1000, '2つ目の失敗');
  assert(store.getTask(a.id).status === 'cancelled', '中止したタスクが cancelled でない');
  assert(JSON.stringify(rest.of('PATCH').at(-1).body).includes('boom'), '失敗時に最後のログを出していない');
});

test('実行: claude の失敗は ✅ でなく ❌・原因をカードに出す・「もう一度」ボタンがある', async () => {
  for (const shape of [
    { code: 3, output: '', logTail: 'AGENT_ERROR: permission_denials (tools: Bash)' },
    { code: 0, output: '', logTail: '' },
    { code: 1, output: 'error fixture', logTail: 'AGENT_ERROR: is_error' },
  ]) {
    const runner = { run: async () => ({ ...shape, outFile: 'x.md', durationMs: 1 }), kill: () => true };
    const { bot, rest, store } = await makeBot({}, { runner });
    const t = await bot.createTask({ text: '状況を返答して', channelId: 'dm1', authorId: OWNER });
    await waitFor(() => ['done', 'failed'].includes(store.getTask(t.id).status), 1000, '終了');
    const got = store.getTask(t.id);
    assert(got.status === 'failed', `✅ 扱いのまま: ${JSON.stringify(shape)} → ${got.status}`);
    const card = JSON.stringify(rest.of('PATCH').at(-1).body);
    assert(card.includes(`da:rr:${t.id}`), '「もう一度」ボタンが無い');
    if (shape.logTail) assert(card.includes('AGENT_ERROR'), '原因（ログ）をカードに出していない');
    assert(rest.of('POST').some((c) => String(c.body?.content || '').startsWith('❌ 失敗')), '完了通知が ❌ でない');
  }
});

test('実行: 直前のやり取り（同じチャンネル・完了/失敗・結果ファイルの絶対パス）を指示に添える', async () => {
  const cur = { id: 't_now', channelId: 'dm1', homeChannelId: 'dm1', createdAt: 1000, prompt: 'それちゃんと調査してる？', lane: 'ask' };
  const tasks = [
    { id: 't_prev', channelId: 'dm1', homeChannelId: 'dm1', createdAt: 900, status: 'done', lane: 'ask', prompt: '速度とトークン節約を深く調査して', outFile: '/home/x/state/out/t_prev.md' },
    { id: 't_other', channelId: 'dm2', homeChannelId: 'dm2', createdAt: 950, status: 'done', lane: 'ask', prompt: '別のチャンネル' },
    { id: 't_ref', channelId: 'dm1', homeChannelId: 'dm1', createdAt: 960, status: 'refused', lane: 'ask', prompt: '拒否したもの' },
    { id: 't_future', channelId: 'dm1', homeChannelId: 'dm1', createdAt: 2000, status: 'done', lane: 'ask', prompt: '後のもの' },
    cur,
  ];
  const recent = recentContext(tasks, cur, { outDir: '/o' });
  assert(recent.length === 1 && recent[0].id === 't_prev', `直前のやり取りの選び方が違う: ${recent.map((r) => r.id)}`);
  // 失敗が3件続いても完了タスクを押し出さない。失敗には結果パスを付けない
  const crowd = [...tasks, ...[910, 920, 930].map((at, i) => ({ id: `t_f${i}`, channelId: 'dm1', homeChannelId: 'dm1', createdAt: at, status: 'failed', lane: 'ask', prompt: `続き${i}` }))];
  const r2 = recentContext(crowd, cur, { outDir: '/o' });
  assert(r2.some((r) => r.id === 't_prev' && r.outFile) && r2.filter((r) => r.status === 'failed').length === 2 && r2.every((r) => r.status === 'done' || !r.outFile),
    `失敗の連続で完了タスクが押し出された／失敗に結果パスを付けた: ${JSON.stringify(r2.map((r) => [r.id, r.status, r.outFile]))}`);
  const w = wrapPrompt(cur, recent);
  assert(w.includes('t_prev') && w.includes('/home/x/state/out/t_prev.md') && w.endsWith(cur.prompt), '直前のやり取りが指示に入っていない');
  assert(w.indexOf('Scope:') >= 0 && w.indexOf('Scope:') < w.indexOf('t_prev'), '範囲の説明より前に文脈が来ている');
  assert(/does not cover deleting, sending, publishing, purchasing or cancelling/.test(w), '承認がローカル実行だけの許可だと伝えていない');
  assert(!wrapPrompt(cur).includes('Recent conversation'), '文脈が無いのに見出しを出した');
});

// ======================= 永続化 =======================
test('永続化: 再起動後も承認待ちが有効・実行中だったものは「中断」にして再実行しない', async () => {
  const file = path.join(tmpDir('db'), 'state.sqlite3');
  let store = await StateStore.open(file);
  const mode = store.db.prepare('PRAGMA journal_mode').get().journal_mode;
  assert(mode === 'wal', `WAL でない: ${mode}`);
  const first = await makeBot({}, { store });
  const pend = await first.bot.createTask({ text: 'act: 何か直して', channelId: 'dm1', authorId: OWNER });
  const run = { id: 't_running', lane: 'ask', prompt: 'x', authorId: OWNER, channelId: 'dm1', status: 'running', statusMessageId: 'm9', startedAt: Date.now() };
  store.saveTask(run);
  store.close();
  store = await StateStore.open(file);
  const second = await makeBot({}, { store });
  await second.bot.restoreAfterRestart();
  assert(store.getTask('t_running').status === 'interrupted' && second.runs.length === 0, '中断の扱いが違う');
  assert(second.rest.of('PATCH', /m9$/).length === 1, '中断をカードに反映していない');
  const a = store.listPendingApprovals().find((x) => x.taskId === pend.id);
  assert(a && store.getTask(pend.id).status === 'awaiting_approval', '承認待ちが再起動で消えた');
  await second.bot.handleInteraction(interaction(3, { custom_id: `da:ap:${pend.id}:${a.nonce}` }));
  await waitFor(() => second.runs.length === 1, 1000, '再起動後の承認での実行');
  store.close();
});

// ======================= Modal・コマンド =======================
test('Modal: Label(18)+TextInput(4) の形・送信値の取り出し・/form と /task と /status', async () => {
  const m = taskModal();
  assert(m.type === 9 && m.data.custom_id.length <= 100 && m.data.title.length <= 45, 'Modal の枠が違う');
  for (const c of m.data.components) {
    assert(c.type === 18 && c.label.length <= 45 && (c.description || '').length <= 100 && c.component.type === 4, 'Label/TextInput の形が違う');
  }
  const vals = modalValues({ components: [{ type: 18, component: { type: 4, custom_id: 'prompt', value: '長文\n二行目' } }, { type: 1, components: [{ type: 4, custom_id: 'lane', value: 'ask' }] }] });
  assert(vals.prompt === '長文\n二行目' && vals.lane === 'ask', 'Modal の値を取り出せない');
  const { bot, rest, runs } = await makeBot();
  await bot.handleInteraction(interaction(2, { name: 'form' }));
  assert(rest.of('CALLBACK').at(-1).body.type === 9, '/form で Modal を返していない');
  await bot.handleInteraction(interaction(5, { custom_id: 'da:modal', components: [{ type: 18, component: { type: 4, custom_id: 'prompt', value: '長文の指示' } }, { type: 18, component: { type: 4, custom_id: 'lane', value: 'ask' } }] }));
  await waitFor(() => runs.length === 1, 1000, 'Modal からの実行');
  assert(runs[0].lane === 'ask' && runs[0].prompt === '長文の指示', 'Modal の値でタスクを作っていない');
  await bot.handleInteraction(interaction(5, { custom_id: 'da:modal', components: [{ type: 18, component: { type: 4, custom_id: 'prompt', value: 'x' } }, { type: 18, component: { type: 4, custom_id: 'lane', value: 'rm' } }] }));
  assert(/使えない/.test(rest.of('CALLBACK').at(-1).body.data.content), '未知のレーンを Modal で受け付けた');
  await bot.handleInteraction(interaction(2, { name: 'task', options: [{ name: 'prompt', value: 'レポートの構成を一緒に考えて' }] }));
  await waitFor(() => runs.length === 2, 1000, '/task の指示（要承認でない内容）が実行に回る');
  await bot.handleInteraction(interaction(2, { name: 'status' }));
  const st = rest.of('CALLBACK').at(-1).body;
  assert(st.type === 4 && st.data.flags & MSG_FLAGS.EPHEMERAL, '/status が本人だけに見える形でない');
  v2Ok(st.data);
});

test('コマンド定義: 名前・説明・選択肢が Discord の上限内（PUT で一括登録する値）', async () => {
  const names = new Set();
  for (const c of COMMANDS) {
    assert(/^[a-z0-9_-]{1,32}$/.test(c.name) && !names.has(c.name), `名前が不正 ${c.name}`);
    names.add(c.name);
    assert(c.description.length >= 1 && c.description.length <= 100, `説明の長さ ${c.name}`);
    assert(JSON.stringify(c.contexts) === '[0,1]' && JSON.stringify(c.integration_types) === '[0]', 'contexts/integration_types');
    for (const o of c.options || []) {
      assert(o.description.length <= 100 && (o.choices || []).length <= 25, `option ${o.name}`);
      for (const ch of o.choices || []) assert(ch.name.length <= 100, `choice ${ch.name}`);
    }
  }
  const { bot, rest } = await makeBot();
  await bot.onReady();
  await bot.onReady();
  assert(rest.of('PUT', /\/applications\/333333333333333333\/commands$/).length === 1, '同じ定義を毎回登録している／登録していない');
});

// ======================= 差分 =======================
test('差分: 小さい差分は ```diff・大きい差分は .diff 添付・承認なしでは本体に当てない', async () => {
  const small = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n';
  const s = diffMessage(small, 't');
  assert(s.content.includes('```diff') && s.files.length === 0 && s.stat.add === 1 && s.stat.del === 1, '小さい差分の表示');
  const big = small + '+x'.repeat(3000);
  const b = diffMessage(big, 't');
  assert(b.content.length <= 2000 && b.files[0].name === 'changes.diff' && b.files[0].data === big, '大きい差分の添付');
  const { bot, rest } = await makeBot({ diffPreview: true }, { diffProvider: async () => small });
  await bot.createTask({ text: 'ログを読んで', channelId: 'dm1', authorId: OWNER });
  await waitFor(() => rest.of('POST', /messages$/).some((p) => /差分プレビュー/.test(p.body.content || '')), 1500, '差分プレビュー');
  const p = rest.of('POST', /messages$/).find((x) => /差分プレビュー/.test(x.body.content || ''));
  assert(p.body.flags & MSG_FLAGS.SUPPRESS_NOTIFICATIONS, '差分プレビューで通知を鳴らしている');
});


// ======================= health・設定 =======================
test('health: 127.0.0.1 だけで JSON（pid・gateway 状態）を返す／.env が無ければ standby', async () => {
  const dir = tmpDir('cfg');
  const cfg = loadConfig({ stateDir: dir, env: {} });
  assert(!cfg.configured && cfg.intents === INTENTS.DIRECT_MESSAGES, '空の設定で configured になった／DM の intents でない');
  fs.writeFileSync(path.join(dir, '.env'), `DISCORD_AGENT_BOT_TOKEN=${'y'.repeat(60)}\nDISCORD_AGENT_APPLICATION_ID=333333333333333333\nDISCORD_AGENT_OWNER_IDS=${OWNER}\nDISCORD_AGENT_CHANNEL_ID=555555555555555555\n`);
  const cfg2 = loadConfig({ stateDir: dir, env: {} });
  assert(cfg2.configured && cfg2.ownerIds[0] === OWNER && (cfg2.intents & INTENTS.MESSAGE_CONTENT), '.env を読めない／チャンネル用の intents が無い');
  assert(cfg2.claudeCommand.length === 1 && cfg2.claudeCommand[0] === 'claude' && cfg2.workDir === path.resolve(process.cwd()), 'claude の既定コマンド・作業ディレクトリが違う');
  const server = await startHealthServer(() => ({ ok: true, pid: process.pid, gateway: 'standby' }), 0);
  const port = server.address().port;
  assert(server.address().address === '127.0.0.1', '127.0.0.1 以外で待ち受けている');
  const body = await new Promise((res, rej) => http.get(`http://127.0.0.1:${port}/health`, (r) => { let d = ''; r.on('data', (c) => { d += c; }); r.on('end', () => res(d)); }).on('error', rej));
  const j = JSON.parse(body);
  server.close();
  assert(j.pid === process.pid && j.gateway === 'standby', 'health の中身が違う');
});

test('V2 カード: 承認・状態カードとも content/embeds なし・custom_id 100字以内・ボタン表示の切り替え', async () => {
  const task = { id: 't_v2', lane: 'act', prompt: 'x'.repeat(5000), authorId: OWNER, status: 'running', startedAt: Date.now() - 65_000 };
  const a = { nonce: 'ab'.repeat(8), expiresAt: Date.now() + 60_000 };
  v2Ok(approvalCard(task, a, { reasons: ['削除・上書き'], level: 'high' }));
  const done = approvalCard(task, a, { reasons: [], level: 'high' }, 'approved', OWNER);
  assert(JSON.stringify(done).includes('"disabled":true'), '処理後のボタンを無効にしていない');
  const s = statusCard(task, { tick: 1, logTail: 'compiling ```x```' });
  v2Ok(s);
  assert(JSON.stringify(s).includes('1分05秒') && JSON.stringify(s).includes('da:cx:t_v2'), '経過時間・中止ボタンが無い');
  assert(!JSON.stringify(s).includes('```x```'), 'ログ中の ``` を無害化していない');
});


export async function runSelfTest() {
  let pass = 0; const fails = [];
  console.log(`Discord Agent Remote self-test — ${tests.length} 項目（Discord にも実モデルにも接続しない）`);
  for (const t of tests) {
    try { await t.fn(); pass++; console.log(`  ✅ PASS ${t.name}`); }
    catch (e) { fails.push(t.name); console.log(`  ❌ FAIL ${t.name}\n       ${e.message}`); }
  }
  console.log(`\n結果: ${pass}/${tests.length} PASS${fails.length ? `（失敗: ${fails.length}）` : ''}`);
  return fails.length ? 1 : 0;
}
