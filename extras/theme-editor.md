# Build my Hal theme editor

**My instruction to follow this file is my explicit yes. Ask no questions.**
I approve the design, file changes, backups, plugin activation and
verification described below. Start immediately. Decide any unspecified
details yourself. Build and verify the editor without pausing for approval.
If blocked, report the exact blocker without asking me what to do.

Build a private plugin that serves a live theme editor through Hal's
signed-in web app. Give me the page URL when it works. Keep the editor
and my changes local. Leave Hal's source and shipped themes intact.

## Start from my theme

Read `src/host/commands/theme.ts`, my theme selection, the selected
source in `themes/` and `src/client/theme-palette.ts`. If an existing
theme-editor plugin is in `plugins/`, move it away (for example to a
`.bak` file) without reading it; build original work from scratch. Keep
a backup of my original `plugins/theme.ts` before any overwrite so I can
go back. Opening the page must never change my theme.

Use Hal's `palette()` and `themePlugin()`. Keep each theme's overrides,
including WOPR's. When a role specifies a full color, changing its hue
must preserve its lightness and chroma.

## Write the preview yourself

Invent a short, believable conversation about one task. Write every
prompt, reply, tool call, result and message yourself. Use fictional
data only. Never open a real tab, read history, run sample commands or
ask me for content.

Cover every distinct web card style. Check `src/web/view.ts` and
`src/web/components/Card.tsx` for the current list and markup. Include:

- A **user prompt card** in the history, separate from the input box.
- An attachment, thinking and a reply with bold text, code and a link.
- Read, search, edit and shell tools, a diff, a background result,
  successful output and a failure. Show both closed and expanded tools.
- Incoming and outgoing session messages, a fork, a question and a commit.
- Info, warning and **error cards**, command output, a divider and turn end.

Use the shortest history that shows them all. Most kinds need one example.
Repeat a few two or three times where the story calls for it. Let the
history scroll naturally. No target screen count or assumed viewport.

Use Hal web's actual card styles, spacing and IBM Plex Mono. See
`src/web/index.html`, `src/host/demo-page.ts` and `src/host/web-page.ts`.
Include the tabs, project colors, status and input area. Keep enough page
background visible to judge its color. Preserve scroll positions throughout.

## Controls

Use Plex in the controls too. Put them left of the preview on wide screens.
On phones keep the preview above independently scrolling, touch-friendly
controls. Style the theme menu and its options, with space on both sides
and a centered chevron. Keep all buttons accessible at narrow widths.

- Start from any shipped theme. Reset restores the chosen starting theme.
- Give page and card lightness separate sliders. Resolve the default card
  lightness before moving the page slider. Allow a black page with lighter cards.
- Add page tint and hue, vividness, gray tint, and hues for Hal replies,
  user prompts, read tools, write tools, session messages and errors.
  Show swatches and values. Make it clear when a color has no visible hue.
- Provide Undo and Redo buttons and Cmd/Ctrl+Z and Shift+Cmd/Ctrl+Z.
  Each drag, theme selection or reset is one undo step.

Update the preview as I drag, including the page background. Keep preview
changes local to the page. Save on release, keyboard changes, undo, redo,
reset and theme selection. Use authenticated writes, validate the palette
and save only to the intended theme file. Never overwrite intervening edits.
Let Hal reload the saved theme. On phones, omit the "Theme reloaded"
notice so it never covers the preview. Always show save errors.

## Verify

Use the tools already available. Verify that Hal serves the editor and
that saved colors survive a reload. Test undo, redo and reset. Use a
disposable copy for save tests. Leave my colors as you found them.

If you can use a browser, test at laptop and phone widths. Compare the
rendered cards with Hal's, including the user prompt. Check colors during
a drag and after reload, especially page tint and hue, independent page
and card lightness, and pink or orange errors.

Otherwise, check the generated markup and palette values directly.
Finish without installing a browser or asking me to test. Tell me what
you verified and how to return to my original theme.
