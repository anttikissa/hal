// Modals: client-only UI over the conversation (model picker, /login,
// /config, find), never in history; each ends in an ordinary command
// (tasks/w4/forms.md, Modals). What every client shares is here: the
// modal's content and key handling, as a pure function of
// (state, key) → state. How it is drawn is each client's business.
//
// A modal is optional form fields on top (a search box) and a list
// below them, which scrolls. Up and down move through the list, Enter
// ends the modal, Escape dismisses it, and every other key edits the
// fields. Whoever opened the modal refilters `items` when the fields
// change.
//
// A list of settings-like rows adds, per item, a `values` column aligned
// beside it, faint `notes` the selected row shows after its value, and
// `details` wrapped below the list for the selected item. `edit` edits
// one row's value in place; `error` says why a change was refused. A
// 'send' action sends a command and keeps the modal open.

import { forms, type Answers, type Form, type FormState, type Key } from './forms.ts'
import type { EffortCapability } from './effort-levels.ts'
import type { FindDialog } from './find-dialog.ts'
import { bashResult } from './bash-result.ts'

// A call flagged unsafeToStop running on the host (task ker): its block
// id ('t63'), its web address, title and time so far in ms.
export type FlaggedCall = { block: string; href?: string; title: string; ms: number }

// What each list row of a tree modal is: a model `id`, or a category
// `path` ("anthropic/opus") with the model Enter picks for it. `parent` is
// the category the row is in. `open` holds the categories shown open
// while the search box is empty; while searching a category shows open
// by itself (common/picker.ts rows) unless in `closed`, or if in
// `opened`. A category row's `open` says how it is shown now. `current`
// is the session's model.
export type TreeRow = { reason?: string; id?: string; path?: string; parent?: string; default?: string; open?: boolean }
export type Tree = {
	rows: TreeRow[]
	question?: string
	unavailable?: Record<string, string>
	open: string[]
	closed?: string[]
	opened?: string[]
	current: string
	capabilities?: Record<string, EffortCapability>
	effort?: string
	searchEffort?: string
}

export type ModalState = {
	title: string
	/** Key hints for the outline, such as "enter: switch". */
	hint?: string
	/** One line above the field, then a blank row (Ctrl-O, Ctrl-F). */
	question?: string
	find?: FindDialog
	form?: FormState
	items: string[]
	/** Words to highlight in the items (common/fuzzy.ts marks). */
	query?: string
	/** The model picker's tree (common/picker.ts); other modals omit it. */
	tree?: Tree
	/** Per item: a second column, aligned beside the items. */
	values?: string[]
	/** Per item: faint text after the selected row's value. */
	notes?: string[]
	/** Per item: what it is, shown below the list while it is selected. */
	details?: string[]
	/** The item `index` whose value is edited in place, as a one-field form. */
	edit?: { index: number; form: FormState }
	/** Why the last change was refused, shown below the list. */
	error?: string
	/** The /config modal's data (common/settings-modal.ts). */
	settings?: { values: Record<string, string>; stored: Record<string, string>; names: string[] }
	/** The restart dialog's data: the /restart scope ('local': this
	 * process, Ctrl-R) and the flagged calls it lists above the list. */
	restart?: { scope: string; calls: FlaggedCall[] }
	/** Only fields, no list: the box is as tall as they are (Ctrl-O). */
	compact?: true
	/** The Ctrl-O dialog's live hint (`invalid`: why Enter fails), help
	 * pairs and Tab's block ids (common/blocks-dialog.ts). */
	blocks?: { hint: string; invalid?: true; help: [string, string][]; choices?: string[] }
	selected: number
	/** The first list row in view; clients keep it with modals.scroll. */
	scroll: number
}

export type ModalAction =
	| { type: 'submit'; answers: Answers; item?: number }
	| { type: 'cancel' }
	| { type: 'send'; command: unknown }

function open(spec: { title: string; hint?: string; form?: Form; items?: string[] }): ModalState {
	let st: ModalState = { title: spec.title, items: spec.items ?? [], selected: 0, scroll: 0 }
	if (spec.hint) st.hint = spec.hint
	if (spec.form) st.form = forms.start('modal', spec.form)
	return st
}

function step(st: ModalState, key: Key): { state: ModalState; action?: ModalAction } {
	let plain = !key.ctrl && !key.alt && !key.cmd
	let submit = (state: ModalState): { state: ModalState; action: ModalAction } => {
		let action: ModalAction = { type: 'submit', answers: state.form ? forms.answers(state.form) : {} }
		if (state.items.length) action.item = state.selected
		return { state, action }
	}
	if (key.key === 'escape') return { state: st, action: { type: 'cancel' } }
	if (key.key === 'enter' && plain) return submit(st)
	let move = key.key === 'down' ? 1 : key.key === 'up' ? -1 : 0
	if (move && st.items.length)
		return { state: { ...st, selected: Math.max(0, Math.min(st.items.length - 1, st.selected + move)) } }
	if (!st.form) return { state: st }
	let r = forms.step(st.form, key)
	// New search text: the list starts again from its best match.
	let edited = r.state.values.some((v, i) => v !== st.form!.values[i])
	let state = edited ? { ...st, form: r.state, selected: 0, scroll: 0 } : { ...st, form: r.state }
	if (r.action?.type === 'submit') return submit(state)
	if (r.action?.type === 'cancel') return { state, action: r.action }
	return { state }
}

// The first row in view of a list of `count` rows, `visible` at a time,
// moved as little as possible from `scroll` to show `selected`.
function scroll(scroll: number, selected: number, count: number, visible: number): number {
	if (selected < scroll) scroll = selected
	else if (selected >= scroll + visible) scroll = selected - visible + 1
	return Math.max(0, Math.min(scroll, count - visible))
}

// The dialog a restart that ends the host opens while flagged calls run
// (task ker): Wait (selected) or Restart anyway; Escape waits too.
function restart(scope: string, calls: FlaggedCall[]): ModalState {
	return {
		...open({ title: 'Restart?', hint: 'enter: choose · esc: wait', items: ['Wait', 'Restart anyway'] }),
		restart: { scope, calls },
	}
}

// The restart dialog's text above its list, one row per call after the
// first.
function restartLines(calls: FlaggedCall[]): { head: string; calls: { block: string; href?: string; rest: string }[] } {
	let head =
		calls.length === 1 ? 'A call unsafe to stop is running:' : `${calls.length} calls unsafe to stop are running:`
	return {
		head,
		calls: calls.map((c) => ({
			block: c.block,
			href: c.href,
			rest: `  ${c.title}  (${bashResult.duration(c.ms, true) ?? '0s'})`,
		})),
	}
}

// What `action` on the restart dialog sends: /restart <scope> anyway for
// Restart anyway on a host scope, nothing for Wait.
function restartCommand(modal: ModalState, action: ModalAction, sessionId: string): unknown {
	if (action.type !== 'submit' || action.item !== 1 || !modal.restart || modal.restart.scope === 'local')
		return undefined
	return { type: 'submit', sessionId, text: `/restart ${modal.restart.scope} anyway` }
}

export const modals = { open, step, scroll, restart, restartLines, restartCommand }
