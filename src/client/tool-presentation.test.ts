import { expect, test } from 'bun:test'
import { strings } from '../common/strings.ts'
import type { Item, Transcript } from '../common/transcript.ts'
import { frame } from './frame.ts'
import { plain, view } from './frame-fixture.test.ts'
import { itemView } from './item-view.ts'

const call: Item & { type: 'tool' } = {
	type: 'tool',
	key: '1',
	id: 'x',
	name: 'example-edit',
	input: { edits: [{ path: 'a.ts', old: 'before', new: 'after' }] },
	presentation: { title: 'Edit a.ts', blocks: [] },
}
const result: Item & { type: 'tool-result' } = {
	type: 'tool-result',
	key: '2',
	id: 'x',
	output: '-1 before\n+1 after\n',
	presentation: { title: 'Edited a.ts (+1 −1)', blocks: [{ kind: 'diff', path: 'a.ts', text: { from: 0, to: 18 } }] },
}
const text = (item: Item, fold: 'long' | 'short') =>
	itemView
		.itemLines(item, 40, false, undefined, undefined, item.type === 'tool-result' ? call.name : undefined, [], {
			fold,
			result,
		})
		.map(Bun.stripANSI)
		.join('\n')

test('tool cards use shared title and diffs and expose full failures', () => {
	expect(text(call, 'short')).toContain('Edited a.ts')
	expect(text(call, 'short')).not.toContain('old:')
	expect(text(result, 'long')).toContain('a.ts\n-1 before\n+1 after')
	let failure = {
		...result,
		isError: true,
		output: 'Failure details\n'.repeat(300),
		presentation: { title: 'Failed', blocks: [{ kind: 'code' as const, text: 'EDIT attempted' }] },
	}
	expect(text(failure, 'long').split('Failure details')).toHaveLength(301)
	expect(text(failure, 'long')).toContain('EDIT attempted')
	expect(text(failure, 'short')).toContain('Failure details')
})

test('EDIT headers show diff counts and omit line ranges when space lacks', () => {
	let ts = new Date().toISOString()
	let many = [6, 25, 28, 31, 37, 42, 59, 71, 100, 120].map((n) => `-${n}: old\n+${n}: new`).join('\n')
	let one = ' 13 ctx\n-14 old\n+14 new\n+15 added'
	let longPath = `src/${'nested-dir/'.repeat(12)}long-module-name.ts`
	let items: Transcript['items'] = [
		{
			type: 'tool',
			id: 'native',
			name: 'edit',
			input: { edits: [{ path: 'src/host/file-changes.ts' }] },
			presentation: { title: 'edit file-changes.ts', blocks: [] },
			key: '62',
			ts,
		},
		{
			type: 'tool-result',
			id: 'native',
			output: `== src/host/file-changes.ts@abcde ==\n${many}`,
			presentation: {
				title: 'edit file-changes.ts',
				blocks: [{ kind: 'diff', text: { from: 0, to: 36 + many.length } }],
			},
			key: '63',
			ts,
		},
		{
			type: 'tool',
			id: 'agy',
			name: 'edit_file',
			input: { Path: '/tmp/send.ts' },
			presentation: { title: 'edit src/host/tools/send.ts', blocks: [{ kind: 'diff', text: one }], readOnly: false },
			key: '64',
			ts,
		},
		{
			type: 'tool-result',
			id: 'agy',
			output: one,
			presentation: { title: 'edit src/host/tools/send.ts', blocks: [{ kind: 'diff', text: one }], readOnly: false },
			key: '64.1',
			ts,
		},
		{
			type: 'tool',
			id: 'long',
			name: 'edit_file',
			input: { Path: `/tmp/${longPath}` },
			presentation: { title: `edit ${longPath}`, blocks: [{ kind: 'diff', text: one }], readOnly: false },
			key: '65',
			ts,
		},
		{
			type: 'tool-result',
			id: 'long',
			output: one,
			presentation: { title: `edit ${longPath}`, blocks: [{ kind: 'diff', text: one }], readOnly: false },
			key: '65.1',
			ts,
		},
	]
	let v = view([])
	v.transcript!.items = items
	for (let cols of [40, 60, 80, 120]) {
		let rows = plain(frame.build(v, cols).lines)
		let nativeHead = rows.find((r) => r.includes('t62'))!
		let agyHead = rows.find((r) => r.includes('t64'))!
		let longHead = rows.find((r) => r.includes('t65'))!
		for (let h of [nativeHead, agyHead, longHead]) expect(strings.visLen(h)).toBeLessThanOrEqual(cols)
		expect(nativeHead).toContain('edit file-')
		expect(nativeHead).toContain('+10 −10')
		if (cols === 120) expect(nativeHead).toContain('lines 6, 25')
		else expect(nativeHead).not.toContain('lines ')
		expect(agyHead).toContain('+2 −1')
		if (cols >= 80) expect(agyHead).toContain('lines 14–15')
		else expect(agyHead).not.toContain('lines ')
		expect(longHead).toContain('(+2 −1)')
		expect(longHead).not.toContain('lines ')
	}
})

