/// <reference lib="dom" />
// Follow the live end until the reader leaves it. In normal document flow,
// output below a reader cannot displace the text above it.
import type { DiagnosticDetail } from '../common/web-diagnostics.ts'
import { diagnostics } from './diagnostics.ts'

type Box = Pick<HTMLElement, 'scrollTop' | 'clientHeight' | 'scrollHeight'>
type Place = { key: string | undefined; offset: number; fallback: number }
type Following = { following: number }
type Position = Following | { reading: true }
let position: Position = { following: 0 }
let lastTop = 0,
	lastEnd = 0
// The row the reader sees and its place, as of the last measure: rows
// above it that resize later (an image loads) must not move it.
let anchor: { row: HTMLElement; y: number } | undefined
function measure(el: HTMLElement) {
	lastTop = el.scrollTop
	lastEnd = el.scrollHeight - el.clientHeight
	let row = 'reading' in position ? seen(el) : undefined
	anchor = row && { row, y: row.getBoundingClientRect().top - el.getBoundingClientRect().top }
}
function following() {
	return 'following' in position
}
function setPosition(next: Position, cause: DiagnosticDetail) {
	let was = following()
	position = next
	if (was !== following() && diagnostics.enabled()) {
		diagnostics.record('scroll', cause)
		diagnostics.report()
	}
}
function navigated(el = scroll.state.el, cause: DiagnosticDetail = 'link') {
	if (!el) return
	let distance = gap(el)
	setPosition(distance <= 50 && scroll.state.atEnd?.() ? { following: distance } : { reading: true }, cause)
	measure(el)
}
function moved(el: HTMLElement, cause: DiagnosticDetail = 'movement') {
	let end = el.scrollHeight - el.clientHeight
	let top = el.scrollTop
	if (following() && top < lastTop && !scroll.state.moving?.()) return follow()
	let towardBottom = 'following' in position && position.following === 0 && top > lastTop
	if (!towardBottom && end === lastEnd && top !== lastTop && top >= 0 && top <= end + 1) return navigated(el, cause)
	measure(el)
}
function gap(el: Box) {
	return Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop)
}
function bottom(smooth = false, cause: DiagnosticDetail = 'bottom') {
	setPosition({ following: 0 }, cause)
	follow(smooth)
}
function follow(smooth = false) {
	let el = scroll.state.el
	if (!el || !('following' in position)) return
	scroll.state.showEnd?.()
	let top = Math.max(0, el.scrollHeight - el.clientHeight - position.following)
	if (el.scrollTop !== top) el.scrollTo({ top, behavior: smooth ? 'smooth' : 'instant' })
	measure(el)
}
// A far jump: the transcript fades out, jumps with scrolling off (iOS
// momentum outlives scrollTop writes and would carry the view back),
// then fades back in. A near one scrolls smoothly instead.
let dimmed: Animation | undefined
function near(distance: number) {
	let el = scroll.state.el
	return !!el && !scroll.state.moving?.() && Math.abs(distance) < 2 * el.clientHeight
}
function dim(ms = 150) {
	dimmed?.cancel()
	dimmed = scroll.state.el?.animate({ opacity: [1, 0] }, { duration: ms, easing: 'ease-in-out', fill: 'forwards' })
}
function undim() {
	let d = dimmed
	dimmed = undefined
	d?.reverse()
	if (d) d.onfinish = () => d.cancel()
}
function land(jump: () => void) {
	let el = scroll.state.el
	if (dimmed?.playState === 'running') return void (dimmed.onfinish = () => land(jump))
	if (!el) return jump()
	el.style.overflow = 'hidden'
	jump()
	requestAnimationFrame(() => {
		el.style.overflow = ''
		undim()
	})
}
function reading() {
	setPosition({ reading: true }, 'first')
}
function atTop() {
	let el = scroll.state.el
	return !!el && el.scrollTop - headroom(el) < scroll.nearTop
}
function quiet(change: () => void): void {
	scroll.state.quiet = true
	try {
		change()
	} finally {
		scroll.state.quiet = false
	}
}

