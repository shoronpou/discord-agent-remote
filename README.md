# discord-agent-remote

> Send tasks to Claude Code on your PC from a Discord DM, and approve every risky tool call from your phone.

English | [日本語](README.ja.md)

![Message and approval flow: phone, Discord DM, bot, claude CLI, PermissionRequest hook, approval card, allow or deny](docs/flow.svg)

## What it is, and why

Claude Code does real work on your machine: it edits files, runs shell commands, browses. That is exactly why it asks for permission, and why it normally needs you at the keyboard to say yes.

`discord-agent-remote` is a small bot that moves that conversation to your phone. You DM a task to your own Discord bot. The bot starts `claude -p` on your PC. Whenever Claude Code raises a permission request, the request arrives as a card in your DM, showing the exact tool input. You tap **Allow once** or **Deny**, and the run continues or stops.

- No inbound ports, no tunnel, no hosted service. The bot makes outbound connections to Discord only; the hook endpoint listens on `127.0.0.1`.
- No dependencies. Node.js 24 built-ins only (`WebSocket`, `fetch`, `node:sqlite`); the Discord Gateway client is written against the official docs.
- It does not weaken Claude Code's own safety. Tasks run in Claude Code's `default` permission mode, so every action Claude Code would ask about (shell commands, file edits) becomes a card on your phone. The bot adds an owner-only gate on top and refuses what it cannot show safely.

Not affiliated with Anthropic or Discord.

## Features

- **Owner-only control.** Messages, slash commands, buttons and forms are accepted only from the Discord user IDs you list. Anything else is refused and written to an audit table.
- **Per-tool approval cards** through Claude Code's `PermissionRequest` HTTP hook. Each card is bound to a one-time nonce, a TTL (at most 5 minutes), the task, the tool name and a SHA-256 of the tool input, and is re-checked when you tap. Long inputs are attached in full.
- **Refusal before display.** Secrets, credential files, unknown MCP tools and delete/send/publish-like input never become a card; the hook is answered with deny.
- **Task approval.** The default `act` lane asks you before the task starts at all. Risky words in your message (send, delete, push, purchase, token...) also force a card on any lane.
- **Two lanes.** `act` for normal work, `ask` for read-only questions (Read, Glob, Grep only).
- **Phone-friendly output.** One status card per task, edited every few seconds; a new message when the task finishes (that is what notifies your phone); long results attached as `.md`; a diff preview when files changed in the work directory (git).
- **Burst merging.** Several quick messages become one task (3 s window, 15 s cap). Attachments are passed as URLs.
- **Survives restarts.** Tasks, approvals and the Gateway session live in SQLite (WAL). After a restart, running tasks are marked interrupted and never re-run on their own.
- **Optional:** voice messages transcribed locally with faster-whisper (off by default), and a private-server channel mode that opens one thread per task.

## Quick start

Requirements: Node.js 24 or newer; the Claude Code CLI installed and signed in (`claude` on `PATH`, with `--permission-mode`, `--permission-prompts` and HTTP hooks; verified with Claude Code 2.1.337; check `claude --help`); a Discord account.

