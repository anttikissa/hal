import { expect, test } from 'bun:test'
import { editor } from './editor.ts'

test('only the keys whose meaning differs from a textarea leave native editing', () => {
	let routed = (key: string, mods = {}) => editor.routed({ key, ...mods })
	for (let k of ['k', 'u', 'y']) {
		expect(routed(k, { ctrl: true })).toBe(true)
		expect(routed(k)).toBe(false)
		expect(routed(k, { cmd: true })).toBe(false)
	}
	expect(routed('d', { alt: true })).toBe(true)
	expect(routed('d', { ctrl: true })).toBe(false)
	expect(routed('backspace', { alt: true })).toBe(true)
	expect(routed('left', { alt: true })).toBe(true)
	// Native already matches: typing, arrows, word-right, deleting, undo.
	for (let [k, mods] of [
		['a', {}],
		['right', { alt: true }],
		['right', { cmd: true }],
		['backspace', {}],
		['home', {}],
		['z', { cmd: true }],
		['a', { ctrl: true }],
	] as const)
		expect(routed(k, mods)).toBe(false)
})

test('splice finds the smallest replacement between two texts, never splitting a surrogate pair', () => {
	let apply = (before: string, after: string) => {
		let s = editor.splice(before, after)
		return before.slice(0, s.start) + s.text + before.slice(s.end)
	}
	let pairs = [
		['hello world', 'hello '],
		['ab\ncd', 'abcd'],
		['abcd', 'abcdcd'],
		['aaa', 'aaaa'],
		['', 'x'],
		['x', ''],
		['same', 'same'],
		['a👍🏽b', 'ab'],
	]
	for (let [before, after] of pairs) expect(apply(before!, after!)).toBe(after!)
	expect(editor.splice('hello world', 'hello ')).toEqual({ start: 6, end: 11, text: '' })
	expect(editor.splice('ab', 'aXb')).toEqual({ start: 1, end: 1, text: 'X' })
	expect(editor.splice('👍🏽', '👍🏿')).toEqual({ start: 2, end: 4, text: '🏿' })
	expect(editor.splice('\u{1F600}', '\u{1F601}')).toEqual({ start: 0, end: 2, text: '\u{1F601}' })
})

test('writing back an unchanged text leaves the box alone', () => {
	// A browser's execCommand('delete') on a caret deletes backwards.
	let box = {
		value: 'see [image/abc123.png]',
		selectionStart: 22,
		selectionEnd: 22,
		focus() {},
		setSelectionRange(a: number, b: number) {
			box.selectionStart = a
			box.selectionEnd = b
		},
	}
	let doc = globalThis as any
	let had = doc.document
	doc.document = {
		execCommand(cmd: string, _: boolean, text: string) {
			let { selectionStart: a, selectionEnd: b, value } = box
			if (cmd === 'delete' && a === b) a = Math.max(0, a - 1)
			box.value = value.slice(0, a) + (cmd === 'insertText' ? text : '') + value.slice(b)
			return true
		},
	}
	try {
		editor.write(box as any, editor.splice(box.value, box.value), 22)
		expect(box.value).toBe('see [image/abc123.png]')
	} finally {
		doc.document = had
	}
})

test('forget attaches and detaches a hidden about:blank iframe to clear the page undo stack', () => {
	let events: string[] = []
	let doc = globalThis as any
	let had = doc.document
	doc.document = {
		createElement(tag: string) {
			let attrs: Record<string, string> = {}
			return {
				tag,
				src: '',
				hidden: false,
				tabIndex: 0,
				setAttribute(k: string, v: string) {
					attrs[k] = v
				},
				get contentDocument() {
					events.push('contentDocument')
					return null
				},
				remove() {
					events.push(`remove:${tag}:${this.src}:${this.hidden}:${attrs['aria-hidden']}:${this.tabIndex}`)
				},
			}
		},
		body: {
			append(el: any) {
				events.push(`append:${el.tag}:${el.src}:${el.hidden}`)
			},
		},
	}
	try {
		editor.forget()
		expect(events).toEqual([
			'append:iframe:about:blank:true',
			'contentDocument',
			'remove:iframe:about:blank:true:true:-1',
		])
	} finally {
		doc.document = had
	}
})