// The first row whose bottom is in view: the row the reader sees.
function seen(el: HTMLElement) {
	let top = el.getBoundingClientRect().top
	return [...el.querySelectorAll<HTMLElement>('.rows > [data-scroll-key]')].find(
		(r) => r.getBoundingClientRect().bottom > top,
	)
}
function headroom(el: HTMLElement) {
	return parseFloat((el.firstElementChild as HTMLElement).style.marginTop) || 0
}
function reserve(el: HTMLElement, remaining: number) {
	if (scroll.state.moving?.()) return
	let pixels = Math.min(remaining * 20, el.clientHeight * 8)
	let shift = pixels - headroom(el)
	if (!shift) return
	let rows = el.firstElementChild as HTMLElement
	let top = el.scrollTop
	rows.style.marginTop = `${pixels}px`
	el.scrollTop = top + shift
	measure(el)
}
function compensate(el: HTMLElement, shift: number) {
	if (!shift) return
	if (scroll.state.moving?.()) {
		let rows = el.firstElementChild as HTMLElement
		rows.style.marginTop = `${headroom(el) - shift}px`
	} else el.scrollTop += shift
}
function keep(change: () => void) {
	let el = scroll.state.el,
		row = el && seen(el)
	if (!el || !row) return quiet(change)
	let y = row.getBoundingClientRect().top
	quiet(change)
	let shift = row.isConnected ? row.getBoundingClientRect().top - y : 0
	compensate(el, shift)
	measure(el)
}
function prepend(change: () => void) {
	let el = scroll.state.el,
		row = el?.querySelector('.rows > [data-scroll-key]')
	if (!el || !row || 'following' in position) return quiet(change)
	let y = row.getBoundingClientRect().top
	quiet(change)
	if (row.isConnected) {
		let shift = row.getBoundingClientRect().top - y
		compensate(el, shift)
		measure(el)
	}
}
// `slide`: the transcript's window may move; called as the view moves,
// settles or earlier history arrives near the top.
function init(el: HTMLElement, slide: () => void) {
	scroll.state.el = el
	let rows = el.querySelector(':scope > .rows')!
	let commits = new MutationObserver(() => {
		if (moving && following() && el.scrollTop < lastTop && el.scrollHeight - el.clientHeight >= lastEnd)
			navigated(el, 'mutation')
		follow()
	})
	commits.observe(rows, { childList: true, subtree: true, characterData: true })
	// iOS keeps the scroll position past the end when the view grows (the
	// keyboard closes): blank space stays under the last line until a
	// touch snaps it back. Not during a fling or bounce, which overshoot.
	let resized = () => {
		let end = el.scrollHeight - el.clientHeight
		if (!moving && el.scrollTop > end + 1) {
			el.scrollTop = end
		}
		if ('following' in position) return follow()
		let shift = anchor?.row.isConnected
			? anchor.row.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.y + (el.scrollTop - lastTop)
			: 0
		compensate(el, shift)
		measure(el)
	}
	let observer = new ResizeObserver(resized)
	observer.observe(rows)
	observer.observe(el)
	let touching = false,
		moving = false,
		timer: ReturnType<typeof setTimeout> | undefined
	let settled = () => {
		if (touching || !moving) return
		moving = false
		slide()
	}
	let arm = () => {
		clearTimeout(timer)
		timer = setTimeout(settled, 200)
	}
	let release = () => {
		moving = true
		arm()
	}
	let key = (e: KeyboardEvent) => {
		if (e.defaultPrevented || !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', ' '].includes(e.key)) return
		let target = e.target as HTMLElement
		if (
			target === el.ownerDocument.body ||
			(el.contains(target) && !target.closest('input, textarea, select, [contenteditable]'))
		)
			release()
	}
	let mouse = (e: MouseEvent) => {
		if (e.buttons) release()
	}
	let touch = () => {
		touching = true
		release()
	}
	let lift = () => {
		touching = false
		arm()
	}
	let scrolled = () => {
		moved(el)
		if (moving) arm()
		slide()
	}
	scroll.state.moving = () => moving
	scroll.state.pageReady = slide
	el.ownerDocument.addEventListener('keydown', key)
	el.addEventListener('mousedown', mouse)
	el.addEventListener('mousemove', mouse)
	el.addEventListener('touchend', lift, { passive: true })
	el.addEventListener('touchcancel', lift, { passive: true })
	el.addEventListener('scrollend', settled)
	el.addEventListener('wheel', release, { passive: true })
	el.addEventListener('touchmove', touch, { passive: true })
	el.addEventListener('scroll', scrolled, { passive: true })
	bottom(false, 'start')
	return () => {
		clearTimeout(timer)
		el.ownerDocument.removeEventListener('keydown', key)
		el.removeEventListener('mousedown', mouse)
		el.removeEventListener('mousemove', mouse)
		el.removeEventListener('touchend', lift)
		el.removeEventListener('touchcancel', lift)
		el.removeEventListener('scrollend', settled)
		commits.disconnect()
		observer.disconnect()
		el.removeEventListener('wheel', release)
		el.removeEventListener('touchmove', touch)
		el.removeEventListener('scroll', scrolled)
		scroll.state.moving = undefined
		scroll.state.pageReady = undefined
		scroll.state.el = null
	}
}
function savedReading(id: string) {
	let place = scroll.state.places.get(id)
	return !!place && !('following' in place)
}
function save(id: string) {
	let el = scroll.state.el
	if (!el) return
	moved(el, 'save')
	if ('following' in position) {
		if (position.following) scroll.state.places.set(id, position)
		else scroll.state.places.delete(id)
		return
	}
	let row = seen(el)
	scroll.state.places.set(id, {
		key: row?.dataset.scrollKey,
		offset: row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : 0,
		fallback: el.scrollTop,
	})
}
function restore(id: string) {
	let el = scroll.state.el,
		place = scroll.state.places.get(id)
	if (!el) return
	;(el.firstElementChild as HTMLElement).style.marginTop = ''
	if (!place || 'following' in place) {
		setPosition(place ?? { following: 0 }, 'restore')
		return follow()
	}
	setPosition({ reading: true }, 'restore')
	let row = place.key && el.querySelector<HTMLElement>(`[data-scroll-key="${CSS.escape(place.key)}"]`)
	if (row) el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - place.offset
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
		moving: undefined as (() => boolean) | undefined,
		pageReady: undefined as (() => void) | undefined,
		el: null as HTMLElement | null,
		quiet: false,
		places: new Map<string, Place | Following>(),
	},
	gap,
	following,
	headroom,
	reserve,
	bottom,
	follow,
	near,
	dim,
	undim,
	land,
	reading,
	navigated,
	atTop,
	quiet,
	keep,
	prepend,
	init,
	savedReading,
	save,
	restore,
}
