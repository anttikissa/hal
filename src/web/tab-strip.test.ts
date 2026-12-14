// Fast performance invariants for the web tab strip: O(log N) visibility
// and centering reads at 1,000 tabs, bounded onscreen animation window,
// structural tab equality, selective clock subscription, and single-pass
// offscreen waiting mark selection.

import { describe, expect, test } from 'bun:test'
import type { Tab } from '../common/protocol.ts'
import { tabStrip, type Span } from './tab-strip.ts'

function makeTab(id: string, over: Partial<Tab> = {}): Tab {
	return {
		id,
		name: `Tab ${id}`,
		cwd: '/tmp',
		model: 'example/model',
		state: { type: 'idle' },
		...over,
	}
}

function makeSpans(count: number, width = 52): { spans: ArrayLike<Span>; reads: () => number } {
	let raw: Span[] = Array.from({ length: count }, (_, i) => ({ offsetLeft: i * width, offsetWidth: width }))
	let countReads = 0
	let spans = new Proxy(raw, {
		get(target, prop, receiver) {
			if (typeof prop === 'string' && /^\d+$/.test(prop)) countReads++
			return Reflect.get(target, prop, receiver)
		},
	})
	return { spans, reads: () => countReads }
}

describe('tabStrip performance invariants', () => {
	test('visibleRange and centerTarget stay O(log N + visible) on 1,000 tabs', () => {
		let { spans, reads } = makeSpans(1000, 52)
		let range = tabStrip.visibleRange(spans, 52 * 500, 390)
		expect(range.start).toBe(500)
		expect(range.end).toBe(507)
		expect(range.markStart).toBe(500)
		expect(range.markEnd).toBe(508)
		// Binary search (~10) + visible slice (~8), never scanning all 1,000 children.
		expect(reads()).toBeLessThan(35)

		let centered = makeSpans(1000, 52)
		let target = tabStrip.centerTarget(centered.spans, 500, 390)
		expect(target).toBe(497 * 52)
		expect(centered.reads()).toBeLessThan(20)
	})

	test('animatedBounds stays bounded to onscreen tabs plus buffer at 1,000 tabs', () => {
		let [lo, hi] = tabStrip.animatedBounds(1000, { start: 400, end: 407, markStart: 400, markEnd: 408 }, 403)
		expect(lo).toBe(398)
		expect(hi).toBe(410)
		expect(hi - lo).toBeLessThanOrEqual(8 + 2 * tabStrip.ANIM_BUFFER)
	})

	test('sameTab ignores fresh wrapper objects and detects rendered field changes', () => {
		let base = makeTab('1-aaa', { color: 2, attention: true, attentionAt: 1000 })
		expect(tabStrip.sameTab(base, { ...base, state: { type: 'idle' } })).toBe(true)
		expect(tabStrip.sameTab(base, { ...base, name: 'Renamed' })).toBe(false)
		expect(tabStrip.sameTab(base, { ...base, attentionAt: 2000 })).toBe(false)
		expect(tabStrip.sameTab(base, { ...base, state: { type: 'running', phase: 'streaming' } })).toBe(false)
		expect(
			tabStrip.sameTab(
				makeTab('2-bbb', { state: { type: 'retrying', reason: 'quota', at: '2026-01-01T00:05:00Z' } }),
				makeTab('2-bbb', { state: { type: 'retrying', reason: 'quota', at: '2026-01-01T00:06:00Z' } }),
			),
		).toBe(false)
	})

	test('needsNow skips plain idle and working tabs so the 30s clock does not touch them', () => {
		expect(tabStrip.needsNow(makeTab('1-aaa'))).toBe(false)
		expect(tabStrip.needsNow(makeTab('1-aaa', { attentionAt: 1000 }))).toBe(false)
		expect(tabStrip.needsNow(makeTab('1-aaa', { state: { type: 'running', phase: 'streaming' } }))).toBe(false)
		expect(tabStrip.needsNow(makeTab('1-aaa', { attention: true, attentionAt: 1000 }))).toBe(true)
		expect(tabStrip.needsNow(makeTab('1-aaa', { question: 'ordinary', attentionAt: 1000 }))).toBe(true)
		expect(
			tabStrip.needsNow(makeTab('1-aaa', { state: { type: 'retrying', reason: 'quota', at: '2026-01-01T00:05:00Z' } })),
		).toBe(true)
	})

	test('waitingMark picks the highest-priority offscreen mark and freshest done tab', () => {
		let now = 1_000_000
		let list = [
			makeTab('1-aaa', { attention: true, attentionAt: now - 600_000 }),
			makeTab('2-bbb', { state: { type: 'error', message: 'boom' }, attentionAt: now - 10_000 }),
			makeTab('3-ccc', { attention: true, attentionAt: now - 60_000 }),
			makeTab('4-ddd', { question: 'ordinary', attentionAt: now - 30_000 }),
		]
		// Tab 2 (failed) is offscreen -> wins immediately.
		expect(tabStrip.waitingMark(list, 2, 4, now)?.kind).toBe('failed')
		// Tab 2 onscreen -> tab 4 (asking) offscreen wins over done.
		expect(tabStrip.waitingMark(list, 1, 3, now)?.kind).toBe('asking')
		// Only done tabs offscreen (0 and 2) -> freshest done (index 2, 60s old) wins.
		let done = tabStrip.waitingMark([list[0]!, list[1]!, list[2]!], 1, 2, now)
		expect(done?.kind).toBe('done')
		expect(done?.ageMs).toBe(60_000)
	})
})
