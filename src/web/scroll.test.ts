// Following the live end without a browser. A fake transcript does what
// browsers do: it lowers scrollTop when the scrollable range shrinks, runs
// mutation callbacks before the next frame, and sends scroll and resize
// events in that frame.
import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { scroll } from './scroll.ts'

let saved = { MutationObserver: globalThis.MutationObserver, ResizeObserver: globalThis.ResizeObserver }
let mutated = () => {},
	resized = () => {},
	stop = () => {}

class Transcript extends EventTarget {
	ownerDocument = new EventTarget()
	style = {}
	heights: number[] = Array(30).fill(80)
	view = 400
	top = 0
	seenTop = 0
	seenSize = ''
	firstElementChild = { style: { marginTop: '' } }
	get scrollHeight() {
		return this.heights.reduce((a, b) => a + b, 0) + (parseFloat(this.firstElementChild.style.marginTop) || 0)
	}
	get clientHeight() {
		return this.view
	}
	get scrollTop() {
		return (this.top = Math.max(0, Math.min(this.top, this.scrollHeight - this.view)))
	}
	set scrollTop(top: number) {
		this.top = top
	}
	scrollTo({ top }: { top: number }) {
		this.top = top
	}
	getBoundingClientRect() {
		return { top: 0, bottom: this.view, right: 300 }
	}
	querySelector() {
		return this.firstElementChild
	}
	querySelectorAll() {
		let y = -this.scrollTop
		return this.heights.map((h, i) => {
			let top = y
			y += h
			return {
				isConnected: true,
				dataset: { scrollKey: String(i) },
				getBoundingClientRect: () => ({ top, bottom: top + h }),
			}
		})
	}
	// The browser lays out the page, so a shrink takes effect.
	layout() {
		void this.scrollTop
	}
	append(height: number) {
		this.heights.push(height)
		mutated()
	}
	frame() {
		if (this.scrollTop !== this.seenTop) this.dispatchEvent(new Event('scroll'))
		let size = `${this.scrollHeight} ${this.view}`
		if (size !== this.seenSize) resized()
		this.seenSize = size
		this.seenTop = this.scrollTop
	}
}

let el: Transcript
beforeEach(() => {
	jest.useFakeTimers()
	globalThis.MutationObserver = class {
		constructor(run: () => void) {
			mutated = run
		}
		observe() {}
		disconnect() {}
	} as any
	globalThis.ResizeObserver = class {
		constructor(run: () => void) {
			resized = run
		}
		observe() {}
		disconnect() {}
	} as any
	el = new Transcript()
	scroll.state.atEnd = () => true
	stop = scroll.init(el as any, () => {})
	el.frame()
	expect(scroll.gap(el)).toBe(0)
})
afterEach(() => {
	stop()
	jest.useRealTimers()
	scroll.state.atEnd = undefined
	Object.assign(globalThis, saved)
})

function followsOutput() {
	el.frame()
	expect(scroll.gap(el)).toBe(0)
	el.append(300)
	el.frame()
	expect(scroll.gap(el)).toBe(0)
}

test('the message box shrinks, then a message appears: still at the bottom', () => {
	el.view += 40
	el.layout()
	el.append(97)
	followsOutput()
})

test('the message box shrinks, then a short row appears: no leftover gap', () => {
	el.view += 40
	el.layout()
	el.append(40)
	followsOutput()
})

test('the keyboard closes, then a message appears: still at the bottom', () => {
	el.view += 396
	el.layout()
	el.append(97)
	followsOutput()
})

test('the keyboard closes, then much output appears: still at the bottom', () => {
	el.view += 396
	el.layout()
	el.append(700)
	followsOutput()
})

test('a live card shrinks, then more cards appear: still at the bottom', () => {
	el.heights[29] = 30
	el.layout()
	el.append(400)
	followsOutput()
})

test('a card shrinks and grows back within a frame: still at the bottom', () => {
	el.heights[29] = 20
	el.layout()
	el.heights[29] = 80
	followsOutput()
})

test('the reader scrolls up while output arrives: the view stays there', () => {
	el.dispatchEvent(new Event('touchmove'))
	el.scrollTop -= 200
	let top = el.scrollTop
	el.append(100)
	el.frame()
	el.append(300)
	el.frame()
	expect(el.scrollTop).toBe(top)
})

function input(type: string, fields: object = {}, target: EventTarget = el) {
	target.dispatchEvent(Object.assign(new Event(type), fields))
}
function shrinkAndStream() {
	el.heights[29] = 20
	el.layout()
	el.append(300)
	followsOutput()
}

test('a click in the transcript, then a card shrinks: still at the bottom', () => {
	input('mousedown', { buttons: 1, clientX: 100, clientY: 200 })
	input('mouseup', { buttons: 0 }, el.ownerDocument)
	shrinkAndStream()
})

