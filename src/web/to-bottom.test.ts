import { expect, test } from 'bun:test'
import type { Form } from '../common/forms.ts'
import type { Tab } from '../common/protocol.ts'
import type { Row } from './transcript-rows.ts'
import { toBottom } from './to-bottom.ts'

const row = (key: string, item: Row['item'], result?: Row['result']): Row => ({ key, at: 0, item, result })
const bash = (key: string, isError?: boolean): Row =>
	row(
		key,
		{ type: 'tool', id: `c-${key}`, name: 'bash', input: { command: 'ls' }, key },
		isError === undefined
			? undefined
			: { type: 'tool-result', id: `c-${key}`, output: 'out', isError, key: `${key}.r` },
	)
const read = (key: string): Row => row(key, { type: 'tool', id: `c-${key}`, name: 'read', input: {}, key })
const text = (key: string, body = 'hi'): Row => row(key, { type: 'text', text: body, key })
const turnErr = (key: string): Row => row(key, { type: 'turn-end', status: 'error', error: 'boom', key })

const approvalForm: Form = {
	text: 'Run command?',
	quote: { text: 'rm -rf junk' },
	fields: [{ type: 'choice', name: 'run', options: ['Yes', 'No'] }],
}
const ordinaryForm: Form = {
	text: 'Pick a color',
	fields: [{ type: 'choice', name: 'color', options: ['Red', 'Blue'] }],
}
const tab = (patch: Partial<Tab> = {}): Tab => ({
	id: 's1',
	name: 'tab',
	cwd: '/tmp',
	model: 'm',
	state: { type: 'idle' },
	...patch,
})

test('missed counts newly appended rows while away and resets when baseline disappears', () => {
	let r1 = [text('1'), text('2')]
	expect(toBottom.missed(r1, false, undefined)).toEqual({ count: 0, seen: '2' })
	expect(toBottom.missed([...r1, bash('3'), read('4')], true, '2')).toEqual({ count: 2, seen: '2' })
	// Prepends above the baseline do not inflate the count.
	expect(toBottom.missed([text('0'), ...r1, bash('3')], true, '2')).toEqual({ count: 1, seen: '2' })
	// Returning to bottom resets seen to the latest row.
	expect(toBottom.missed([...r1, bash('3')], false, '2')).toEqual({ count: 0, seen: '3' })
	// If /clear or /rebase removes the baseline row, seen resets instead of sticking at 0 forever.
	expect(toBottom.missed([text('10')], true, '2')).toEqual({ count: 0, seen: '10' })
	expect(toBottom.badge(0)).toBeUndefined()
	expect(toBottom.badge(7)).toBe('7')
	expect(toBottom.badge(120)).toBe('99+')
})

test('resting state distinguishes error, approval, question, working, paused, and regular done', () => {
	expect(toBottom.resting([text('1')], { type: 'idle' }, undefined, tab())).toEqual({
		kind: 'idle',
		classes: '',
		label: '',
	})
	expect(toBottom.resting([turnErr('2')], { type: 'error', message: 'boom' }, undefined, tab())).toMatchObject({
		kind: 'error',
	})
	expect(toBottom.resting([bash('2', true)], { type: 'idle' }, undefined, tab())).toMatchObject({
		kind: 'error',
	})
	expect(toBottom.resting([text('1')], { type: 'blocked', reason: 'question' }, approvalForm, tab())).toMatchObject({
		kind: 'approval',
	})
	expect(
		toBottom.resting([text('1')], { type: 'blocked', reason: 'question' }, ordinaryForm, tab({ question: 'ordinary' })),
	).toMatchObject({ kind: 'question' })
	expect(toBottom.resting([text('1')], { type: 'idle' }, undefined, tab({ question: 'ordinary' }))).toMatchObject({
		kind: 'question',
	})
	expect(
		toBottom.resting([text('1')], { type: 'running', phase: 'requesting' }, undefined, tab({ question: 'ordinary' })),
	).toMatchObject({ kind: 'working' })
	expect(
		toBottom.resting([bash('3')], { type: 'running', phase: 'tools', call: 'c-3' }, undefined, tab()),
	).toMatchObject({ kind: 'working', classes: 'tool tool-bash' })
	expect(toBottom.resting([text('1')], { type: 'paused' }, undefined, tab())).toMatchObject({ kind: 'paused' })
})

test('pulse fires in the arriving card color, turns red on tool/turn error, and ignores deltas or tab switches', () => {
	let r1 = [text('1', 'a')]
	let t1 = toBottom.tail('s1', r1, { type: 'running', phase: 'streaming' }, undefined, tab())

	// Streaming delta on the same row produces no pulse.
	let r1Delta = [text('1', 'ab')]
	let t1Delta = toBottom.tail('s1', r1Delta, { type: 'running', phase: 'streaming' }, undefined, tab())
	expect(toBottom.pulse(t1, t1Delta, r1Delta, undefined)).toBeUndefined()

	// New bash tool pulses in bash's theme class.
	let r2 = [...r1Delta, bash('2')]
	let t2 = toBottom.tail('s1', r2, { type: 'running', phase: 'tools' }, undefined, tab())
	expect(toBottom.pulse(t1Delta, t2, r2, undefined)).toEqual({
		kind: 'card',
		classes: 'tool tool-bash',
		durationMs: 1100,
	})

	// Parallel or in-place tool error result triggers a longer red pulse.
	let r2Err = [...r1Delta, bash('2', true)]
	let t2Err = toBottom.tail('s1', r2Err, { type: 'running', phase: 'tools' }, undefined, tab())
	expect(toBottom.pulse(t2, t2Err, r2Err, undefined)).toEqual({
		kind: 'error',
		classes: 'error',
		durationMs: 2000,
	})

	// Bash exit 1 is neutral, while exit 2+ triggers a red error pulse.
	let bashExit1 = row(
		'2',
		{ type: 'tool', id: 'c-2', name: 'bash', input: { command: 'grep x' }, key: '2' },
		{ type: 'tool-result', id: 'c-2', output: '[exit 1]\n', key: '2.r' },
	)
	expect(toBottom.isRowError(bashExit1)).toBe(false)
	let bashExit2 = row(
		'2',
		{ type: 'tool', id: 'c-2', name: 'bash', input: { command: 'exit 2' }, key: '2' },
		{ type: 'tool-result', id: 'c-2', output: '[exit 2]\nboom', key: '2.r' },
	)
	expect(toBottom.isRowError(bashExit2)).toBe(true)
	let r2Exit2 = [...r1Delta, bashExit2]
	let t2Exit2 = toBottom.tail('s1', r2Exit2, { type: 'running', phase: 'tools' }, undefined, tab())
	expect(toBottom.pulse(t2, t2Exit2, r2Exit2, undefined)).toEqual({
		kind: 'error',
		classes: 'error',
		durationMs: 2000,
	})

	// Security approval prompt pulses in approval color.
	let t3 = toBottom.tail('s1', r2, { type: 'blocked', reason: 'question' }, 'q1', tab({ question: 'approval' }))
	expect(toBottom.pulse(t2, t3, r2, approvalForm)).toEqual({
		kind: 'approval',
		classes: '',
		durationMs: 1600,
	})

	// Switching tabs never triggers a pulse.
	let tOther = toBottom.tail('s2', [bash('9')], { type: 'idle' }, undefined, tab({ id: 's2' }))
	expect(toBottom.pulse(t2, tOther, [bash('9')], undefined)).toBeUndefined()
})
