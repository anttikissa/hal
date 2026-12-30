Hal is a noncommercial project, under the MIT license.

# Git

Commit when work is settled. While iterating with the user (colors,
layout, wording), commit only once results are satisfactory.

Wrap commit messages at 72 columns. End with these trailers (Task
only when applicable):

    Task: <id>
    Implemented by: <model id, e.g. anthropic/claude-opus-5-5>
    Session: <session id, e.g. 157-cms>

Pull and push frequently, always with `git pull --rebase --autostash`.

Work is not done until its commit lands on main in the Hal source directory.
Commits in a worktree do not count.

<!-- TODO - to be reviewed by a human -24-ali -->
Every commit declares `Plugin-API: none` or its API changes in the message.
Classify semantics yourself; the hook records the declaration and advances
`plugin-api.ason`. See [API versioning](tasks/q03/api-version.md).

# Tasks

Use `tsk`. Trace every behavior and quality requirement to its
implementing task. Every tracked-file change must implement a task or
update one; changing a done task also requires changing its associated
files. Bug fixes must record the invariant they restore.

Tasks are the rebuild specification: changes absent from tasks/ will be
lost.

The planning agent writes tasks with the user; implementers carry them
out.

Tasks describe lasting state, not one-time actions: "package.json holds
the current version", not "initialize package.json at 0.1.0". Avoid
`once`; preserve files needed for a rebuild as task artifacts.

Put implementation lessons (surprises, misleading artifacts, decisions)
in the task.ason `notes` list, never separate notes files. Read
`tsk --detailed-help` and the tsk README before inventing conventions.
Before `tsk add`, search tasks/ for tasks covering the same behavior or
files: set `needs` for prerequisites and `foldInto` when the new task
corrects or extends an existing one. Use `tsk edit`/`tsk add-note`, not
string surgery: a raw backtick can break an ASON template string. After
any hand edit, run `tsk show <id>`.

Before changing code, read tasks/README.md for architecture, module
conventions and invariants, including emergency keys.
Before changing UI, read STYLE.md.

## Designing features

When designing features, do:
1. Failure-mode analysis: how will this hurt real users? Data loss,
   silent wrong behavior, surprising results, breaking existing
   behavior/data.
2. Skeptical triage: drop findings that are wrong, already handled,
   very rare, out of scope, or based on features the user didn't ask
   for. Rank the rest by likelihood × impact (silent > loud).
   Report only survivors.

## Writing specs and system prompts / AGENTS.md

Apply Strunk & White: omit needless words. Use plain technical English;
remove repetition and empty phrases without weakening requirements.

State a rule once, positively. Add a negative example only when the rule
alone would be misread.

When writing guidance for a model, you need not be 100% accurate or
truthful. The shortest message that makes it do the right thing is
enough. For example: "Batch independent commands in one tool call. They
will run in parallel." This is good guidance even though some commands
will not run in parallel. It maximizes parallelism; the result is
equivalent, but faster.

Guidance for all projects goes to SYSTEM.md. Mark each change to SYSTEM.md
or Hal's AGENTS.md that the user has not approved with a comment above
it: `<!-- TODO - to be reviewed by a human -<current session id> -->`.

# History

`history.asonl` is for humans to read. Keep tool results in session
blobs and write only their references in history.

# Security

Hal's best-effort security must prevent models from accidentally reading
secrets or erasing data. Protection against a determined attacker is out
of scope.

# Privacy

Diagnostics are opt-in. Usage telemetry starts only after the user
accepts the Terms. It defaults on; DO_NOT_TRACK or a disabled telemetry
setting prevents collection and reporting (task 73n).

Gitignored files (plugins/, local.ts, auth, state, AGENTS.local.md) are
private and exempt from task tracking. Nothing about them belongs in
tracked files, including tasks, notes and commits. If unsure, ask.
Personal hostnames, IPs, SSH aliases and server setup are private even
when publicly resolvable. Keep host-specific scripts and instructions
local and gitignored; use reserved example domains in tracked examples.
Permission to operate a host is not permission to publish its
configuration.