for (let [name, type, fields] of [
	['wheel down', 'wheel', { deltaY: 120 }],
	['sideways wheel', 'wheel', { deltaY: 0, deltaX: 120 }],
] as const)
	test(`a ${name} at the bottom, then a card shrinks: still at the bottom`, () => {
		input(type, fields)
		shrinkAndStream()
	})

test('the scrollbar held still, then dragged up: the view stays there', () => {
	input('mousedown', { buttons: 1, clientX: 295, clientY: 390 })
	jest.advanceTimersByTime(1000)
	el.scrollTop -= 500
	let top = el.scrollTop
	el.frame()
	input('mouseup', { buttons: 0 }, el.ownerDocument)
	jest.advanceTimersByTime(1000)
	el.append(300)
	el.frame()
	expect(el.scrollTop).toBe(top)
	expect(scroll.following()).toBe(false)
})

test('a browser that stops short of the end is pulled back only once', () => {
	let pulls = 0
	el.scrollTo = ({ top }) => {
		pulls++
		el.top = top
	}
	for (let i = 0; i < 10; i++) {
		el.top = el.scrollHeight - el.view - 5
		el.dispatchEvent(new Event('scroll'))
	}
	expect(pulls).toBe(1)
	el.append(300)
	expect(scroll.gap(el)).toBe(0)
})

test('far-jump fade transitions handle cancel mid-dim, cancel during land, and stale frames', () => {
	let frames = new Map<number, () => void>(),
		nextFrame = 1,
		savedRaf = { r: globalThis.requestAnimationFrame, c: globalThis.cancelAnimationFrame }
	globalThis.requestAnimationFrame = ((fn: () => void) => {
		let id = nextFrame++
		frames.set(id, fn)
		return id
	}) as any
	globalThis.cancelAnimationFrame = ((id: number) => frames.delete(id)) as any
	let anims: { playState: string; onfinish?: () => void; reversed: number; canceled: number }[] = []
	;(el as any).animate = () => {
		let a = {
			playState: 'running',
			onfinish: undefined as (() => void) | undefined,
			reversed: 0,
			canceled: 0,
			reverse() {
				a.reversed++
			},
			cancel() {
				a.canceled++
			},
		}
		anims.push(a)
		return a
	}
	try {
		// Cancel mid-dim drops pending land and reverses the fade.
		let ran = 0
		scroll.dim(150)
		scroll.land(() => ran++)
		scroll.undim()
		anims[0]!.playState = 'finished'
		anims[0]!.onfinish?.()
		expect(ran).toBe(0)
		expect(anims[0]!.reversed).toBe(1)
		expect(anims[0]!.canceled).toBe(1)

		// Cancel inside land restores overflow and does not double-reverse.
		scroll.dim(150)
		anims[1]!.playState = 'finished'
		anims[1]!.onfinish?.()
		scroll.land(() => scroll.undim())
		expect((el.style as { overflow?: string }).overflow).toBe('')
		expect(anims[1]!.reversed).toBe(1)
		expect(frames.size).toBe(0)

		// A new dim before the previous landing frame cancels the stale frame.
		scroll.dim(150)
		anims[2]!.playState = 'finished'
		anims[2]!.onfinish?.()
		scroll.land(() => ran++)
		expect((el.style as { overflow?: string }).overflow).toBe('hidden')
		scroll.dim(150)
		expect((el.style as { overflow?: string }).overflow).toBe('')
		expect(frames.size).toBe(0)
		expect(anims[2]!.canceled).toBe(1)
		expect(anims[3]!.reversed).toBe(0)
	} finally {
		globalThis.requestAnimationFrame = savedRaf.r
		globalThis.cancelAnimationFrame = savedRaf.c
	}
})

test('reserve budgets up to 24 screens for tall history, skips short views, and holds off mid-fling', () => {
	// Short content that fits in the viewport reserves no headroom.
	el.heights = Array(4).fill(50)
	el.scrollTop = 0
	scroll.reserve(el as any, Infinity)
	expect(scroll.headroom(el as any)).toBe(0)

	// Tall content with unloaded server history reserves 24 screens without moving the view.
	el.heights = Array(30).fill(80)
	scroll.bottom()
	let gapBefore = scroll.gap(el)
	scroll.reserve(el as any, Infinity)
	expect(scroll.headroom(el as any)).toBe(el.view * 24)
	expect(scroll.gap(el)).toBe(gapBefore)

	// Finite remaining rows bound headroom proportionally and never run mid-fling.
	scroll.reserve(el as any, 10)
	expect(scroll.headroom(el as any)).toBe(300)
	input('touchmove')
	scroll.reserve(el as any, Infinity)
	expect(scroll.headroom(el as any)).toBe(300)
})
