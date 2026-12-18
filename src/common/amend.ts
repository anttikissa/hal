// Lets the user fix the last message they sent, the same way in every
// client (tasks/j1/states.md, task dg). Up on the prompt's top row loads
// that message into the editor. The draft is set aside and comes back
// after, as in history browsing.
//
// A message still waiting in the inbox is edited in place there, with
// no pause: the model never saw it. Otherwise, while the model works, Up
// pauses the turn and edits the last prompt. Enter sends the edit, and
// the host decides from history whether it replaces that prompt (only
// reading happened since) or goes on top (something changed). Down with
// the text unchanged, or Escape, continues the paused turn. Messages
// another session sent (`from`) are never recalled.
// Tasks: rqq.

import { drafts } from './drafts.ts'
import { literal } from './literal.ts'
import { states } from './states.ts'
import { toolDetails } from './tool-details.ts'
import type { Item, Transcript } from './transcript.ts'

// An edit in progress: of which session's message, its text then, and
// `inbox`: the id of the waiting message edited, if it is one. From an
// Edit button (task 26q): `aside`, the draft is set aside meanwhile
// (the box shows the edit, the draft stays as it was and comes back
// after, as in history browsing); `paused`, whether beginning paused the turn (cancel continues
// it only then); and for an earlier prompt, `rewind`, its record
// number, `later`, how many messages follow it, and `changed`, whether
// tools with side effects ran since.
export type Editing = {
	sessionId: string
	original: string
	target?: string
	inbox?: string
	aside?: true
	paused?: boolean
	rewind?: number
	later?: number
	changed?: boolean
	queueEdit?: string
}

const mine = (i: Item): i is Item & { type: 'prompt' } =>
	i.type === 'prompt' && i.from === undefined && i.origin !== 'model'

// Keys of human prompt cards since the latest compaction.
function editable(items: Item[]): Set<string> {
	let out = new Set<string>()
	for (let i of items) {
		if (i.type === 'divider' && i.text.startsWith('Context compacted')) out.clear()
		else if (mine(i)) out.add(i.key)
	}
	return out
}

// The Edit button of prompt `key`: the edit to
// start and the pause to send while the session works. The newest
// prompt is the usual edit of the last prompt (enter decides on the
// host); an earlier one rewinds there.
function at(t: Transcript, key: string): { editing: Editing; command?: unknown } | undefined {
	let i = t.items.findIndex((x) => x.key === key)
	let item = t.items[i]
	if (!item || !mine(item) || !amend.editable(t.items).has(key)) return undefined
	let sessionId = t.meta.id
	let command = states.busy(t.state) ? { type: 'pause', sessionId } : undefined
	let editing: Editing = { sessionId, original: literal.escape(item.text), target: key, aside: true, paused: !!command }
	let after = t.items.slice(i + 1)
	editing.changed = after.some((x) => x.type === 'tool' && !(x.readOnly ?? toolDetails.harmless(x.name, x.input)))
	if (t.items.findLast(mine) !== item) {
		editing.rewind = Number(key.split('.')[0])
		editing.later = after.filter((x) => !['turn-end', 'divider', 'tool-result', 'image'].includes(x.type)).length
	}
	return command ? { editing, command } : { editing }
}