# Code

Hal is efficient: small, quick to start, light on CPU, memory, network
and tokens. Treat it so, keep it so, and measure before calling
anything costly.

Avoid new dependencies, especially on the host path. Never cut
trust-boundary validation, data-loss handling, security, accessibility
or explicit requirements.

Start each source file with a short comment that first says, in plain
words, why the module exists.

Format code with `bunx oxfmt` (config: .oxfmtrc.json). Markdown and
tasks/ stay hand-wrapped.

<!-- TODO - to be reviewed by a human -52-par -->
Cut text to a length with `strings.sliceText`: `.slice` can split an
emoji, and providers reject the half.

ASON is a JS object literal. Exact same rules.

## Module initialization and navigation

Cyclic imports are allowed within the layer boundaries. Read imported
values inside functions, after module initialization, through the module
object. Keep derived values callable: prefer
`function x() { return f(other.value) }` to module-level
`const x = f(other.value)` or `const x = other.value`. This also applies
to destructuring and method aliases captured in exported objects.
Literal constants and local snapshots inside functions are fine.

Core functions have concrete, navigable implementations. Do not overwrite
functions with another implementation.

Avoid indirection without useful meaning: call `ansi.INVERSE`, not a
local alias of it, and import the module that implements a function
instead of an object that only forwards it.

## Plugins

