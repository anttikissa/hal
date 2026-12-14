// Pure helpers for the web tab strip: structural equality so per-tab
// projections notify only changed tabs, O(1) virtualized rail geometry
// (uniform cell width, mounted slice, visibility, centering), and
// single-pass offscreen waiting-mark selection.

import type { Tab } from '../common/protocol.ts'
import { tabMark, type Mark, type MarkKind } from '../common/tab-mark.ts'
import { tabPages } from '../common/tab-pages.ts'

// Extra rail tabs mounted beyond each viewport edge so flicks never flash empty.
const MOUNT_BUFFER = 6
// Extra offscreen rail tabs on each side kept animated so motion starts before scroll-in.
const ANIM_BUFFER = 2
// Marks that wait for you, most urgent first: they mark the count.
const WAITS: MarkKind[] = ['failed', 'approval', 'blocked', 'asking', 'retrying', 'done']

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

// Uniform pixel width for every rail tab cell: the old natural width of
// an inactive tab (14 px IBM Plex Mono digits at 0.6em plus 15 px side
// padding, at least 52 px), computed without DOM measurement.
function cellWidth(count: number): number {
	let digits = tabPages.digits(Math.max(1, count))
	return Math.max(52, Math.ceil(digits * 8.4 + 30))
}

// O(1) visible and >10%-visible tab index ranges for a uniform-width rail.
function visibleRange(count: number, cellW: number, scrollLeft: number, clientWidth: number): VisibleRange {
	if (count <= 0 || cellW <= 0 || clientWidth <= 0) return { start: 0, end: 0, markStart: 0, markEnd: 0 }
	let left = Math.max(0, scrollLeft)
	let right = left + clientWidth
	let start = Math.max(0, Math.min(count, Math.ceil((left - 1) / cellW)))
	let end = Math.max(start, Math.min(count, Math.floor((right + 1) / cellW)))
	let edge = cellW * 0.1
	let markStart = Math.max(0, Math.min(count, Math.floor((left + edge) / cellW)))
	let markEnd = Math.max(markStart, Math.min(count, Math.ceil((right - edge) / cellW)))
	return { start, end, markStart, markEnd }
}

// O(1) scrollLeft snapping to the tab start closest to centering `index`.
function centerTarget(count: number, cellW: number, index: number, clientWidth: number): number | undefined {
	if (count <= 0 || cellW <= 0 || clientWidth <= 0 || index < 0 || index >= count) return undefined
	let ideal = index * cellW + cellW / 2 - clientWidth / 2
	let k = Math.max(0, Math.min(count - 1, Math.round(ideal / cellW)))
	let maxScroll = Math.max(0, count * cellW - clientWidth)
	return Math.min(k * cellW, maxScroll)
}

// Mounted DOM window [lo, hi) for the virtualized rail: O(visible) DOM nodes.
function mountBounds(count: number, visible: VisibleRange, current: number): [number, number] {
	if (count <= 0) return [0, 0]
	if (count <= 24) return [0, count]
	if (visible.markEnd > visible.markStart)
		return [Math.max(0, visible.markStart - MOUNT_BUFFER), Math.min(count, visible.markEnd + MOUNT_BUFFER)]
	let cur = Math.max(0, Math.min(count - 1, current))
	return [Math.max(0, cur - 10), Math.min(count, cur + 11)]
}

function animatedBounds(count: number, visible: VisibleRange, current: number): [number, number] {
	if (count <= 0) return [0, 0]
	if (visible.markEnd > visible.markStart)
		return [Math.max(0, visible.markStart - ANIM_BUFFER), Math.min(count, visible.markEnd + ANIM_BUFFER)]
	let cur = Math.max(0, Math.min(count - 1, current))
	return [Math.max(0, cur - 8), Math.min(count, cur + 9)]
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
	MOUNT_BUFFER,
	ANIM_BUFFER,
	sameTab,
	needsNow,
	cellWidth,
	visibleRange,
	centerTarget,
	mountBounds,
	animatedBounds,
	waitingMark,
}
