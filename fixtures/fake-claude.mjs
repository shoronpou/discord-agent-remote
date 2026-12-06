#!/usr/bin/env node
// 偽の `claude` 実行ファイル（テスト専用・モデルにもネットワークにもつながない）。
// bot の TaskRunner から本物の子プロセスとして起動され、渡された引数と環境を FAKE_CLAUDE_DUMP に書き出し、
// FAKE_CLAUDE_MODE に応じて Claude Code の `--output-format json` に似た出力を返す。
//
//   ok            … 成功の JSON
//   denials       … 成功の形だが permission_denials が1件ある
//   is_error      … is_error: true
//   garbage       … JSON でない出力
//   invalid       … JSON だが result 形式でない
//   exit7         … 正しい JSON を返したうえで終了コード 7
//   stderr        … stderr に数行出してから成功
//   sleep         … 長く待つ（中止・タイムアウトの検証用）
//   hook          … --settings の PermissionRequest HTTP hook を、Claude Code と同じやり方
//                   （allowedEnvVars の範囲で $VAR を展開）で呼び、許可されたときだけ成功を返す
import fs from 'node:fs';

const argv = process.argv.slice(2);
const mode = process.env.FAKE_CLAUDE_MODE || 'ok';
const dump = (extra = {}) => {
  if (!process.env.FAKE_CLAUDE_DUMP) return;
  fs.writeFileSync(process.env.FAKE_CLAUDE_DUMP, JSON.stringify({
    argv, cwd: process.cwd(), mode,
    token: process.env.DISCORD_AGENT_PERMISSION_TOKEN || '', task: process.env.DISCORD_AGENT_TASK || '',
    hasBotToken: Object.prototype.hasOwnProperty.call(process.env, 'DISCORD_AGENT_BOT_TOKEN'), ...extra,
  }));
};
const result = (over = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'fake result', permission_denials: [], ...over });

dump();
switch (mode) {
  case 'ok': process.stdout.write(result()); break;
  case 'denials': process.stdout.write(result({ result: 'tool was denied', permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'SECRET_FIXTURE_INPUT' } }] })); break;
  case 'is_error': process.stdout.write(result({ is_error: true, result: 'error fixture' })); break;
  case 'garbage': process.stdout.write('not json SECRET_FIXTURE_INPUT'); break;
  case 'invalid': process.stdout.write(JSON.stringify({ result: 'success-shaped but invalid' })); break;
  case 'exit7': process.stdout.write(result({ result: 'looks done' })); process.exitCode = 7; break;
  case 'stderr': process.stderr.write('progress line 1\nprogress line 2\n'); process.stdout.write(result()); break;
  case 'sleep': await new Promise((r) => setTimeout(r, 60_000)); break;
  case 'hook': {
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]);
    const hook = settings.hooks.PermissionRequest[0].hooks[0];
    const expand = (v) => String(v).replace(/\$([A-Z0-9_]+)/g, (m, name) => (hook.allowedEnvVars.includes(name) ? process.env[name] ?? '' : ''));
    const headers = { 'Content-Type': 'application/json', ...Object.fromEntries(Object.entries(hook.headers).map(([k, v]) => [k, expand(v)])) };
    const body = { hook_event_name: 'PermissionRequest', tool_name: process.env.FAKE_CLAUDE_TOOL || 'Bash',
      tool_input: JSON.parse(process.env.FAKE_CLAUDE_INPUT || '{"command":"node --version"}') };
    let behavior = 'deny';
    try {
      const res = await fetch(hook.url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
      behavior = (await res.json()).hookSpecificOutput?.decision?.behavior || 'deny';
    } catch { behavior = 'deny'; }
    if (behavior === 'allow') process.stdout.write(result({ result: `ran: ${body.tool_input.command}` }));
    else process.stdout.write(result({ result: 'blocked', permission_denials: [{ tool_name: body.tool_name, tool_input: body.tool_input }] }));
    break;
  }
  default: process.stderr.write(`unknown FAKE_CLAUDE_MODE ${mode}\n`); process.exitCode = 64;
}
