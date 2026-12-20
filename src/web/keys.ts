/// <reference lib="dom" />
// Keys pressed on the page, decided without the DOM: Chat.tsx describes
// where each landed (a Target) and prevents the browser's default when
// key() says it handled it.
//
// Enter submits (steering a running turn; Alt+Enter queues after it,
// Shift+Enter is a newline; on a touch keyboard Enter is a newline),
// Escape pauses a running turn, Up on the box's first visual row edits
// the last prompt (src/common/amend.ts; Escape also cancels a card's
// Edit, edit-prompt.ts) or else browses history (src/common/recall.ts),
// whatever the box holds; the draft comes back after. Elsewhere arrows
// move natively, including across soft wraps. Tab completes a slash command; command keys run theirs,
// the readline keys in editor.table edit the box. A printable key
// pressed outside any field types into the box.

import { states } from '../common/states.ts'
import { queueEdit } from '../common/queue-edit.ts'
import { sendKeys } from '../common/send-keys.ts'
import { queuedPrompt } from './queue-edit.ts'
import { connection } from '../common/connection.ts'
import { drafts } from '../common/drafts.ts'
import { findDialog } from '../common/find-dialog.ts'
import { forms, type Key } from '../common/forms.ts'
import { prompt } from '../common/prompt.ts'
import { recall } from '../common/recall.ts'
import { settings } from '../common/settings.ts'
import { app } from './app.ts'
import { attach, type Pasted } from './attach.ts'
import { editor, type Splice } from './editor.ts'
import { editPrompt } from './edit-prompt.ts'
import { tabs } from './tabs.ts'
import { router } from './router.ts'
import { view } from './view.ts'
import { commandList } from '../common/commands/list.ts'
import { find } from './find.ts'
import { folds } from './folds.ts'
import { imageViewer } from './image-viewer.ts'
import { rebaseView } from './rebase.ts'
import { restart } from './restart.ts'
import { emergency } from '../common/emergency.ts'

// Where a key was pressed: the message box (its text, the caret, and
// `write`, which edits the box natively and leaves the selection from
// `anchor` to `cursor`; `anchor`: the selection's other end), a text field (its caret) of the open
// question or a dialog, a button or link (`submits`: a form's submit button), or
// anywhere else. `coarse`: the box is typed on a touch keyboard
// (pointer: coarse), which has no Shift: Enter is a newline there and
// the Send button sends.
// `top`/`bottom`: the caret is on the box's first/last visual row (soft
// wraps included); without them, logical lines decide.
export type Target =
	| {
			kind: 'message'
			text: string
			cursor: number
			anchor?: number
			write?: (edit: Splice, cursor: number, anchor: number) => void
			coarse?: boolean
			top?: boolean
			bottom?: boolean
	  }
	| { kind: 'field'; cursor?: number }
	| { kind: 'link' }
	| { kind: 'button'; submits: boolean }
	| { kind: 'other' }

// `code`: the physical key (KeyD), for Option-letters on macOS.
export type KeyInput = {
	key: string
	code?: string
	shiftKey: boolean
	ctrlKey: boolean
	altKey: boolean
	metaKey: boolean
	isComposing?: boolean
	repeat?: boolean
}

// A key that types a character: one code point, no Ctrl, Alt or Cmd.
function typing(e: KeyInput): boolean {
	return [...e.key].length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey
}

const arrows: Record<string, 'up' | 'down' | 'escape'> = { ArrowUp: 'up', ArrowDown: 'down', Escape: 'escape' }

