// Pure helpers for the web tab strip: structural equality so per-tab
// projections notify only changed tabs, O(log N) visibility/centering
// math over monotonic child offsets, and single-pass offscreen waiting.

import type { Tab } from '../common/protocol.ts'
import { tabMark, type Mark, type MarkKind } from '../common/tab-mark.ts'

// Extra offscreen rail tabs on each side kept animated so motion starts before scroll-in.
const ANIM_BUFFER = 2
// Marks that wait for you, most urgent first: they mark the count.
const WAITS: MarkKind[] = ['failed', 'approval', 'blocked', 'asking', 'retrying', 'done']

export type Span = { offsetLeft: number; offsetWidth: number }
export type VisibleRange = { start: number; end: number; markStart: number; markEnd: number }

function sameState(a: Tab['state'], b: Tab['state']): boolean {
	if (a === b) return true
	if (a.type !== b.type) return false
	if (a.type === 'blocked' && b.type === 'blocked') return a.reason === b.reason
	if (a.type === 'retrying' && b.type === 'retrying') return a.at === b.at
	return true
}

function sameTab(a: Tab | undefined, b: Tab): boolean {
	return (
		!!a &&
		a.id === b.id &&
		a.name === b.name &&
		a.cwd === b.cwd &&
		a.color === b.color &&
		a.attention === b.attention &&
		a.attentionAt === b.attentionAt &&
		a.question === b.question &&
		a.jobs === b.jobs &&
		sameState(a.state, b.state)
	)
}

function needsNow(tab: Tab): boolean {
	return (
		(tab.state.type === 'retrying' && !!tab.state.at) ||
		(tab.attentionAt !== undefined &&
			(tab.state.type === 'error' || tab.state.type === 'blocked' || tab.question !== undefined || !!tab.attention))
	)
}

// Binary search over monotonic child spans: O(log N + visible) reads instead of O(N).
function visibleRange(children: ArrayLike<Span>, scrollLeft: number, clientWidth: number): VisibleRange {
	let n = children.length
	if (!n || clientWidth <= 0) return { start: 0, end: 0, markStart: 0, markEnd: 0 }
	let lo = 0,
		hi = n
	while (lo < hi) {
		let mid = (lo + hi) >> 1
		let c = children[mid]!
		if (c.offsetLeft + c.offsetWidth <= scrollLeft) lo = mid + 1
		else hi = mid
	}
	let start = -1,
		end = 0,
		markStart = -1,
		markEnd = 0
	for (let i = lo; i < n; i++) {
		let c = children[i]!
		let left = c.offsetLeft - scrollLeft
		if (left >= clientWidth) break
		let w = c.offsetWidth
		let seen = Math.min(left + w, clientWidth) - Math.max(left, 0)
		if (seen >= w - 1) {
			if (start < 0) start = i
			end = i + 1
		}
		if (seen > w / 10) {
			if (markStart < 0) markStart = i
			markEnd = i + 1
		}
	}
	start = Math.max(0, start)
	markStart = markStart < 0 ? start : Math.max(0, Math.min(start, markStart))
	markEnd = Math.max(end, markEnd)
	return { start, end, markStart, markEnd }
}

// Binary search for the tab start closest to the ideal centered scrollLeft.
function centerTarget(children: ArrayLike<Span>, index: number, clientWidth: number): number | undefined {
	let n = children.length
	let key = index >= 0 && index < n ? children[index] : undefined
	if (!key) return undefined
	let ideal = key.offsetLeft + key.offsetWidth / 2 - clientWidth / 2
	let lo = 0,
		hi = n - 1
	while (lo < hi) {
		let mid = (lo + hi) >> 1
		if (children[mid]!.offsetLeft < ideal) lo = mid + 1
		else hi = mid
	}
	let target = children[lo]!.offsetLeft
	if (lo > 0) {
		let prev = children[lo - 1]!.offsetLeft
		if (Math.abs(prev - ideal) <= Math.abs(target - ideal)) target = prev
	}
	return target
}

function animatedBounds(count: number, visible: VisibleRange, current: number): [number, number] {
	if (visible.markEnd > 0)
		return [Math.max(0, visible.markStart - ANIM_BUFFER), Math.min(count, visible.markEnd + ANIM_BUFFER)]
	let cur = Math.max(0, current)
	return [Math.max(0, cur - 12), Math.min(count, cur + 13)]
}

// Single-pass selection of the most urgent offscreen mark without intermediate arrays.
function waitingMark(tabs: readonly Tab[], markStart: number, markEnd: number, now: number): Mark | undefined {
	let best: Mark | undefined
	let bestRank = WAITS.length
	let bestDoneAge = Number.MAX_SAFE_INTEGER
	for (let i = 0; i < tabs.length; i++) {
		if (i >= markStart && i < markEnd) continue
		let m = tabMark.mark(tabs[i]!, now)
		if (!m) continue
		let rank = WAITS.indexOf(m.kind)
		if (rank < 0 || rank > bestRank) continue
		if (rank < bestRank) {
			best = m
			bestRank = rank
			bestDoneAge = m.kind === 'done' ? (m.ageMs ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER
			if (rank === 0) break
		} else if (m.kind === 'done') {
			let age = m.ageMs ?? Number.MAX_SAFE_INTEGER
			if (age < bestDoneAge) {
				best = m
				bestDoneAge = age
			}
		}
	}
	return best
}

export const tabStrip = {
	ANIM_BUFFER,
	sameTab,
	needsNow,
	visibleRange,
	centerTarget,
	animatedBounds,
	waitingMark,
}
