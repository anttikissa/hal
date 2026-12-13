import { afterEach, expect, test } from 'bun:test'
import type { Tab } from '../common/protocol.ts'
import type { SessionState } from '../common/states.ts'
import { colors } from '../common/colors.ts'
import { strings } from '../common/strings.ts'
import { ansi } from './ansi.ts'
import { tabBar } from './tab-bar.ts'

const saved: { mono?: () => boolean } = {}
afterEach(() => {
	if (saved.mono) ansi.mono = saved.mono
})

const tab = (id: string, state: SessionState = { type: 'idle' }, attention = false): Tab => ({
	id,
	name: id,
	cwd: '/',
	model: 'm',
	state,
	...(attention ? { attention: true as const } : {}),
})
const text = (s: string) => s.replace(/\x1b\[[0-9;]*m|\x1b\]8;;[^\x07]*\x07/g, '')
const bar = (list: Tab[], focused: string, cols: number) => text(tabBar.row(list, focused, cols))

test('each tab shows at most one indicator for what it needs', () => {
	let list = [
		tab('a', { type: 'running', phase: 'streaming' }),
		tab('b', { type: 'running', phase: 'tools' }, true),
		tab('c', { type: 'blocked', reason: 'question' }, true),
		tab('d', { type: 'retrying', at: '', reason: 'x' }),
		tab('e', { type: 'error', message: 'x' }, true),
		tab('f', { type: 'paused' }),
		tab('g', { type: 'idle' }, true),
		tab('h', { type: 'idle' }),
		{ ...tab('i', { type: 'blocked', reason: 'question' }), question: 'approval' as const },
		{ ...tab('j'), question: 'ordinary' as const },
		tab('k', { type: 'blocked', reason: 'log in' }),
	]
	expect(bar(list, 'h', 200)).toStartWith('  1▪  2▪  3?  4◷  5×  6Ⅱ  7✓ [8] 9!  10?  11! ')
	expect(tabBar.indicator(list[0]!)?.fg).toEqual(colors.assistant().cursor)
	expect(tabBar.indicator(list[2]!)?.fg).toEqual(colors.tab().warningFg)
	expect(tabBar.indicator(list[3]!)?.fg).toEqual(colors.tab().retryingFg)
	expect(tabBar.indicator(list[5]!)?.fg).toEqual(colors.log().fg)
	expect(tabBar.indicator(list[8]!)?.fg).toEqual(colors.tab().warningFg)
})

test('finished tabs darken in saturated green as they age while staying steady', () => {
	let now = Date.now()
	let fresh = { ...tab('a', { type: 'idle' }, true), attentionAt: now - 5 * 60_000 }
	let mid = { ...tab('b', { type: 'idle' }, true), attentionAt: now - 90 * 60_000 }
	let old = { ...tab('c', { type: 'idle' }, true), attentionAt: now - 24 * 60 * 60_000 }
	let f = tabBar.indicator(fresh)!
	let m = tabBar.indicator(mid)!
	let o = tabBar.indicator(old)!
	expect(f.fg![0]).toBeGreaterThan(m.fg![0])
	expect(m.fg![0]).toBeGreaterThan(o.fg![0])
	// Stays saturated green, never gray.
	expect(o.fg![1]).toBeGreaterThan(0.14)
	expect(tabBar.blinks([fresh, mid, old])).toBe(false)
})

// A tab's indicator as drawn: its glyph and SGR, lit or dark.
const mark = (state: SessionState, attention: boolean, lit: boolean) => {
	let row = tabBar.row([tab('x', state, attention)], 'y', 80, lit)
	return row.slice(row.indexOf('1\x1b]8;;\x07') + 7).split('\x1b[')[1]!
}

test('working and retrying indicators blink; completed and failed ones stay', () => {
	saved.mono = ansi.mono
	ansi.mono = () => false
	let blinking: [SessionState, boolean][] = [
		[{ type: 'running', phase: 'streaming' }, false],
		[{ type: 'running', phase: 'requesting' }, true],
		[{ type: 'retrying', at: '', reason: 'x' }, false],
	]
	let steady: [SessionState, boolean][] = [
		[{ type: 'error', message: 'x' }, false],
		[{ type: 'blocked', reason: 'question' }, false],
		[{ type: 'paused' }, false],
		[{ type: 'idle' }, true],
		[{ type: 'idle' }, false],
	]
	for (let [s, a] of blinking) {
		expect(mark(s, a, true)).not.toBe(mark(s, a, false))
		expect(tabBar.blinks([tab('a'), tab('x', s, a)])).toBe(true)
	}
	for (let [s, a] of steady) {
		expect(mark(s, a, true)).toBe(mark(s, a, false))
		expect(tabBar.blinks([tab('x', s, a)])).toBe(false)
	}
})

test('without colors a blinking indicator comes and goes', () => {
	saved.mono = ansi.mono
	ansi.mono = () => true
	let list = [tab('a', { type: 'running', phase: 'streaming' }), tab('b', { type: 'paused' })]
	expect(text(tabBar.row(list, 'b', 80, true))).toStartWith('  1▪ [2Ⅱ] ')
	// The same width dark, so nothing after it moves.
	expect(text(tabBar.row(list, 'b', 80, false))).toStartWith('  1  [2Ⅱ] ')
	// Tight, the focused number is underlined even without colors.
	expect(tabBar.row(list, 'b', 8)).toContain('\x1b[4m\x1b]8;;')
})

test('the bar stays one row: hints go, then it pages', () => {
	let list = Array.from({ length: 12 }, (_, i) => tab(`t${i}`))
	list[0] = tab('t0', { type: 'error', message: 'x' })
	let seen: string[] = []
	for (let cols = 120; cols >= 16; cols--) {
		let row = bar(list, 't10', cols)
		expect(strings.visLen(row)).toBeLessThanOrEqual(cols - 1)
		if (seen.at(-1) !== row) seen.push(row)
	}
	// Lowest priority first: close, then switch, then goto; the numbers
	// last of all.
	let at = (s: string) => seen.findIndex((r) => !r.includes(s))
	expect(at('ctrl-w')).toBeLessThan(at('ctrl-n/p'))
	expect(at('ctrl-n/p')).toBeLessThan(at('alt-#'))
	expect(seen.some((r) => r.includes('Tabs:'))).toBe(false)
	// Roomy, then tight; a mark adds a column, none clipped.
	expect(seen).toContain('  1×  2  3  4  5  6  7  8  9  10 [11] 12 ')
	expect(seen).toContain(' 1× 2 3 4 5 6 7 8 9 10 11 12')
	// Paged: tight labels between edges with no count. The last page
	// ends at tab 12 and is full; the left edge carries tab 1's failure.
	expect(bar(list, 't10', 28)).toBe(' ‹× 4 5 6 7 8 9 10 11 12 › ')
	expect(bar(list, 't0', 28)).toBe(' ‹  1× 2 3 4 5 6 7 8 9   › ')
})