**1. Create the Discord app.** In the [Developer Portal](https://discord.com/developers/applications): New Application, then Bot, then Reset Token (copy it once). Turn **Public Bot** off. Copy the Application ID from General Information. The Message Content intent is not needed for DM mode.

**2. Invite it to a server only you are in.** Discord only lets you DM a bot you share a server with. Create a private server, then open (replace `APP_ID`):

```
https://discord.com/oauth2/authorize?client_id=APP_ID&scope=bot%20applications.commands&permissions=309237763136
```

**3. Find your user ID.** Settings, Advanced, enable Developer Mode; then right-click your name and Copy User ID.

**4. Put the secrets in the state directory.** The state directory is `%APPDATA%\discord-agent-remote` on Windows and `~/.discord-agent-remote` elsewhere (override with `DISCORD_AGENT_HOME`).

```powershell
# Windows
New-Item -ItemType Directory -Force $env:APPDATA\discord-agent-remote | Out-Null
Copy-Item .env.example $env:APPDATA\discord-agent-remote\.env
notepad $env:APPDATA\discord-agent-remote\.env
```

```sh
# macOS / Linux
mkdir -p ~/.discord-agent-remote && cp .env.example ~/.discord-agent-remote/.env
chmod 600 ~/.discord-agent-remote/.env && "${EDITOR:-nano}" ~/.discord-agent-remote/.env
```

Fill in `DISCORD_AGENT_BOT_TOKEN`, `DISCORD_AGENT_APPLICATION_ID` and `DISCORD_AGENT_OWNER_IDS`. The `.env` never goes in this repository (it is git-ignored as a safety net).

**5. Check, then start.** Start the bot from the folder you want Claude Code to work in (or set `workDir`, see below). That folder must not contain or sit inside the state directory; the bot refuses to start if it does.

```sh
npm test                 # offline self-test, no Discord, no model
node bot.mjs --check     # asks Discord who the token belongs to; prints only the token length
cd /path/to/your/project && node /path/to/discord-agent-remote/bot.mjs
```

Now DM the bot `/help`. Try `ask: what files are in this folder?` first, then a normal message such as `fix the typo in README.md` and watch the approval cards arrive.

**6. Optional: start at logon (Windows).**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-autostart.ps1 -WorkDir D:\projects -Start
# remove it later:  ... -File .\install-autostart.ps1 -Uninstall
```

This registers a per-user scheduled task (logon and resume from sleep, hidden console, no credentials inside the task). The script is not run by the tests. On macOS or Linux, use `launchd` or a systemd user unit that runs `node bot.mjs`; none is bundled.

### Using it

- Plain DM text becomes a task. Prefix `!ask ` or `ask: ` to pick the read-only lane; the default is `act`.
- `/task`, `/form` (long text), `/status`, `/approve` (re-post pending cards), `/cancel <task id>`, `/help`.
- Buttons on the status card: Stop, and Run again after a failure.
- From the PC: `node bot.mjs --notify report.md [--attach a.pdf,b.py]` posts a message (and up to 10 files) to your DM.

## Configuration

Secrets come from the environment or `<state dir>/.env`; everything else is optional in `<state dir>/config.json` (see `config.example.json`).

| Environment variable | Meaning |
|---|---|
| `DISCORD_AGENT_BOT_TOKEN` | Bot token (secret) |
| `DISCORD_AGENT_APPLICATION_ID` | Application ID |
| `DISCORD_AGENT_OWNER_IDS` | Comma-separated Discord user IDs that may control the bot |
| `DISCORD_AGENT_GUILD_ID`, `DISCORD_AGENT_CHANNEL_ID` | Optional private server and command channel; enables one thread per task (turn on the Message Content intent) |
| `DISCORD_AGENT_HOME` | Override the state directory |
| `DISCORD_AGENT_WORKDIR` | Folder Claude Code works in (default: current directory) |
| `DISCORD_AGENT_CLAUDE` | Path of the `claude` executable (default: `claude` on `PATH`) |

| `config.json` key | Default | Meaning |
|---|---|---|
| `defaultLane`, `allowedLanes` | `act`, `["act","ask"]` | Lanes users may pick |
| `approvalLanes` | `["act"]` | Lanes that always need a run approval. `act` cannot be removed |
| `approvalTtlMinutes` | 30 | How long a run approval stays valid (tool approvals: at most 5 minutes) |
| `taskTimeoutMinutes` | 40 | The `claude` process is stopped after this |
| `maxConcurrent` | 1 | Parallel tasks |
| `debounceMs`, `debounceMaxMs` | 3000, 15000 | Burst merging window and cap |
| `maxPromptChars` | 6000 | Longer prompts are truncated |
| `permissionMode` | `"default"` | `default` sends every shell command and edit to your phone; `auto` lets Claude Code's classifier allow most actions silently. Env: `DISCORD_AGENT_PERMISSION_MODE` |
| `claudeCommand` | `["claude"]` | Command as an argv array, e.g. `["D:/tools/claude/claude.exe"]` |
| `workDir` | current directory | Folder Claude Code works in |
| `healthPort` | 19995 | Loopback port for `/health` and the hook endpoint |
| `diffPreview` | true | Post a git diff of the work directory after a task |
| `registerCommands` | true | Register the slash commands with Discord at startup |
| `voice.enabled`, `voice.python`, `voice.model` | false, `python` (Windows) / `python3`, `large-v3-turbo` | Local voice transcription (needs `pip install faster-whisper`) |

The state directory also holds `state.sqlite3`, `out/<task>.md` (full results) and `logs/bot.log`. Edit `.env` or `config.json`, then restart the bot.

`claudeCommand` is spawned without a shell, so an npm `.cmd` shim cannot be used on Windows; point it at the real `claude.exe` (or `["node", "path/to/cli.js"]`).

## Security model

**Goal.** Whoever holds your phone's Discord session should not be able to do more than you explicitly approve on your PC, and nobody else should be able to do anything.

**Threats considered.** Other Discord users messaging the bot; a stray local process calling the hook endpoint; replayed, double-tapped or stale approval buttons; a task changed after you approved it; secrets leaking into Discord through approval cards; prompt injection that makes Claude request something you did not intend.

**What is protected**

- Only IDs in `DISCORD_AGENT_OWNER_IDS` can create tasks or press any button. An empty list refuses everyone. Other attempts are answered with "owner only" and recorded.
- A run approval is bound by SHA-256 to the task, lane, prompt and author. If the stored task changes after the card is posted, the tap is refused (`deny_drift`). Nonces are random, single-use, and flip from `pending` in one atomic update, so a double tap cannot run twice.
- The hook endpoint accepts only `POST` with a JSON body of at most 64 KB and a 256-bit random Bearer token that exists for one run only (constant-time comparison), plus a matching task ID, while that task is running and the Discord connection is ready. At most 8 requests wait at once.
- The token reaches `claude` only through an environment variable that Claude Code interpolates into the hook header. It is never in the command line or the settings JSON. The bot's own Discord token is stripped from the child's environment.
- Tool approval is bound to the task, the tool name and the SHA-256 of the exact input; a changed input, expiry, cancel, task end, Discord disconnect or restart turns the answer into deny. Nothing is stored as a permanent allow rule.
- Before anything is displayed, the bot refuses unknown MCP tools (their input and effects cannot be inspected), credential files such as `.env`, `.ssh/`, `credentials*`, `id_rsa`, and inputs matching secret patterns, and the exact values of secret-named environment variables of the bot process. Delete/send/publish/purchase-like input is refused rather than relayed.
- Prompts are passed to `claude` as one argv element with `shell: false`; nothing from Discord is concatenated into a command string. `claude` gets exactly one extra directory (`out/`), never the state directory that holds `.env`.
- The bot reads the CLI's JSON result. Permission denials, `is_error`, malformed output or a non-zero exit code mark the task failed; only the result text is stored, and denied tool inputs are never logged.

**What is not protected (honest limits)**

- **Secret detection is best-effort.** It is a set of regular expressions plus exact matches of known environment values. A secret in an unusual shape can appear on a card. Read each card before you tap.
- **Only prompts Claude Code actually raises reach you.** In `default` mode that is every shell command and edit, but reads inside the work directory are allowed without a card. If you set `"permissionMode": "auto"`, Claude Code's classifier allows most actions silently and you only see what it escalates: in our test with Claude Code 2.1.337, a Bash command writing a file, even outside the work directory, ran with no card at all. Keep the work directory small, and never put secrets in it.
- **Your own Claude Code settings still load.** The runner does not isolate setting sources, so anything you have pre-allowed in `permissions.allow` (for example `Bash(npm:*)`) runs without a card, and your global hooks run too. Review those settings before relying on per-step approval.
- **This is not a sandbox.** After you allow a Bash command it runs with your user's rights. The send/delete keyword lists are heuristics, and a paraphrase can slip through them.
- **Discord is in the path.** Task text, the tool inputs shown on cards and results travel through Discord's servers. Do not use this for data you would not put in a private Discord chat.
- **Your Discord account is the remote control.** Use two-factor authentication, keep Public Bot off, and invite the bot only to a server where you are the only member.
- **Local access.** Any process running as your user can read the `.env` and call the loopback port (though not without a per-run token). The tests do not cover a compromised PC.
- **Prompt injection** in files or web pages Claude reads can still make it request a tool call. The approval card is the last gate.
- **Verification scope.** The self-test uses fakes only. An earlier private version of this code was exercised against the real Discord Gateway and Claude Code's HTTP hook; this repository snapshot has been verified offline only (see Tests).

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Tests

```sh
npm test      # same as: node bot.mjs --self-test
```

33 checks, no dependencies, no network, no model. They cover the Gateway state machine (Hello, Identify, Resume, zombie detection, close codes), REST rate limiting, owner-only authorization, approval binding (replay, tampering, expiry, double tap, restart), the loopback hook (bad token, oversize body, secrets, unknown tools, disconnects), configuration, and the runner.

The runner tests start a **fake `claude` executable** (`fixtures/fake-claude.mjs`) as a real child process. They check the exact argument vector, that the prompt stays a single argument, that the hook token is only in the environment, that the bot token is not passed on, how denials, errors, malformed output and exit codes are classified, kill and timeout handling, and one end-to-end path: the fake CLI reads the `--settings` hook definition, calls the bot's loopback endpoint like Claude Code would, the owner taps Allow or Deny on a fake approval card, and the task ends done or failed.

Also checked once by hand with the real Claude Code 2.1.337 and a real model (no Discord): the runner's exact arguments make Claude Code call the loopback hook with the right token for a Bash command; Deny stopped it (exit 1, no file written) and Allow let it run (exit 0, file written).

Not tested here: the real Discord service and phone UI, voice transcription, `install-autostart.ps1` (parsed only), and Linux or macOS.

## Layout

| File | Role |
|---|---|
| `bot.mjs` | Gateway, REST, authorization, approvals, task queue, hook endpoint, `/health` |
| `runner.mjs` | Builds the `claude -p` command, hook settings, result decoding, process control |
| `selftest.mjs`, `fixtures/fake-claude.mjs` | Offline tests and the fake CLI |
| `voice_transcribe.py` | Optional local transcription helper |
| `install-autostart.ps1` | Optional Windows autostart |

## Known limits

- The bot's own messages are in Japanese for now; the code and strings are plain and easy to translate.
- `--output-format json` returns the answer at the end, so the status card shows a spinner and elapsed time rather than a live tool log.
- The keyword filter on tool input is blunt on purpose: a command such as `git push` or `rm`, or a file whose text contains "delete", is refused instead of being shown. Do those steps yourself.
- Discord strips non-ASCII characters from uploaded file names.
- The Gateway does not replay DMs sent while the PC was off.

## License

[MIT](LICENSE). Optional voice transcription uses [faster-whisper](https://github.com/SYSTRAN/faster-whisper) (MIT), which is not bundled.
