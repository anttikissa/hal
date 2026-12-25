/// <reference lib="dom" />
// Scroll state machine: follow the live end until the reader's hand leaves it,
// hold the visible row while reading, and fade far jumps.
import type { DiagnosticDetail } from '../common/web-diagnostics.ts'
import { diagnostics } from './diagnostics.ts'

type Box = Pick<HTMLElement, 'scrollTop' | 'clientHeight' | 'scrollHeight'>
type Place = { key: string | undefined; offset: number; fallback: number }
type Following = { following: number }
type Mode = Following | { reading: true }
// Only a hand can leave the end: a lower offset with none is the browser's own.
// held: finger, scrollbar or selection dragged past edge; coasting: wheel, key or fling.
type Hand = 'none' | 'held' | 'coasting'
// Far jump: idle -> dimming -> dimmed -> landing (overflow hidden for a frame
// so iOS momentum stops) -> idle.
type Jump = { phase: 'idle' | 'dimming' | 'dimmed' | 'landing'; anim?: Animation; frame?: number; land?: () => void }

let mode: Mode = { following: 0 }
let hand: Hand = 'none'
let jump: Jump = { phase: 'idle' }
let lastTop = 0,
	lastEnd = 0
let pulled: number | undefined // end last pulled back to; prevents fighting a short stop
let anchor: { row: HTMLElement; y: number } | undefined // visible row while reading
let coastTimer: ReturnType<typeof setTimeout> | undefined

const gap = (el: Box) => Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop)
const following = () => 'following' in mode
const moving = () => hand !== 'none'
const rowsStyle = (el: HTMLElement) => (el.firstElementChild as HTMLElement).style
const headroom = (el: HTMLElement) => parseFloat(rowsStyle(el).marginTop) || 0
const offset = (el: HTMLElement, row: Element) => row.getBoundingClientRect().top - el.getBoundingClientRect().top

// First row whose bottom is in view: the row the reader sees.
function seen(el: HTMLElement) {
	let top = el.getBoundingClientRect().top
	return [...el.querySelectorAll<HTMLElement>('.rows > [data-scroll-key]')].find(
		(r) => r.getBoundingClientRect().bottom > top,
	)
}
function measure(el: HTMLElement) {
	lastTop = el.scrollTop
	lastEnd = el.scrollHeight - el.clientHeight
	let row = 'reading' in mode ? seen(el) : undefined
	anchor = row && { row, y: offset(el, row) }
}
function setMode(next: Mode, cause: DiagnosticDetail) {
	let was = following()
	mode = next
	if (was !== following() && diagnostics.enabled()) {
		diagnostics.record('scroll', cause)
		diagnostics.report()
	}
}
function navigated(el: HTMLElement | null = scroll.state.el, cause: DiagnosticDetail = 'link') {
	if (!el) return
	let distance = gap(el)
	setMode(distance <= 50 && scroll.state.atEnd?.() ? { following: distance } : { reading: true }, cause)
	measure(el)
}
function follow(smooth = false) {
	let el = scroll.state.el
	if (!el || !('following' in mode)) return
	scroll.state.showEnd?.()
	let top = Math.max(0, el.scrollHeight - el.clientHeight - mode.following)
	if (el.scrollTop !== top) el.scrollTo({ top, behavior: smooth ? 'smooth' : 'instant' })
	measure(el)
}
function bottom(smooth = false, cause: DiagnosticDetail = 'bottom') {
	pulled = undefined
	setMode({ following: 0 }, cause)
	follow(smooth)
}
function compensate(el: HTMLElement, shift: number) {
	if (!shift) return
	if (moving()) rowsStyle(el).marginTop = `${headroom(el) - shift}px`
	else el.scrollTop += shift
}

// Hand state machine: none <-> held -> coasting -> none.
const handOn = {
	hold() {
		clearTimeout(coastTimer)
		hand = 'held'
	},
	coast() {
		hand = 'coasting'
		clearTimeout(coastTimer)
		coastTimer = setTimeout(handOn.settle, 200)
	},
	lift() {
		if (hand === 'held') handOn.coast()
	},
	push(el: HTMLElement, down: boolean) {
		if (hand !== 'held' && !(down && gap(el) <= 1)) handOn.coast()
	},
	settle() {
		if (hand !== 'coasting') return
		clearTimeout(coastTimer)
		hand = 'none'
		scroll.state.pageReady?.()
	},
}

