// The /config modal (task c0h): a row per setting of common/settings.ts,
// with the label, value and technical name. The selected row shows
// its default and description below the list. Typing filters by
// name and label. Left/Right step an integer, boolean or choice. Enter
// or Space cycles a boolean or choice, or edits a value in place: Enter
// saves, Escape restores. Every change is sent at
// once as /config <name> <value> and the modal stays open; the host's
// `settings` refresh then shows the result. Shared by terminal and web.

import { forms, type Key } from './forms.ts'
import { modals, type ModalAction, type ModalState } from './modals.ts'
import { picker } from './picker.ts'
import { settings, type Setting } from './settings.ts'

type Data = { path?: string; values: Record<string, string> }
type Step = { state: ModalState; action?: ModalAction }

const HINT = 'type: search · ←/→: adjust · enter/space: change · esc: close'
const EDIT_HINT = 'enter: save · esc: restore'

function find(name: string | undefined): Setting | undefined {
	return settings.table.find((s) => s.name === name)
}

// A value as the list shows it: booleans on/off.
function shown(s: Setting, text: string): string {
	if (s.type.kind === 'boolean') return text === 'true' ? 'on' : 'off'
	return text === '' ? '(empty)' : text
}

// `st`'s rows for its search and data, keeping `keep` (a name) selected
// if it is still listed.
function refilter(st: ModalState, keep?: string): ModalState {
	let data = st.settings!
	let labels = Object.fromEntries(settings.table.map((s) => [s.name, s.label]))
	let query = st.form?.values[0] ?? ''
	let names = picker.rank(
		settings.table.map((s) => s.name),
		query,
		labels,
	)
	let rows = names.map((n) => find(n)!)
	let selected =
		keep && names.includes(keep) ? names.indexOf(keep) : Math.min(st.selected, Math.max(0, names.length - 1))
	let next: ModalState = {
		...st,
		items: rows.map((s) => s.label),
		values: rows.map((s) => shown(s, data.values[s.name] ?? '')),
		details: rows.map((s) => `Default: ${shown(s, String(s.default))}. ${s.description}`),
		settings: { values: data.values, names, changed: rows.map((s) => data.values[s.name] !== String(s.default)) },
		selected,
	}
	if (query.trim()) next.query = query
	else delete next.query
	return next
}

function open(data: Data): ModalState {
	let st = modals.open({
		title: data.path ? `Settings · ${data.path}` : 'Settings',
		hint: HINT,
		form: { text: 'Settings', fields: [{ type: 'text', name: 'search', label: 'Search' }] },
	})
	return refilter({ ...st, settings: { values: data.values, names: [], changed: [] } })
}

// Newer data from the host: the open modal keeps its search, selection
// and any edit in progress.
function refresh(st: ModalState, data: Data): ModalState {
	let names = st.settings!.names
	let editing = st.edit && names[st.edit.index]
	let next = refilter({ ...st, settings: { ...st.settings!, values: data.values } }, names[st.selected])
	if (!editing) return next
	let index = next.settings!.names.indexOf(editing)
	return index < 0 ? { ...without(next), hint: HINT } : { ...next, edit: { ...st.edit!, index } }
}

function without(st: ModalState): ModalState {
	let { edit: _e, error: _r, ...rest } = st
	return rest
}

function send(sessionId: string, s: Setting, text: string): ModalAction {
	return {
		type: 'send',
		command: { type: 'submit', sessionId, text: `/config ${s.name} ${text === '' ? '""' : text}` },
	}
}

function step(st: ModalState, key: Key, sessionId: string): Step {
	let names = st.settings!.names
	let plain = !key.ctrl && !key.alt && !key.cmd
	if (st.edit) {
		let s = find(names[st.edit.index])!
		if (key.key === 'escape') return { state: { ...without(st), hint: HINT } }
		if (key.key === 'enter' && plain) {
			let text = st.edit.form.values[0]!
			let why = settings.problem(s.type, settings.fromText(s.type, text))
			if (why) return { state: { ...st, error: `${s.name}: ${why}` } }
			return { state: { ...without(st), hint: HINT }, action: send(sessionId, s, text) }
		}
		let { error: _r, ...rest } = st
		return { state: { ...rest, edit: { ...st.edit, form: forms.step(st.edit.form, key).state } } }
	}
	let s = find(names[st.selected])
	if (s && plain && (key.key === 'left' || key.key === 'right')) {
		let now = st.settings!.values[s.name] ?? ''
		let text: string | undefined
		if (s.type.kind === 'boolean') text = String(key.key === 'right')
		if (s.type.kind === 'integer')
			text = String(Math.max(s.type.min, Math.min(s.type.max, Number(now) + (key.key === 'right' ? 1 : -1))))
		if (s.type.kind === 'choice') {
			let options = s.type.options
			let at = options.indexOf(now) + (key.key === 'right' ? 1 : -1)
			text = options[Math.max(0, Math.min(options.length - 1, at))]!
		}
		if (text !== undefined) return { state: st, ...(text !== now && { action: send(sessionId, s, text) }) }
	}
	if (s && plain && (key.key === 'enter' || key.text === ' ')) {
		let now = st.settings!.values[s.name] ?? ''
		if (s.type.kind === 'boolean') return { state: st, action: send(sessionId, s, now === 'true' ? 'false' : 'true') }
		if (s.type.kind === 'choice') {
			let options = s.type.options
			return { state: st, action: send(sessionId, s, options[(options.indexOf(now) + 1) % options.length]!) }
		}
		let field = { type: 'text' as const, name: s.name, label: s.label, initial: now }
		return {
			state: {
				...st,
				edit: { index: st.selected, form: forms.start('setting', { text: s.label, fields: [field] }) },
				hint: EDIT_HINT,
			},
		}
	}
	let r = modals.step(st, key)
	if (r.action?.type === 'cancel') return r
	return { state: r.state.form?.values[0] !== st.form?.values[0] ? refilter(r.state) : r.state }
}

// The search box now says `text` (typed natively on the web).
function search(st: ModalState, text: string): ModalState {
	return refilter({ ...st, form: forms.set(st.form!, 0, text), selected: 0, scroll: 0 })
}

// The edit field now says `text` (typed natively on the web).
function edited(st: ModalState, text: string): ModalState {
	if (!st.edit) return st
	let { error: _r, ...rest } = st
	return { ...rest, edit: { ...st.edit, form: forms.set(st.edit.form, 0, text) } }
}

export const settingsModal = { open, refresh, step, search, edited, shown }
