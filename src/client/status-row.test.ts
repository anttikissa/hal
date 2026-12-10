import { afterEach, beforeEach, expect, test } from 'bun:test'
import { colors } from '../common/colors.ts'
import { subscriptions } from '../common/subscriptions.ts'
import { titles } from '../common/titles.ts'
import { strings } from '../common/strings.ts'
import { statusRow, type StatusInfo } from './status-row.ts'

let originalNames: Record<string, string>
beforeEach(() => {
	subscriptions.apply({ test: { '5h': { used: 18 }, '7d': { used: 57 } } })
	originalNames = titles.names
	titles.names = { 'anthropic/claude-opus-5-5': 'Claude Opus 5.5' }
})
afterEach(() => {
	titles.names = originalNames
})

const info: StatusInfo = {
	id: '156-way',
	name: 'Orchestrate v3',
	cwd: '/Users/me/project',
	home: '/Users/me',
	model: 'anthropic/claude-opus-5-5',
	role: 'host',
	stats: { effort: 'high', context: 87_000, window: 1_000_000, plan: { account: 'a1', accounts: 2, key: 'test' } },
}

const text = (i: StatusInfo, cols: number) =>
	statusRow
		.fit(i, cols)
		.map((p) => p.text)
		.join('')
const LEFT = '156-way: Orchestrate v3 · ~/project · Claude Opus 5.5 high ⣄ · 87k/1000k (9%)'

test('a wide row shows every part, the right side flush right', () => {
	let row = text(info, 140)
	expect(row.startsWith(LEFT)).toBe(true)
	expect(row.endsWith('host · Sub a1: 5h 18%, 7d 57%')).toBe(true)
	expect(strings.visLen(row)).toBe(140)
})

test('narrowing drops secondary facts but preserves the linked budget beside the model', () => {
	for (let cols = 140; cols > 10; cols--) {
		let parts = statusRow.fit({ ...info, slots: 12 }, cols)
		let row = parts.map((p) => p.text).join('')
		expect(strings.visLen(row)).toBeLessThanOrEqual(cols)
		expect(row).toContain(' 12')
		expect(parts.find((p) => p.text === ' 12')?.href).toBe('/budget')
	}
	expect(text(info, 20)).not.toContain('host')
	expect(text(info, 60)).toContain('~/project')
	expect(text(info, 30)).toContain('~/project')
	expect(text(info, 20)).toContain('…roject')
})

test('the context is a heat-colored percentage of the window', () => {
	let at = (context: number) => statusRow.left({ ...info, stats: { context, window: 200_000 } }).at(-1)!
	let low = at(20_000)
	let high = at(190_000)
	expect(low.map((p) => p.text).join('')).toBe('20k/200k (10%)')
	expect(high.map((p) => p.text).join('')).toBe('190k/200k (95%)')
	expect(high[0]!.fg).toEqual(colors.heat(95))
	// A new session: nothing used yet.
	expect(
		statusRow
			.left({ ...info, stats: { window: 200_000 } })
			.at(-1)!
			.map((p) => p.text)
			.join(''),
	).toBe('0/200k (0%)')
})

test('narrowing drops files and context, then shortens the name, never showing a bare id for a named session', () => {
	let rich: StatusInfo = {
		...info,
		id: '29-hup',
		name: 'HELLO: Crumb seed README',
		cwd: '/Users/me/sync/app-boilerplate',
		stats: { ...info.stats, files: 27 },
	}
	// 1 column narrower than the full left side: drops files, keeps full name and context.
	let withFiles =
		'29-hup: HELLO: Crumb seed README · ~/sync/app-boilerplate · Opus 5.5 high ⣄ · 27 files · 87k/1000k (9%)'
	let noFiles = text(rich, strings.visLen(withFiles) - 1)
	expect(noFiles).toContain('29-hup: HELLO: Crumb seed README')
	expect(noFiles).toContain('87k/1000k (9%)')
	expect(noFiles).not.toContain('27 files')

	// Narrower than name + cwd + model + context: drops context, keeps full name.
	let noContext = text(rich, 80)
	expect(noContext).toContain('29-hup: HELLO: Crumb seed README')
	expect(noContext).not.toContain('87k/1000k')

	// Narrower than full name + cwd + model: shortens name with ellipsis instead of hiding it.
	let clipped = text(rich, 68)
	expect(clipped).toContain('29-hup: HELLO:')
	expect(clipped).toContain('…')
	expect(strings.visLen(clipped)).toBeLessThanOrEqual(68)

	// Long cwd crowds out name: splits space between shortened name and start-truncated cwd.
	let longCwd = text({ ...rich, cwd: '/Users/me/sync/very-long-workspace-folder-name/packages/web' }, 78)
	expect(longCwd).toContain('HELLO:')
	expect(longCwd).toContain('/packages/web')
	expect(strings.visLen(longCwd)).toBeLessThanOrEqual(78)

	// At no width does a named session render a bare id without its name.
	for (let cols = 140; cols > 10; cols--) {
		let row = text(rich, cols)
		expect(strings.visLen(row)).toBeLessThanOrEqual(cols)
		if (row.includes('29-hup')) expect(row).toContain('29-hup: ')
	}
})

test('the painted row fits the terminal and ends its color', () => {
	let row = statusRow.row(info, 60)
	expect(strings.visLen(row)).toBeLessThanOrEqual(60)
	expect(row.endsWith('\x1b[39;49m')).toBe(true)
})
