/// <reference lib="dom" />
// The message box's editing keys. The textarea keeps native typing,
// IME, selection, clipboard, undo and the moves that already match
// Hal's (arrows, Option/Alt-Right, Home/End, Backspace). The keys
// in `table` mean something else in Hal (readline kills and yank, and
// Alt-Backspace, which deletes a whitespace word; the browser lacks,
// stops elsewhere or binds these), so keys.key runs them
// through the shared editor (src/common/prompt.ts) and `write` puts the
// result back, selection included. So do Tab and Shift-Tab on a
// selection across lines (keys.key). Enter, Alt-Enter and Escape are
// keys.key's own; the textarea's undo stays native.
//
// Write-back uses execCommand('insertText'), which keeps the edit on the
// browser's undo stack (Cmd-Z undoes a kill); setting .value would wipe
// it. setRangeText is the fallback where execCommand is unavailable.

import type { Key } from '../common/forms.ts'

// Keys routed through prompt.step: key name and its exact modifiers.
const table: { key: string; ctrl?: true; alt?: true }[] = [
	{ key: 'k', ctrl: true },
	{ key: 'u', ctrl: true },
	{ key: 'y', ctrl: true },
	{ key: 'd', alt: true },
	// Deletes a whitespace word; browsers stop at punctuation.
	{ key: 'backspace', alt: true },
	// Chrome's word-left sticks at a line after a blank line.
	{ key: 'left', alt: true },
]

function routed(k: Key): boolean {
	return editor.table.some((t) => t.key === k.key && !!t.ctrl === !!k.ctrl && !!t.alt === !!k.alt && !k.cmd)
}

export type Splice = { start: number; end: number; text: string }

const low = (s: string, i: number) => /[\uDC00-\uDFFF]/.test(s[i] ?? '')

// The smallest replacement turning `before` into `after`, never
// splitting a surrogate pair.
function splice(before: string, after: string): Splice {
	let p = 0
	let max = Math.min(before.length, after.length)
	while (p < max && before[p] === after[p]) p++
	if (p > 0 && (low(before, p) || low(after, p))) p--
	let s = 0
	while (s < max - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++
	if (s > 0 && (low(before, before.length - s) || low(after, after.length - s))) s--
	return { start: p, end: before.length - s, text: after.slice(p, after.length - s) }
}

// Applies an edit to the textarea as if typed, then selects from
// `anchor` to the caret at `cursor` (none when they are equal).
function write(box: HTMLTextAreaElement, edit: Splice, cursor: number, anchor = cursor): void {
	box.focus()
	// An empty edit changes nothing: execCommand('delete') on a caret
	// would delete the character before it (an upload whose marker was
	// already final lost its closing bracket that way).
	if (edit.text || edit.start !== edit.end) {
		box.setSelectionRange(edit.start, edit.end)
		let done = document.execCommand(edit.text ? 'insertText' : 'delete', false, edit.text)
		if (!done) {
			box.setRangeText(edit.text, edit.start, edit.end)
			box.dispatchEvent(new Event('input', { bubbles: true }))
		}
	}
	box.setSelectionRange(Math.min(anchor, cursor), Math.max(anchor, cursor), anchor > cursor ? 'backward' : 'forward')
}

const nonTextInputTypes = new Set([
	'button',
	'checkbox',
	'color',
	'file',
	'hidden',
	'image',
	'radio',
	'range',
	'reset',
	'submit',
])

function isIOS(): boolean {
	if (typeof navigator === 'undefined') return false
	return (
		/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
	)
}

function isTextField(el: Element | null | undefined): boolean {
	if (!el) return false
	if (el.tagName === 'TEXTAREA') return true
	if (el.tagName === 'INPUT') return !nonTextInputTypes.has(((el as HTMLInputElement).type || 'text').toLowerCase())
	return (el as HTMLElement).isContentEditable === true
}

// WebKit keeps one page-wide NSUndoManager across sends, blurs, dialogs,
// tab switches, and app backgrounding, so any bump on iOS triggers Shake
// to Undo even with no focused field. Detaching a hidden about:blank
// iframe runs FrameLoader::closeURL() -> ClearAllEditCommands().
function forget(): void {
	if (typeof document === 'undefined' || !document.body) return
	let frame = document.createElement('iframe')
	frame.src = 'about:blank'
	frame.hidden = true
	frame.setAttribute?.('aria-hidden', 'true')
	frame.tabIndex = -1
	document.body.append(frame)
	void frame.contentDocument
	frame.remove()
}

// Page-wide iOS undo reset covering every text input (composer, pickers,
// search, forms, login) and late dictation/keyboard-teardown commits.
// Clears only when no text field holds focus; when hiding with an empty
// focused box (e.g. after steering), blurs it first so returning never
// pops "Undo Typing".
function installUndoReset(force = false): () => void {
	if (typeof document === 'undefined' || (!force && !editor.isIOS())) return () => {}
	let timers: ReturnType<typeof setTimeout>[] = []
	let clearTimers = () => {
		for (let t of timers) clearTimeout(t)
		timers = []
	}
	let clearIfIdle = () => {
		if (!editor.isTextField(document.activeElement)) editor.forget()
	}
	let schedule = (followUp = false) => {
		clearTimers()
		timers.push(setTimeout(clearIfIdle, 0))
		if (followUp) timers.push(setTimeout(clearIfIdle, 350))
	}
	let onFocusOut = (e: FocusEvent) => {
		if (e.target instanceof Element && editor.isTextField(e.target)) schedule(true)
	}
	let onDialogClose = (e: Event) => {
		if ((e.target as Element | null)?.tagName === 'DIALOG') schedule(false)
	}
	let onVisibility = () => {
		if (document.hidden) {
			let active = document.activeElement
			if (
				active instanceof HTMLElement &&
				editor.isTextField(active) &&
				'value' in active &&
				(active as HTMLInputElement).value === ''
			) {
				active.blur()
			}
		}
		clearIfIdle()
	}
	let onPageShow = () => clearIfIdle()
	document.addEventListener('focusout', onFocusOut, true)
	document.addEventListener('close', onDialogClose, true)
	document.addEventListener('visibilitychange', onVisibility)
	addEventListener('pageshow', onPageShow)
	return () => {
		clearTimers()
		document.removeEventListener('focusout', onFocusOut, true)
		document.removeEventListener('close', onDialogClose, true)
		document.removeEventListener('visibilitychange', onVisibility)
		removeEventListener('pageshow', onPageShow)
	}
}

export const editor = {
	table,
	routed,
	splice,
	write,
	isIOS,
	isTextField,
	forget,
	installUndoReset,
}
