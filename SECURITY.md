# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Use GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Include the version or commit, what you did, what you expected, and what happened. Do not include real tokens, user IDs or private data; a minimal reproduction with the self-test's fake Gateway and fake `claude` is ideal.

This is a one-person project. I will acknowledge a report as soon as I can and aim to fix confirmed issues promptly, but I cannot promise a fixed timeline.

## Scope

In scope: bypassing the owner check, replaying or forging approvals, the loopback hook endpoint accepting an unauthenticated or stale request, secrets or credential files reaching Discord through an approval card, the bot token reaching the `claude` child process, command injection through Discord input.

Out of scope: a compromised Discord account or PC, Discord or Claude Code vulnerabilities themselves, and the documented limits in the README's "What is not protected" section (best-effort secret detection, Claude Code deciding which actions need a prompt (reads in the work directory never do; in the optional `auto` mode, most actions do not), keyword-based risk detection, and actions you have pre-allowed in your own Claude Code `permissions.allow` settings, which run without a card).

## Supported versions

Only the latest commit on the default branch.

## Operating it safely

- Keep **Public Bot** off and invite the bot only to a server where you are the only member.
- Turn on two-factor authentication for the Discord account that owns the bot and the owner account.
- Keep the work directory small and free of secrets; read every approval card before you tap Allow.
- Never commit the state directory (`.env`, `state.sqlite3`, `logs/`).
