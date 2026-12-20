import { expect, test } from 'bun:test'
import { findDialog } from './find-dialog.ts'
import type { FindKind, FindResult } from './find.ts'

const hit = (blockId: string, score: number, kind: FindKind = 'user', count = 0): FindResult => ({
	sessionId: count ? `${blockId}-abc` : '1-abc',
	name: 'Example',
	blockId,
	card: `u${blockId}`,
	kind,
	why: 'request',
	count,
	cwd: '~/x',
	age: 0,
	score,
	snippet: 'needle',
	href: `/1-abc#${blockId}`,
})
const batch = (results: FindResult[], tier: FindKind = 'user', done = false) => ({
	type: 'find-results' as const,
	request: 'a',
	tier,
	results,
	done,
})
test('batches replace the ranking until the selection moves, then preserve rows and ignore stale/done batches', () => {
	let m = findDialog.input(findDialog.open([...findDialog.filters]), 'needle')
	m.find!.request = 'a'
	// A slow search shows its progress.
	m.find!.since = 0
	m = findDialog.batch(m, batch([hit('1', 1)]))
	m = findDialog.batch(m, batch([hit('2', 5), hit('1', 1)]))
	expect(m.find!.results.map((r) => r.blockId)).toEqual(['2', '1'])
	// Down from the field surfs results directly while keeping focus in the field.
	m = findDialog.step(m, { key: 'down' }).state
	expect(m.find!.focus).toBe(0)
	expect(m.selected).toBe(1)
	let selected = m.find!.results[m.selected]
	m = findDialog.batch(m, batch([hit('3', 10), hit('2', 5), hit('1', 1)]))
	m = findDialog.batch(m, batch([hit('4', 20, 'thinking')], 'thinking'))
	expect(m.find!.results[m.selected]).toBe(selected)
	expect(m.find!.results.map((r) => r.blockId)).toEqual(['2', '1', '3', '4'])
	expect(findDialog.batch(m, { ...batch([]), request: 'old' })).toBe(m)
	m = findDialog.batch(m, batch([], 'other', true))
	expect(m.find!.results.length).toBe(4)
	expect(m.find!.done).toBe(true)
	// Up returns to the first result; Tab reaches the filters, Right and Space toggle the second.
	m = findDialog.step(m, { key: 'up' }).state
	expect(m.selected).toBe(0)
	expect(m.find!.focus).toBe(0)
	m = findDialog.step(m, { key: 'tab' }).state
	m = findDialog.step(findDialog.step(m, { key: 'right' }).state, { key: ' ' }).state
	expect(m.find!.filters).not.toContain('hal')
	expect(m.find!.focus).toBe(2)
	expect(m.find!.request).toBeUndefined()
	expect(m.find!.status).toBe('Searching…')
	// The old rows stay until the new search answers, even with nothing.
	// A quick one lands its ranking once, whole.
	expect(m.items.length).toBe(4)
	m.find!.request = 'b'
	m = findDialog.batch(m, { ...batch([hit('5', 1)]), request: 'b' })
	expect(m.items.length).toBe(4)
	m = findDialog.batch(m, { ...batch([], 'other', true), request: 'b' })
	expect(m.find!.results.map((r) => r.blockId)).toEqual(['5'])
	expect(m.find!.status).toBe('Done · 1 card')
	m = findDialog.input(m, 'nothing')
	m.find!.request = 'c'
	expect(m.title).toContain('Searching…')
	m = findDialog.batch(m, { ...batch([]), request: 'c', etaSeconds: 3 })
	expect(m.find!.status).toBe('Searching · ~3s left')
	m = findDialog.batch(m, { ...batch([], 'other', true), request: 'c' })
	expect(m.items).toEqual([])
	expect(m.find!.status).toBe('No results')
})
test('Right lists a tab row as cards, keeping kind values; Left restores the query', () => {
	let m = findDialog.input(findDialog.open([...findDialog.filters]), 'blink in:tools,10-19')
	m.find!.request = 'a'
	m.find!.since = 0
	m = findDialog.batch(m, batch([hit('7', 5, 'user', 3)]))
	m = findDialog.focus(m, findDialog.resultsFocus)
	m = findDialog.step(m, { key: 'right' }).state
	expect(m.form!.values[0]).toBe('blink in:tools in:7-abc')
	expect(m.find!.focus).toBe(findDialog.resultsFocus)
	m = findDialog.step(m, { key: 'left' }).state
	expect(m.form!.values[0]).toBe('blink in:tools,10-19')
	expect(m.find!.back).toBeUndefined()
})
test('age rounds to the nearest unit and promotes at half-unit thresholds', () => {
	let m = 60_000,
		h = 3_600_000,
		d = 86_400_000
	expect(findDialog.age(0)).toBe('now')
	expect(findDialog.age(59_999)).toBe('now')
	expect(findDialog.age(60_000)).toBe('1m')
	expect(findDialog.age(89_999)).toBe('1m')
	expect(findDialog.age(90_000)).toBe('2m')
	expect(findDialog.age(59 * m + 29_999)).toBe('59m')
	expect(findDialog.age(59 * m + 30_000)).toBe('1h')
	expect(findDialog.age(h + 29 * m)).toBe('1h')
	expect(findDialog.age(h + 49 * m)).toBe('2h')
	expect(findDialog.age(23 * h + 29 * m + 59_000)).toBe('23h')
	expect(findDialog.age(23 * h + 30 * m)).toBe('1d')
	expect(findDialog.age(d + 12 * h)).toBe('2d')
})