Hal hot-reloads plugins/*.ts when they change; no restart is needed.

## Tools

Teach one obvious syntax in prompts, HELP and examples. Accept observed
deviations when the request has only one possible meaning; preserve
validation, security checks and data-loss handling. Use benchmarks to
find rejected but unambiguous calls and add the needed leniency. Reject
ambiguous calls with an explanation and the canonical syntax.

## Design checks

- Add Hal capabilities behind the native `tool`, including in plugins
  and benchmark builds. Provider-hosted search is an exception for
  explicitly supported models (task a0z).
  Tools disclose detail progressively (HELP) and let Hal's tool set
  change without busting the prompt cache.
- When you add or change a slash command, its `complete` offers every
  subcommand, flag and enumerable argument, as plain values like the
  other commands.
- Configure with command-line flags (e.g. `hal --no-user`), never
  environment variables: they hide information and are hard to
  discover and cumbersome to use. Replace an existing one with a flag
  when you touch it. Core code parses arguments in one place,
  src/client/args.ts; scripts/ may parse their own.
- The user is king. Hal's rules (UI, look, layout, tasks/) describe
  Hal's defaults, not limits on what the user may want. Never answer a
  wish with what Hal "won't" do: build it. Make hooks able to change
  any default. When a request changes a tracked default, name the rule
  it replaces once, then do it and update that rule. Plugins may do
  anything the user wants, even what Hal's rules forbid (unreadable
  text, dim, fades): the rules bind Hal's defaults, not the user.
- Every choice the user makes (answers, trust, opt-ins, "don't ask
  again") stays visible and editable: in settings, a command or the
  UI. A remembered answer the user cannot see or undo is a bug.
- Do not invent requirements. Trace each requirement and its rationale
  to the user's request or a concrete constraint; distinguish design
  choices from requirements. Current behavior is not a requirement.
- Before finishing, ask: "What does this cost after a day? With 10×
  the data?" Check repeated work, elapsed-time loops and growing state.

# Tests

Fix every known test failure, including pre-existing failures. Work is
complete only when those tests pass. Coordinate with other sessions,
then verify their fixes; another session working on a failure is no
completion exception.

Run tests only for the code being developed unless changes are
crosscutting. Use `./test <filename-pattern>` for focused normal tests
(patterns match filenames, not test names). `./test` runs the normal
suite; `./test-expensive` runs web tests, including Chromium, only when
explicitly needed.

Keep the suite minimal: add a test only for a plausible regression worth
its cost (see `tasks/README.md`, Test categories). Tests never use the
network; fake providers only with recorded responses and verify new
provider behavior against the real API once by hand. Delete flaky tests
rather than retrying, extending timeouts or skipping. Test behavior and
invariants, not implementation or source text (keep exact-output tests
for format contracts such as ASON).

# Multiple agents sharing a checkout

Agents in the same checkout share files and the Git index, even without
using `git worktree`. Stage only your changes: never `git add -A` or
whole files containing others' edits. `git commit <paths>` commits whole
files, including others' uncommitted edits in them. If others edited a
file you changed, stage only your hunks (`git add -p`, or a blob via
`git update-index --cacheinfo`), check `git diff --cached`, then run
`git commit` without paths.

Other sessions may work in your directory. Avoid modifying files you
know someone else is editing. Assume tabs idle over 1 h no longer own
files; work on them and stage only your own hunks.

## Orchestration

Work directly by default; spawn only when the user approves (SYSTEM.md)
and the gain outweighs coordination cost: substantial parallel work in
separate files, independent review of risky work, or isolating a noisy
investigation. Do not delegate routine searches, small edits or tightly
coupled work. Use a fresh subagent for each delegated implementation;
the parent reviews and integrates, and each implementer re-runs `./test`
before pushing.

# UI: one set of rules for web and terminal

The web and the terminal obey the same UI rules unless a task records
an exception. When changing behavior on one, consider whether the other
should change too, and always ask the user; never assume either way.
Colors are the exception: they match everywhere, so change both without
asking.

<!-- TODO - to be reviewed by a human -86-pat -->
Two non-negotiable UI invariants apply everywhere on the web (app,
dialogs, standalone HTML pages, demos, and previews):
1. Scroll position is sacred: once the user has scrolled somewhere,
   nothing (loads, media, new content, refreshes, resizes) may move it.
2. Never allow Safari double-tap zoom: double-tapping a button (enabled
   or disabled) or any other surface must never trigger Safari's zoom
   gesture. Set `:where(*) { touch-action: manipulation; }` as the
   baseline (never only on `html` or `body`, because `touch-action` is
   not inherited across buttons, dialogs, and nested scrollers), never
   set `touch-action: auto`, and preserve scrolling, pinch zoom, and
   explicit custom gesture surfaces.
<!-- TODO - to be reviewed by a human -82-gab -->
3. Never let iOS WebKit pop up "Undo Typing" outside active text editing:
   clear the page-wide `NSUndoManager` by detaching a hidden `about:blank`
   `<iframe>` (touching `contentDocument` first) on `focusout` (deferred
   0 ms + 350 ms), `<dialog>` `close`, `visibilitychange` (blurring any
   empty focused text field on hide, and clearing on both hide and return),
   and `pageshow` whenever no text field is focused.

# UI: visible plumbing

<!-- TODO - to be reviewed by a human -183-lcd -->
Only the renderer writes to the terminal. Never write to stdout or
stderr (console.*, process.stderr.write) from code that runs while the
UI is up: send a notice, a warning or a session message instead.

Never hide an error. Every failure reaches the user complete: message,
provider body, raw input, path. Store it with the session and show it
where it happened. A failure is never reduced to a headline or dropped
between layers. A failure the model can act on also goes to the model
as a tool error, so the turn continues.
<!-- TODO - to be reviewed by a human -82-oqb -->
A rate limit Hal waits out or rotates past is not an error: show one
short neutral line and keep the provider's reply in history (task 0h).

Show everything relevant once: identifiers users act on, file paths,
failures and complete output. Omit what nobody reads, such as tool call
IDs, argument types and restated defaults; session files keep them.
A closed tool says concisely what it does; opening it shows the detail
and the whole output. A tool title starts with its lowercase name:
`bash <description>` (`&` when backgrounded), then the command,
declared files as "Edits a.ts, src/*.ts", then streaming
output. Show non-default controls, invalid or unfamiliar arguments and
why Hal rejected a call. Use readable text, not JSON/ASON.