// Up on the editor's top row: the edit to start and the pause to send
// (none for a waiting message), or undefined when Up means nothing here.
function begin(t: Transcript | undefined): { editing: Editing; command?: unknown } | undefined {
	if (!t) return undefined
	let sessionId = t.meta.id
	// Queued messages require queueEdit.begin and its host handshake.
	if (t.inbox.some((m) => m.delivery === 'after-turn' && m.from === undefined && m.origin !== 'model')) return undefined
	// A prompt sent and not acknowledged yet is the last one, though the
	// transcript lacks it (a slow link). The host knows it by its id, in
	// the inbox or in history. Sent to a working session it steers (no
	// pause); otherwise it starts a turn, which Up pauses.
	let sent = drafts.pending(sessionId).at(-1)
	if (sent?.delivery === 'queue' || (sent && /^\/[a-z]/i.test(sent.text.trimStart()))) return undefined
	if (sent) {
		let editing: Editing = { sessionId, original: sent.text, inbox: sent.id }
		return states.busy(t.state)
			? { editing }
			: { editing: { ...editing, paused: true }, command: { type: 'pause', sessionId } }
	}
	let waiting = t.inbox.findLast((m) => m.from === undefined && m.origin !== 'model')
	if (waiting) return { editing: { sessionId, original: literal.escape(waiting.text), inbox: waiting.id } }
	if (!states.busy(t.state)) return undefined
	let last = t.items.findLast(mine)
	if (!last) return undefined
	let later = t.items.slice(t.items.indexOf(last) + 1)
	// A slash command since then: Up recalls it, as in a shell.
	if (later.some((i) => i.type === 'command' && i.from === undefined)) return undefined
	let changed = later.some((i) => i.type === 'tool' && !(i.readOnly ?? toolDetails.harmless(i.name, i.input)))
	return {
		editing: { sessionId, original: literal.escape(last.text), target: last.key, changed, paused: true },
		command: { type: 'pause', sessionId },
	}
}

// Enter while editing. Alt-Enter (`queue`) and an emptied editor act as
// they do anywhere: queue a new message, or continue.
function enter(editing: Editing, t: Transcript | undefined, text: string, queue = false): unknown {
	if (editing.queueEdit) return undefined
	if (!queue && text === editing.original) return resume(editing, t)
	if (queue || !text.trim())
		return states.enter(editing.sessionId, t?.state ?? { type: 'idle' }, text, queue ? 'queue' : 'steer').command
	if (editing.changed) return { type: 'submit', sessionId: editing.sessionId, text }
	if (editing.inbox !== undefined)
		return { type: 'submit', sessionId: editing.sessionId, text, amend: true, edits: editing.inbox }
	let target = editing.target!
	if (!target.includes('.') && t?.items.some((i) => i.key.startsWith(`${target}.`))) target += '.0'
	return { type: 'submit', sessionId: editing.sessionId, text: `/edit ${target}\n${text}` }
}

// Leaving the edit (Down unchanged, Escape): continue the paused turn,
// or the one whose pause is still on its way; nothing if it ended or
// was never paused (a waiting message was edited).
function resume(editing: Editing, t: Transcript | undefined): unknown {
	if (
		editing.queueEdit ||
		!t ||
		t.meta.id !== editing.sessionId ||
		(editing.inbox !== undefined && !editing.paused) ||
		editing.paused === false
	)
		return undefined
	return t.state.type === 'paused' || states.busy(t.state)
		? { type: 'continue', sessionId: editing.sessionId }
		: undefined
}

// The bar over the box during an edit from an Edit button (task 26q),
// without the key hint, which pages with a keyboard add. The newest
// prompt is replaced only if nothing with side effects ran since
// (prompts.amend on the host).
function bar(editing: Editing): string {
	return amend.hint(editing).split(']')[0] + ']'
}

function slotKey(editing: Editing): string | undefined {
	return editing.inbox ?? editing.target
}

// What the box holds for `editing`: saved unsent changes, else the original prompt.
function text(editing: Editing): string {
	let key = amend.slotKey(editing)
	return (key && drafts.slot(editing.sessionId, key)) ?? editing.original
}

function syncActive(editing: Editing, value: string): void {
	if (editing.queueEdit) return
	if (value !== editing.original)
		drafts.setAmend(editing.sessionId, {
			target: editing.target,
			inbox: editing.inbox,
			aside: editing.aside,
			paused: editing.paused,
		})
	else drafts.clearAmend(editing.sessionId)
}