test('installUndoReset clears on focusout, dialog close, visibilitychange, and pageshow when idle', async () => {
	let docListeners = new Map<string, Set<Function>>()
	let winListeners = new Map<string, Set<Function>>()
	let forgets = 0
	let g = globalThis as any
	let hadDoc = g.document
	let hadEl = g.Element
	let hadHtmlEl = g.HTMLElement
	let hadAdd = g.addEventListener
	let hadRemove = g.removeEventListener
	let origForget = editor.forget

	class FakeEl {
		tagName: string
		type?: string
		value?: string
		blurred = false
		constructor(tagName: string, type?: string, value?: string) {
			this.tagName = tagName
			this.type = type
			this.value = value
		}
		blur() {
			this.blurred = true
			if (g.document.activeElement === this) g.document.activeElement = null
		}
	}
	g.Element = FakeEl
	g.HTMLElement = FakeEl
	g.document = {
		activeElement: null as any,
		hidden: false,
		addEventListener(type: string, fn: Function) {
			let set = docListeners.get(type) ?? new Set()
			set.add(fn)
			docListeners.set(type, set)
		},
		removeEventListener(type: string, fn: Function) {
			docListeners.get(type)?.delete(fn)
		},
	}
	g.addEventListener = (type: string, fn: Function) => {
		let set = winListeners.get(type) ?? new Set()
		set.add(fn)
		winListeners.set(type, set)
	}
	g.removeEventListener = (type: string, fn: Function) => {
		winListeners.get(type)?.delete(fn)
	}
	editor.forget = () => {
		forgets++
	}
	let emitDoc = (type: string, event: any = {}) => {
		for (let fn of docListeners.get(type) ?? []) fn(event)
	}
	let emitWin = (type: string, event: any = {}) => {
		for (let fn of winListeners.get(type) ?? []) fn(event)
	}

	let stop = editor.installUndoReset(true)
	try {
		// Leaving a text field clears once no text field is focused.
		let input = new FakeEl('INPUT', 'text', 'hello')
		emitDoc('focusout', { target: input })
		await new Promise((r) => setTimeout(r, 10))
		expect(forgets).toBe(1)

		// While another text field holds focus, focusout does not clear.
		let other = new FakeEl('TEXTAREA', undefined, 'draft')
		g.document.activeElement = other
		emitDoc('focusout', { target: input })
		await new Promise((r) => setTimeout(r, 10))
		expect(forgets).toBe(1)

		// Hiding with a non-empty focused field keeps focus and undo intact.
		g.document.hidden = true
		emitDoc('visibilitychange')
		expect(other.blurred).toBe(false)
		expect(forgets).toBe(1)

		// Hiding with an empty focused field blurs it and clears undo.
		let empty = new FakeEl('TEXTAREA', undefined, '')
		g.document.activeElement = empty
		emitDoc('visibilitychange')
		expect(empty.blurred).toBe(true)
		expect(forgets).toBe(2)

		// Returning to the app while idle clears undo.
		g.document.hidden = false
		emitDoc('visibilitychange')
		expect(forgets).toBe(3)

		// pageshow while idle clears undo.
		emitWin('pageshow')
		expect(forgets).toBe(4)

		// Closing a dialog schedules a clear.
		emitDoc('close', { target: new FakeEl('DIALOG') })
		await new Promise((r) => setTimeout(r, 10))
		expect(forgets).toBe(5)
	} finally {
		stop()
		editor.forget = origForget
		g.document = hadDoc
		g.Element = hadEl
		g.HTMLElement = hadHtmlEl
		g.addEventListener = hadAdd
		g.removeEventListener = hadRemove
	}
})
