# Changelog

What changed in each Hal release, newest first.

## 0.3.1 - 2026-12-20

- Add Terms and simple telemetry, respecting DO_NOT_TRACK.
- Fix: /sync no longer shows an empty screen or discards changes under certain conditions.

## 0.3.0 - 2026-12-20

- A better intro.
- /sync, the command that syncs local and remote files with hal -r, is
  now AI-assisted.
- Fixed: the Find dialog is fast again.
- Fixed: keep the current account when creating a new tab.

## 0.2.0 - 2026-12-18

The first release with a real version number.

Hal is a coding harness for the terminal, with a web client. It works
with your Claude, GPT and Gemini subscriptions, and we aim to stay
within each provider's terms. It starts fast, uses few tokens and puts
the terminal experience first.

- Tabs that run side by side, in the terminal and the browser.
- Plugins that reload when you save them.
- Ctrl-F search across every tab.
- /rebase: edit a tab's context like a Git rebase. Drop or rewrite
  earlier prompts, replies and tool output, then carry on.
- Background jobs, scheduled jobs and subagents.
