# Changelog

What changed in each Hal release, newest first.

## 0.3.0 - 2026-12-20

### New
- Themes are built from a few base colors. A theme can set card
  lightness separately from the page, and errors are vivid red in
  every theme.
- The intro shows each theme with real transcript cards, asks which
  model Hal should use by default, and offers a prompt that builds
  your own live theme editor.
- /sync shows a plain file list first and can merge everything in one
  step.
- Settings show every config name and highlight the ones you changed.

### Fixed
- Ctrl-F works while Hal updates its search index. It shows progress
  and the number of matches. A typical search takes 0.5 s instead
  of 8 s.
- New tabs, forks and subagents keep the account you chose with
  /account.

## 0.2.0 - 2026-12-18

The first release with a real version number.

Hal is a coding harness for the terminal, with a web client. It works
with your Claude, GPT and Gemini subscriptions, and we aim to stay
within each provider's terms. It starts fast, uses few tokens and puts
the terminal experience first.

- Tabs that run side by side, in the terminal and the browser.
- Plugins that reload when you save them.
- Ctrl-F search across every tab.
- Undo for /clear, /compact and /rebase.
- Background jobs, scheduled jobs and subagents.
- Color themes, and one-command setup on a server.