function typed(editing: Editing, value: string): void {
	if (editing.queueEdit) return
	let key = amend.slotKey(editing)
	if (!key) return
	drafts.saveSlot(editing.sessionId, key, value, editing.original)
	amend.syncActive(editing, value)
}

function finish(editing: Editing, value: string): void {
	if (editing.queueEdit) return
	drafts.clearAmend(editing.sessionId)
	let key = amend.slotKey(editing)
	if (key && !value.trim()) drafts.deleteSlot(editing.sessionId, key)
}

// Restores an active amend after a page reload or terminal restart in the same window.
function restore(t: Transcript): { editing: Editing; text: string } | undefined {
	let id = t.meta.id
	let saved = drafts.local(id).amend
	if (!saved || (saved.window !== undefined && saved.window !== drafts.windowId())) return undefined
	let key = saved.inbox ?? saved.target
	let value = key ? drafts.slot(id, key) : undefined
	if (value === undefined) {
		drafts.clearAmend(id)
		return undefined
	}
	if (saved.inbox) {
		let waiting = t.inbox.find((m) => m.id === saved.inbox && m.from === undefined && m.origin !== 'model')
		let pending = waiting ? undefined : drafts.pending(id).find((s) => s.id === saved.inbox)
		let original = waiting ? literal.escape(waiting.text) : pending?.text
		if (original !== undefined) {
			let editing: Editing = {
				sessionId: id,
				original,
				inbox: saved.inbox,
				...(saved.aside ? { aside: true } : {}),
				...(saved.paused !== undefined ? { paused: saved.paused } : {}),
			}
			return { editing, text: value }
		}
	}
	if (saved.target) {
		let begun = amend.at(t, saved.target)
		if (begun) {
			let editing: Editing = { ...begun.editing }
			if (!saved.aside) delete editing.aside
			if (saved.paused !== undefined) editing.paused = saved.paused
			else delete editing.paused
			return { editing, text: value }
		}
	}
	drafts.clearAmend(id)
	return undefined
}

export const amend = {
	unsavedNotice: 'Not dismissed: unsaved changes. Press Down to leave and keep them.',
	canceledNotice: 'Edit canceled. Your changes are kept: open this prompt again to get them back.',
	// `browse`: Up and Down move between queued messages (terminal).
	hint: (editing?: Editing, value = editing?.original, browse = false) => {
		if (!editing) return ''
		if (editing.queueEdit) {
			let label = '[editing queued message] '
			if (!value?.trim()) return `${label}enter: drop, esc: back`
			if (value !== editing.original) return `${label}enter: save, esc: back`
			return `${label}${browse ? '↑/↓: browse queue, esc' : '↓/esc'}: back, empty + enter: drop`
		}
		let waiting = editing.inbox !== undefined && !editing.paused
		let changed = value !== editing.original
		let label = waiting ? 'editing waiting message' : 'editing prompt'
		if (editing.rewind !== undefined) label += ` u${editing.target}`
		let edit = editing.rewind !== undefined ? 'edit and discard later prompts' : 'edit'
		let enter = changed ? `enter: ${waiting ? 'save' : editing.changed ? 'send as new' : edit}, ` : ''
		let leave = changed ? '↓' : '↓/esc'
		return `[${label}] ${enter}${leave}: ${waiting ? 'back' : 'continue'}`
	},
	step(editing: Editing, t: Transcript, dir: -1 | 1) {
		if (editing.queueEdit) return undefined
		let keys = editable(t.items)
		let list = t.items.filter((i) => mine(i) && keys.has(i.key))
		let atIndex = list.findIndex((i) => i.key === editing.target)
		let item = list[(atIndex < 0 ? list.length : atIndex) + dir]
		let begun = item && at(t, item.key)
		return begun && { ...begun.editing, aside: editing.aside, paused: editing.paused, inbox: undefined }
	},
	slotKey,
	text,
	syncActive,
	typed,
	finish,
	restore,
	editable,
	at,
	bar,
	begin,
	enter,
	resume,
}