// A key pressed on the page. True if handled here (the caller then
// prevents the browser's default).
function key(e: KeyInput, target: Target): boolean {
	let st = app.state
	let action = emergency.action({ key: e.key, ctrl: e.ctrlKey, alt: e.altKey, cmd: e.metaKey, shift: e.shiftKey })
	let restartAll = e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'r'
	if ((action === 'restart' || restartAll) && target.kind === 'message' && target.text !== st.text)
		app.input(target.text)
	if (restartAll) {
		let sessionId = st.view.transcript?.meta.id ?? st.shown
		if (sessionId) connection.send({ type: 'submit', sessionId, text: '/restart all' })
		return true
	}
	if (emergency.handle(action, { restart: restart.reload })) return true
	// Native modals keep their own keys; Escape cancels them.
	if (rebaseView.state || imageViewer.state.item) return false
	if (e.isComposing) return false
	if (tabs.key(e)) return true
	// The message box may hold text no input event told us about.
	if (target.kind === 'message' && target.text !== st.text) app.input(target.text)
	let k = view.key(e)
	if (k) forms.keyed(k)
	let named =
		k &&
		commandList.byKey({ key: k.key.toLowerCase(), ctrl: !!k.ctrl, cmd: !!k.cmd, alt: !!k.alt, shift: !!k.shift })?.name
	if (named === 'find') {
		find.open()
		return true
	}
	// Ctrl-O asks which blocks to toggle (task r4d), never the browser's open-file.
	if (named === 'toggle') {
		folds.open()
		return true
	}
	// Find has native text editing; model arrows remain tree/effort keys.
	if (st.view.modal) {
		if (st.view.modal.compact) {
			if (
				!k ||
				e.ctrlKey ||
				e.metaKey ||
				e.altKey ||
				(k.key === 'tab' && e.shiftKey) ||
				!['enter', 'escape', 'tab'].includes(k.key)
			)
				return false
			folds.key(k, target.kind === 'field' ? target.cursor : undefined)
			return true
		}
		if (st.view.modal.find) {
			// Up/Down surf results; Tab cycles field, filters and results;
			// Left/Right move among filters or expand/collapse tab cards; Space toggles a filter.
			let f = st.view.modal.find.focus,
				filters = f > 0 && f < findDialog.resultsFocus
			let space = filters && k?.text === ' '
			if (
				!k ||
				e.ctrlKey ||
				e.metaKey ||
				e.altKey ||
				(!space && !['enter', 'escape', 'tab', 'up', 'down', ...(f > 0 ? ['left', 'right'] : [])].includes(k.key))
			)
				return false
			find.key(space ? { key: ' ' } : k)
			return true
		}
		if ((target.kind === 'button' || target.kind === 'link') && (e.key === 'Enter' || e.key === ' ')) return false
		// /config: Space changes the selected setting, except in its edit field.
		let space = !!st.view.modal.settings && !st.view.modal.edit && k?.text === ' '
		if (
			!k ||
			e.ctrlKey ||
			e.metaKey ||
			e.altKey ||
			(!space && !['left', 'right', 'enter', 'escape', 'up', 'down'].includes(k.key))
		)
			return false
		if (st.view.modal.settings && (k.key === 'left' || k.key === 'right')) {
			let modal = st.view.modal
			let kind = settings.table.find((s) => s.name === modal.settings!.names[modal.selected])?.type.kind
			if (modal.edit || (kind !== 'integer' && kind !== 'boolean' && kind !== 'choice')) return false
		}
		app.modalKey(k)
		return true
	}
	let command = k && view.commandKey(st.view, k, tabs.mac())
	if (command) {
		connection.send(command)
		return true
	}
	if (st.view.form) {
		if (st.view.form.form.noEscape && action === 'quit') {
			app.sendForm({ type: 'cancel' })
			return true
		}
		// A question that opened while typing waits for it to stop (forms.settleIn).
		if (k && !e.metaKey && !e.ctrlKey && forms.settleIn(st.view.form)) {
			app.setView(view.formKey(st.view, k).state)
			return true
		}
		// Native Tab reaches every control and URL; Enter on a URL never answers.
		if (e.key === 'Tab' || (target.kind === 'link' && e.key === 'Enter')) return false
		// Text fields edit natively, a submit button submits, Cmd and Ctrl
		// keys stay the browser's (Cmd-R, Cmd-L); the shared form keys
		// decide the rest.
		let native = target.kind === 'field' && !['enter', 'escape', 'tab', 'up', 'down'].includes(k?.key ?? '')
		if (!k || native || e.metaKey || e.ctrlKey || (target.kind === 'button' && target.submits && e.key === 'Enter'))
			return false
		let { state, command } = view.formKey(st.view, k)
		app.setView(state)
		if (command) app.sendNow(command)
		return true
	}
	let plain = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey
	if (plain && e.key === 'Escape' && st.menu) return app.menuKey('escape')
	if (plain && target.kind === 'message' && st.menu && !(e.key === 'Enter' && target.coarse)) {
		let menuKey = { ArrowUp: 'up', ArrowDown: 'down', Escape: 'escape', Enter: 'enter' } as const
		let choice = menuKey[e.key as keyof typeof menuKey]
		if (choice && app.menuKey(choice)) return true
	}
	if (plain && e.key === 'Escape' && st.view.notice) {
		app.setNotice(undefined)
		return true
	}
	// An edit from a card's Edit button (task 26q): Escape cancels it anywhere.
	if (plain && e.key === 'Escape' && app.sessionId() && queueEdit.current(app.sessionId()!)?.active)
		return queuedPrompt.cancel()
	if (plain && e.key === 'Escape' && st.view.editing && !st.view.editing.queueEdit) {
		let edit = view.editKey(st.view, 'escape', st.text)
		if (!edit) return false
		st.view = edit.view
		if (edit.command) connection.send(edit.command)
		if (edit.view.editing) {
			app.changed()
			return true
		}
		let next = editPrompt.draft(app.sessionId())
		if (target.kind === 'message') {
			if (next !== st.text) {
				let splice = editor.splice(st.text, next)
				app.replaceText(next, () => target.write?.(splice, next.length, next.length))
			} else app.changed()
		} else app.rewrite(() => ({ text: next, cursor: next.length }), true, false)
		return true
	}
	let edge =
		target.kind === 'message' &&
		(e.key === 'ArrowUp'
			? (target.top ?? !st.text.slice(0, target.cursor).includes('\n'))
			: e.key === 'ArrowDown'
				? (target.bottom ?? !st.text.slice(target.cursor).includes('\n'))
				: true)
	let heldUp = !!e.repeat && e.key === 'ArrowUp'
	if (plain && edge && !heldUp && target.kind === 'message' && e.key === 'ArrowUp' && !st.view.editing) {
		let waiting = queueEdit.candidate(st.view.transcript)
		if (waiting) return queuedPrompt.begin(waiting.id)
	}
	if (plain && e.key === 'ArrowDown' && st.view.editing?.queueEdit && st.text === st.view.editing.original)
		return queuedPrompt.cancel()
	let edit =
		plain && edge && !heldUp && target.kind === 'message' && arrows[e.key]
			? view.editKey(st.view, arrows[e.key]!, st.text)
			: undefined
	if (edit) {
		let leaving = !edit.view.editing
		st.view = edit.view
		if (edit.command) connection.send(edit.command)
		let next = leaving ? editPrompt.draft(app.sessionId()) : edit.text
		if (next !== st.text) {
			let cursor = leaving ? recall.topEnd(next, Infinity) : (edit.cursor ?? next.length)
			let splice = editor.splice(st.text, next)
			app.replaceText(next, () => {
				if (target.kind === 'message') target.write?.(splice, cursor, cursor)
			})
		} else app.changed()
		return true
	}
	if (e.key === 'Escape') {
		let command = view.pause(st.view)
		if (command) connection.send(command)
		return false
	}
	if (target.kind !== 'message') {
		// Typing outside any field goes into the box at its caret, as in
		// Slack, and Enter sends it as there; Space and Enter still press
		// a focused button or link.
		if (e.key === 'Enter' && target.kind === 'other') return send(e)
		if (target.kind === 'field' || !typing(e) || (target.kind === 'button' && e.key === ' ')) return false
		keys.insert(e.key)
		return true
	}
	if (
		!target.text &&
		e.metaKey &&
		!e.shiftKey &&
		!e.ctrlKey &&
		!e.altKey &&
		(e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
		tabs.mac()
	) {
		router.traverse(e.key === 'ArrowLeft' ? -1 : 1)
		return true
	}
	let sel =
		target.anchor === undefined
			? ''
			: st.text.slice(Math.min(target.anchor, target.cursor), Math.max(target.anchor, target.cursor))
	if (
		plain &&
		!sel &&
		edge &&
		!heldUp &&
		(e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
		keys.recall(e.key === 'ArrowUp' ? -1 : 1, target)
	)
		return true
	// Undo on an empty box takes back a message sent early (task csn).
	let id = app.sessionId()
	if (
		!st.text &&
		id &&
		(e.metaKey || e.ctrlKey) &&
		!e.shiftKey &&
		!e.altKey &&
		e.key === 'z' &&
		st.view.transcript &&
		states.promoted(st.view.transcript.inbox)
	) {
		drafts.submit(id, '/queue undo')
		return true
	}
	if (k && editor.routed(k)) return keys.edit(k, target)
	if (
		e.key === 'Tab' &&
		!e.shiftKey &&
		target.cursor === st.text.length &&
		st.menu &&
		(st.menu.explicit || st.known?.input === st.text)
	) {
		if (st.menu.explicit) app.choose(st.menu.selected)
		else {
			// Reuse the reply path so ready and pending Tab behave identically.
			st.completedByTab = st.text
			app.onEvent({
				type: 'completions',
				sessionId: app.sessionId()!,
				text: st.text,
				items: st.known!.items,
				descriptions: st.known!.descriptions,
			})
		}
		return true
	}
	let complete = e.key === 'Tab' && !e.shiftKey && target.cursor === st.text.length && view.complete(st.view, st.text)
	if (complete) {
		st.suppressed = undefined
		st.completedByTab = st.text
		connection.send(complete)
		return true
	}
	// Tab and Shift-Tab indent a selection across lines, or at a caret in
	// a later line's leading whitespace; elsewhere they move focus, so
	// moving the caret after text or to line 1 escapes the box (WCAG 2.1.2).
	let start = st.text.lastIndexOf('\n', target.cursor - 1) + 1
	let lead = !sel && start > 0 && /^[ \t]*$/.test(st.text.slice(start, target.cursor))
	let indents = lead && (!e.shiftKey || /^[ \t]/.test(st.text.slice(start)))
	if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey && (sel.includes('\n') || indents))
		return keys.edit({ key: 'tab', shift: e.shiftKey }, target)
	if (target.coarse && plain) return false
	return send(e)
}

// Enter on the box: each chord sends as sendKeys binds it (tasks csn,
// 8kx); Shift-Enter is a newline.
function send(e: KeyInput): boolean {
	if (e.key !== 'Enter' || e.shiftKey) return false
	let delivery = sendKeys.delivery({ ctrl: e.ctrlKey, alt: e.altKey, cmd: e.metaKey })
	if (!delivery) return false
	app.send(delivery)
	return true
}

// A key from editor.table on the message box: the shared editor's step
// on its text and caret, written back as a native edit.
function edit(k: Key, target: Extract<Target, { kind: 'message' }>): boolean {
	let st = app.state
	let at = { text: st.text, cursor: target.cursor, kill: st.kill }
	let { state } = prompt.step(target.anchor === undefined ? at : { ...at, anchor: target.anchor }, k)
	st.kill = state.kill
	// A move writes an empty edit: only the caret and selection change.
	target.write?.(editor.splice(st.text, state.text), state.cursor, state.anchor ?? state.cursor)
	app.input(state.text)
	return true
}

// Input history for Up (-1) or Down (1) on the box, through the shared
// code; the caller checks the caret is on the first/last visual row.
// True if handled; else the key stays native.
function recallKey(dir: -1 | 1, target: Extract<Target, { kind: 'message' }>): boolean {
	let st = app.state
	let t = st.view.transcript
	if (!t || st.view.editing) return false
	let id = t.meta.id
	let shown = recall.step(id, recall.items(t), st.text, target.cursor, dir, Infinity, drafts.text(id))
	if (!shown) return false
	let splice = editor.splice(st.text, shown.text)
	app.replaceText(shown.text, () => target.write?.(splice, shown.cursor, shown.cursor))
	return true
}

// A paste on the page outside any field goes into the box at its caret
// (an image or long text as an attachment, attach.ts). True if taken
// here, so the caller stops the browser's own paste.
function paste(data: Pasted, target: Target): boolean {
	if (target.kind === 'message' || target.kind === 'field' || app.state.view.modal || app.state.view.form) return false
	if (!attach.paste(data, keys.insert)) keys.insert(data.getData('text/plain'))
	return true
}

// Files dropped anywhere on the page go into the box at its caret
// (attach.files), unless a question or the picker owns the keys.
function drop(list: ArrayLike<File>): void {
	if (app.state.view.modal || app.state.view.form) return
	attach.files(list, keys.insert)
}

export const keys = {
	key,
	paste,
	drop,
	edit,
	recall: recallKey,
	// Types text into the message box at its caret, focusing it
	// (Composer.tsx points it at the textarea).
	insert: (_text: string): void => {},
}
