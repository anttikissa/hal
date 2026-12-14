// Fast performance invariants for the web tab strip: O(1) virtualized
// rail geometry at 1,000 tabs, bounded mounted and animated windows,
// structural tab equality, selective clock subscription, and single-pass
// offscreen waiting mark selection.

import { describe, expect, test } from 'bun:test'
import type { Tab } from '../common/protocol.ts'
import { tabStrip } from './tab-strip.ts'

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

describe('tabStrip performance invariants', () => {
	test('cellWidth scales with digit count and visibleRange/centerTarget are O(1)', () => {
		expect(tabStrip.cellWidth(9)).toBe(52)
		expect(tabStrip.cellWidth(99)).toBe(52)
		expect(tabStrip.cellWidth(400)).toBe(56)
		expect(tabStrip.cellWidth(1000)).toBe(64)

		let range = tabStrip.visibleRange(1000, 68, 68 * 500, 390)
		expect(range.start).toBe(500)
		expect(range.end).toBe(505)
		expect(range.markStart).toBe(500)
		expect(range.markEnd).toBe(506)

		let target = tabStrip.centerTarget(1000, 68, 500, 390)
		expect(target).toBe(498 * 68)
		expect(tabStrip.centerTarget(1000, 68, 0, 390)).toBe(0)
	})

	test('mountBounds and animatedBounds stay bounded to onscreen tabs plus buffer at 1,000 tabs', () => {
		let vis = { start: 400, end: 405, markStart: 400, markEnd: 406 }
		let [mLo, mHi] = tabStrip.mountBounds(1000, vis, 403)
		expect(mLo).toBe(400 - tabStrip.MOUNT_BUFFER)
		expect(mHi).toBe(406 + tabStrip.MOUNT_BUFFER)
		expect(mHi - mLo).toBeLessThanOrEqual(6 + 2 * tabStrip.MOUNT_BUFFER)

		let [aLo, aHi] = tabStrip.animatedBounds(1000, vis, 403)
		expect(aLo).toBe(400 - tabStrip.ANIM_BUFFER)
		expect(aHi).toBe(406 + tabStrip.ANIM_BUFFER)
		expect(aHi - aLo).toBeLessThanOrEqual(6 + 2 * tabStrip.ANIM_BUFFER)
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