test('EVAL streams live sub-calls and shows compact sub-call list in short mode', () => {
	let ts = '2026-12-02T11:00:00.000Z'
	let { toolPresentation } =
		require('../common/tool-presentation.ts') as typeof import('../common/tool-presentation.ts')
	let live =
		toolPresentation.encodeLiveCall({ op: 'start', id: 's1', ts, name: 'read', headline: 'read this.ts:50-100' }) +
		toolPresentation.encodeLiveCall({ op: 'end', id: 's1', status: 'done', ms: 12 }) +
		toolPresentation.encodeLiveCall({ op: 'start', id: 's2', ts, name: 'write', headline: 'write that.ts' }) +
		toolPresentation.encodeLiveCall({ op: 'end', id: 's2', status: 'done', ms: 20, added: 15, removed: 10 }) +
		toolPresentation.encodeLiveCall({
			op: 'start',
			id: 's3',
			ts,
			name: 'bash',
			headline: 'bash Run those.ts',
			background: true,
		})
	let runningView = view([])
	runningView.transcript!.items = [
		{
			type: 'tool',
			id: 'ev1',
			name: 'eval',
			input: { code: '...', description: 'Do this and that' },
			presentation: { title: 'eval Do this and that', blocks: [], readOnly: false },
			partial: live,
			key: '70',
			ts,
		},
	]
	let runningLines = plain(frame.build(runningView, 80).lines).join('\n')
	expect(runningLines).toContain(':00 read this.ts:50-100')
	expect(runningLines).toContain(':00 write that.ts')
	expect(runningLines).toContain('(+15 -10)')
	expect(runningLines).toContain(':00 bash Run those.ts')
	expect(runningLines).toContain('(background)')

	let settledView = view([])
	settledView.transcript!.items = [
		{
			type: 'tool',
			id: 'ev1',
			name: 'eval',
			input: { code: '...', description: 'Do this and that' },
			presentation: { title: 'eval Do this and that', blocks: [], readOnly: false },
			key: '70',
			ts,
		},
		{
			type: 'tool-result',
			id: 'ev1',
			output: 'ok',
			presentation: {
				title: 'eval Do this and that (1 read, 1 write, 1 bash)',
				calls: [
					{ id: 's1', ts, name: 'read', headline: 'read this.ts:50-100', status: 'done', ms: 12 },
					{ id: 's2', ts, name: 'write', headline: 'write that.ts', status: 'done', ms: 20, added: 15, removed: 10 },
					{ id: 's3', ts, name: 'bash', headline: 'bash Run those.ts', status: 'done', ms: 45_000, background: true },
				],
				blocks: [{ kind: 'code', language: 'typescript', label: 'Code', collapsed: true, text: '...' }],
				readOnly: false,
			},
			key: '70.1',
			ts,
		},
	]
	let settledLines = plain(frame.build(settledView, 80).lines).join('\n')
	expect(settledLines).toContain('eval Do this and that (1 read, 1 write, 1 bash)')
	expect(settledLines).toContain(':00 read this.ts:50-100')
	expect(settledLines).toContain('(+15 -10)')
	expect(settledLines).toContain('(background; 45.0s)')
	expect(settledLines).not.toContain('Code')

	let { titles } = require('../common/titles.ts') as typeof import('../common/titles.ts')
	let { transcript } = require('../common/transcript.ts') as typeof import('../common/transcript.ts')
	let t0 = new Date(2026, 11, 2, 18, 27, 57, 100).toISOString()
	expect(titles.clock(t0)).toBe('18:27:57')
	expect(toolPresentation.callMeta({ id: 'q', name: 'read', headline: 'read a', status: 'done', ms: 34 })).toEqual({
		hoverNote: '(34ms)',
	})
	expect(toolPresentation.callMeta({ id: 'm', name: 'bash', headline: 'bash a', status: 'done', ms: 420 })).toEqual({
		note: '(420ms)',
	})
	expect(toolPresentation.callMeta({ id: 's', name: 'bash', headline: 'bash a', status: 'done', ms: 6540 })).toEqual({
		note: '(6.5s)',
	})
	let hosted = transcript.blockItems(
		[
			{
				type: 'hosted_tool',
				id: 'e1',
				name: 'eval',
				input: { code: '...' },
				output: 'ok',
				ms: 6251,
			},
		],
		[1],
		0,
		{ ts: [t0] },
	)
	expect(hosted[0]?.ts).toBe(t0)
	expect(hosted[1]?.type === 'tool-result' && hosted[1].ms).toBe(6251)
})