// Browser-event transitions on (mode, hand, pulled).
const on = {
	scroll(el: HTMLElement, cause: DiagnosticDetail = 'movement') {
		let end = el.scrollHeight - el.clientHeight,
			top = el.scrollTop
		if ('following' in mode) {
			if (!moving() && top < lastTop && pulled !== end) {
				pulled = end
				return follow()
			}
			if (gap(el) <= mode.following + 1) pulled = undefined
			if ((!moving() && top < lastTop) || (!mode.following && top > lastTop)) return measure(el)
		}
		if (end === lastEnd && top !== lastTop && top >= 0 && top <= end + 1) navigated(el, cause)
		else measure(el)
	},
	mutation(el: HTMLElement) {
		if (moving() && following() && el.scrollTop < lastTop && el.scrollHeight - el.clientHeight >= lastEnd)
			navigated(el, 'mutation')
		follow()
	},
	resize(el: HTMLElement) {
		let end = el.scrollHeight - el.clientHeight
		// iOS keeps scrollTop past the end when the view grows (keyboard closes).
		if (!moving() && el.scrollTop > end + 1) el.scrollTop = end
		if ('following' in mode) return follow()
		let shift = anchor?.row.isConnected ? offset(el, anchor.row) - anchor.y + (el.scrollTop - lastTop) : 0
		compensate(el, shift)
		measure(el)
	},
}

// Far-jump state machine: idle -> dimming -> dimmed -> landing -> idle.
function stopJump(reverse: boolean) {
	let { phase, anim, frame } = jump
	jump = { phase: 'idle' }
	if (frame) cancelAnimationFrame(frame)
	if (phase === 'landing' && scroll.state.el) scroll.state.el.style.overflow = ''
	if (!anim) return
	if (!reverse) return anim.cancel()
	anim.onfinish = () => anim.cancel()
	anim.reverse()
}
function dim(ms = 150) {
	stopJump(false)
	let anim = scroll.state.el?.animate?.({ opacity: [1, 0] }, { duration: ms, easing: 'ease-in-out', fill: 'forwards' })
	if (!anim) return
	jump = { phase: anim.playState === 'running' ? 'dimming' : 'dimmed', anim }
	anim.onfinish = () => {
		if (jump.phase !== 'dimming' || jump.anim !== anim) return
		let pending = jump.land
		jump = { phase: 'dimmed', anim }
		pending?.()
	}
}
function land(fn: () => void) {
	if (jump.phase === 'dimming') return void (jump.land = () => land(fn))
	let el = scroll.state.el,
		{ anim, frame } = jump
	if (frame) cancelAnimationFrame(frame)
	if (!el) {
		stopJump(false)
		return fn()
	}
	let cur: Jump = (jump = { phase: 'landing', anim })
	el.style.overflow = 'hidden'
	try {
		fn()
	} finally {
		if (jump === cur) cur.frame = requestAnimationFrame(() => jump === cur && stopJump(true))
	}
}

function quiet(change: () => void): void {
	scroll.state.quiet = true
	try {
		change()
	} finally {
		scroll.state.quiet = false
	}
}
function reserve(el: HTMLElement, remaining: number) {
	if (moving()) return
	let content = el.scrollHeight - headroom(el)
	let pixels = content <= el.clientHeight ? 0 : Math.min(remaining * 30, el.clientHeight * 24)
	let shift = pixels - headroom(el)
	if (!shift) return
	let top = el.scrollTop
	rowsStyle(el).marginTop = `${pixels}px`
	el.scrollTop = top + shift
	measure(el)
}
function pin(row: Element | null | undefined, change: () => void) {
	let el = scroll.state.el
	if (!el || !row) return quiet(change)
	let y = row.getBoundingClientRect().top
	quiet(change)
	if (row.isConnected) compensate(el, row.getBoundingClientRect().top - y)
	measure(el)
}

// `slide`: the transcript's window may move; called as the view moves,
// settles or earlier history arrives near the top.
function init(el: HTMLElement, slide: () => void) {
	scroll.state.el = el
	scroll.state.pageReady = slide
	let rows = el.querySelector(':scope > .rows')!
	let commits = new MutationObserver(() => on.mutation(el))
	commits.observe(rows, { childList: true, subtree: true, characterData: true })
	let observer = new ResizeObserver(() => on.resize(el))
	observer.observe(rows)
	observer.observe(el)
	let doc = el.ownerDocument,
		off: (() => void)[] = []
	let listen = <E extends Event>(t: EventTarget, k: string, f: (e: E) => void, passive?: boolean) => {
		t.addEventListener(k, f as EventListener, passive ? { passive: true } : undefined)
		off.push(() => t.removeEventListener(k, f as EventListener))
	}
	listen<KeyboardEvent>(doc, 'keydown', (e) => {
		if (e.defaultPrevented || !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', ' '].includes(e.key)) return
		let target = e.target as HTMLElement
		if (target === doc.body || (el.contains(target) && !target.closest('input, textarea, select, [contenteditable]')))
			handOn.push(el, e.key.endsWith('Down') || (e.key === ' ' && !e.shiftKey))
	})
	// Browsers send no mouse moves while the native scrollbar is dragged.
	listen<MouseEvent>(el, 'mousedown', (e) => {
		if (e.target === el && e.clientX >= el.getBoundingClientRect().right - 20) handOn.hold()
	})
	// A transcript selection dragged past the edge scrolls; no buttons ends a missed release.
	listen<MouseEvent>(doc, 'mousemove', (e) => {
		if (!e.buttons) return handOn.lift()
		let { top, bottom } = el.getBoundingClientRect()
		if ((e.clientY < top || e.clientY > bottom) && el.contains(doc.getSelection()?.anchorNode ?? null)) handOn.hold()
	})
	let scrolled = () => {
		on.scroll(el)
		if (hand === 'coasting') handOn.coast()
		slide()
	}
	listen(doc, 'mouseup', handOn.lift)
	for (let k of ['touchend', 'touchcancel']) listen(el, k, handOn.lift, true)
	listen(el, 'scrollend', handOn.settle)
	listen<WheelEvent>(el, 'wheel', (e) => e.deltaY && handOn.push(el, e.deltaY > 0), true)
	listen(el, 'touchmove', handOn.hold, true)
	listen(el, 'scroll', scrolled, true)
	bottom(false, 'start')
	return () => {
		clearTimeout(coastTimer)
		stopJump(false)
		for (let f of off) f()
		commits.disconnect()
		observer.disconnect()
		hand = 'none'
		pulled = anchor = undefined
		scroll.state.pageReady = undefined
		scroll.state.el = null
	}
}

function save(id: string) {
	let el = scroll.state.el
	if (!el) return
	on.scroll(el, 'save')
	if ('following' in mode) {
		if (mode.following) scroll.state.places.set(id, mode)
		else scroll.state.places.delete(id)
		return
	}
	let row = seen(el)
	scroll.state.places.set(id, {
		key: row?.dataset.scrollKey,
		offset: row ? offset(el, row) : 0,
		fallback: el.scrollTop,
	})
}
function restore(id: string) {
	let el = scroll.state.el,
		place = scroll.state.places.get(id)
	if (!el) return
	pulled = undefined
	rowsStyle(el).marginTop = ''
	if (!place || 'following' in place) {
		setMode(place ?? { following: 0 }, 'restore')
		return follow()
	}
	setMode({ reading: true }, 'restore')
	let row = place.key && el.querySelector<HTMLElement>(`[data-scroll-key="${CSS.escape(place.key)}"]`)
	if (row) el.scrollTop += offset(el, row) - place.offset
	else el.scrollTop = place.fallback
	measure(el)
}

export const scroll = {
	awayPx: 200,
	nearTop: 800,
	state: {
		atEnd: undefined as (() => boolean) | undefined,
		showEnd: undefined as (() => void) | undefined,
		end: undefined as (() => void) | undefined,
		pageReady: undefined as (() => void) | undefined,
		el: null as HTMLElement | null,
		quiet: false,
		places: new Map<string, Place | Following>(),
	},
	gap,
	following,
	moving,
	headroom,
	reserve,
	bottom,
	follow,
	near: (d: number) => !!scroll.state.el && !moving() && Math.abs(d) < 2 * scroll.state.el.clientHeight,
	dim,
	undim: () => stopJump(true),
	land,
	reading: () => setMode({ reading: true }, 'first'),
	navigated,
	atTop: () => !!scroll.state.el && scroll.state.el.scrollTop - headroom(scroll.state.el) < scroll.nearTop,
	quiet,
	keep: (change: () => void) => pin(scroll.state.el && seen(scroll.state.el), change),
	prepend: (change: () => void) =>
		pin(following() ? null : scroll.state.el?.querySelector('.rows > [data-scroll-key]'), change),
	init,
	savedReading(id: string) {
		let place = scroll.state.places.get(id)
		return !!place && !('following' in place)
	},
	save,
	restore,
}
