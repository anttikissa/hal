import { expect, test } from 'bun:test'
import { inbox } from './inbox.ts'
import { rebase } from './rebase.ts'
import { rebaseRows } from './rebase-rows.ts'
import { rebaseSparse } from './rebase-sparse.ts'
import { replay, type HistoryRecord } from './replay.ts'
import { titles } from './titles.ts'
import { transcript } from './transcript.ts'
import { transcriptRows } from '../web/transcript-rows.ts'

const ts = new Date(2026, 9, 4, 9, 0).toISOString()
const prompt = (n: number, text: string): HistoryRecord & { type: 'user' } => ({
	type: 'user',
	n,
	ts,
	blocks: [{ type: 'text', text }],
})
const say = (n: number, text: string): HistoryRecord => ({ type: 'assistant', n, ts, block: { type: 'text', text } })
const call: HistoryRecord = {
	type: 'assistant',
	n: 3,
	ts,
	block: { type: 'tool_call', id: 'a', name: 'bash', input: { command: './test' } },
}
const result: HistoryRecord = {
	type: 'user',
	n: 5,
	ts,
	blocks: [
		{
			type: 'tool_result',
			id: 'a',
			output: 'output cut; whole output in blob abcdef123456',
			image: { type: 'image', blob: '123456abcdef', mediaType: 'image/png', bytes: 500 },
		},
	],
}

test('internal notes and settings are independently editable rows in terminal and model plans', () => {
	let raw: HistoryRecord[] = [
		{ type: 'command', n: 1, ts, text: '/cd /new' },
		{ type: 'change', n: 2, ts, cwd: '/new', autoclose: true },
		{ type: 'notice', n: 3, ts, text: 'Project rules\nfull content', sectionUpdate: true },
		{ type: 'notice', n: 4, ts, text: 'Host fact' },
	]
	let snapshot = rebaseRows.build(raw)
	expect(snapshot.rows.map((r) => [r.n, r.kind, r.editable, r.group])).toEqual([
		[1, 'command', false, [1]],
		[2, 'settings', true, [2]],
		[3, 'instructions', true, [3]],
		[4, 'note', true, [4]],
	])
	let todo = rebaseRows.render('example', snapshot).replace(/^keep(\s+[a-z]3)/m, 'edit$1')
	let parsed = rebaseRows.parse(todo, snapshot, { 3: 'Injected instructions' })
	expect(parsed.plan.edit).toEqual([{ n: 3, text: 'Injected instructions' }])
	expect(
		rebaseRows.parse(todo.replace(/^keep\s+[a-z]2.*\n/m, ''), snapshot, { 3: 'Injected instructions' }).plan.drop,
	).toEqual([2])
})

test('rows pair calls across interleaved records, group commands with outputs and show attachment metadata', () => {
	let raw: HistoryRecord[] = [
		prompt(1, 'First line\nsecond'),
		{ type: 'assistant', n: 2, ts, block: { type: 'thinking', text: 'Considering options', signature: 'sig' } },
		call,
		{ type: 'round', n: 4, ts, usage: {} },
		result,
		say(6, 'Answer'),
		{ type: 'command', n: 7, ts, text: '/example' },
		{ type: 'output', n: 8, ts, text: 'command output' },
		{ type: 'compact', n: 9, ts, summary: 'summary', prompts: 1 },
		{ type: 'reset', n: 10, ts },
	]
	let snapshot = rebaseRows.build(raw, { blobSizes: { abcdef123456: 1_400_000 }, pruned: [3] })
	expect(snapshot.rows.map((r) => [r.n, r.kind, r.ns])).toEqual([
		[1, 'prompt', [1]],
		[2, 'thinking', [2]],
		[3, 'bash', [3, 5]],
		[6, 'assistant', [6]],
		[7, 'command', [7, 8]],
		[9, 'compact', [9]],
		[10, 'reset', [10]],
	])
	expect(snapshot.rows[0]!.summary).toBe('First line')
	expect(snapshot.rows[2]).toMatchObject({ summary: './test', editable: true, editN: 5, group: [2, 3, 5] })
	expect(snapshot.rows[2]!.carries).toEqual([
		'1 image',
		'blob abcdef123456 1.4 MB',
		'output cut',
		'drop group r2, t3',
		'pruned',
	])
	expect(snapshot.rows[0]!.time).toBe('2026-10-04 09:00')
	expect(snapshot.rows[1]!.time).toBe('09:00')
})

test('calibrated row estimates and plan totals account for edits, paired drops and cache record order', () => {
	let raw = [prompt(20, 'abcdef'), say(2, 'uvwxyz'), call, result]
	let snapshot = rebaseRows.build(raw, { model: 'example/m', ratios: { 'example/m': 2 } })
	expect(snapshot.rows[0]!.tokens).toBe(3)
	expect(rebaseRows.build(raw).rows[0]!.tokens).toBe(2)
	let plan = { base: 5, drop: [5], edit: [{ n: 20, text: 'ab' }] }
	let sums = rebaseRows.totals(snapshot, plan)
	expect(sums).toMatchObject({ rows: 3, after: 4, cacheFrom: 20 })
	expect(sums.tokens).toBeGreaterThan(sums.after)
	expect(rebaseRows.totals(snapshot).cacheFrom).toBeUndefined()
	expect(
		rebaseRows.totals(snapshot, { base: 5, drop: [], edit: [{ n: 20, text: 'abcdef' }] }).cacheFrom,
	).toBeUndefined()
})

test('todo round-trips keep, deletion drops paired records, and edits target the result rather than the call', () => {
	let snapshot = rebaseRows.build([prompt(1, 'original'), say(2, 'answer'), call, result])
	let text = rebaseRows.render('157-gut', snapshot)
	expect(rebaseRows.parse(text, snapshot)).toEqual({
		plan: { base: 5, drop: [], edit: [] },
		queue: [],
		edits: [],
		aborted: false,
		inline: {},
	})
	let changed =
		text.replace(/^keep\s+[a-z]1.*\n/m, '').replace(/^keep(\s+[a-z]3)/m, 'edit$1') +
		'queue Next prompt\nqueue Then this\n'
	let pending = rebaseRows.parse(changed, snapshot)
	expect(pending.plan.drop).toEqual([1])
	expect(pending.edits).toEqual([3])
	let parsed = rebaseRows.parse(changed, snapshot, { 3: 'short note' })
	expect(parsed.plan.edit).toEqual([{ n: 5, text: 'short note' }])
	expect(parsed.queue).toEqual(['Next prompt', 'Then this'])
	expect(
		JSON.stringify(
			replay.toMessages([
				prompt(1, 'start'),
				...snapshot.records.slice(1),
				{ type: 'rebase', ...parsed.plan, drop: [], n: 6, ts },
			]),
		),
	).not.toContain('abcdef123456')
	let deleted = rebaseRows.parse(text.replace(/^keep\s+[a-z]3.*\n/m, ''), snapshot)
	expect(deleted.plan.drop).toEqual([3, 5])
})

test('a changed summary edits the first line in place; changed columns or tool rows fail', () => {
	let snapshot = rebaseRows.build([prompt(1, 'First line\nsecond $&'), say(2, 'answer'), call, result])
	let text = rebaseRows.render('167-dam', snapshot)
	let tail = text.replace('First line', () => 'Fixed $& line').replace(/^keep\s+[a-z]2[\s\S]*/m, '')
	expect(rebaseRows.parse(tail, snapshot).plan).toEqual({
		base: 5,
		drop: [2, 3, 5],
		edit: [{ n: 1, text: 'Fixed $& line\nsecond $&' }],
	})
	let opened = rebaseRows.parse(tail.replace(/^keep/m, 'edit'), snapshot)
	expect([opened.edits, opened.inline]).toEqual([[1], { 1: 'Fixed $& line\nsecond $&' }])
	expect(() => rebaseRows.parse(text.replace('./test', './test -v'), snapshot)).toThrow('Rebase line 7: t3 changed')
	expect(() => rebaseRows.parse(text.replace(/prompt(\s+)/, 'answer$1'), snapshot)).toThrow('Rebase line 5: u1 changed')
})

test('todo format header reports planned savings and preserves deterministic row layout', () => {
	let snapshot = rebaseRows.build([prompt(12, 'First line\nrest'), say(13, 'answer')])
	let text = rebaseRows.render('157-gut', snapshot, { base: 13, drop: [13], edit: [] })
	expect(text).toBe(
		"# Changing or deleting a message invalidates the cache from that point onward.\n# Rebase 157-gut · 2 entries · 7 tokens → 5 after · cache rebuilds from a13\n# keep/drop/edit/queue; delete a line = drop; empty file or 'abort' cancels\n# edit opens the full text next; queue lines go last and are sent after\nkeep  u12  2026-10-04 09:00  prompt     5  First line\ndrop  a13  09:00             assistant  2  answer\n",
	)
})

test('todo rejects duplicate/unknown/reordered rows, queue placement and uneditable text with line numbers', () => {
	let snapshot = rebaseRows.build([prompt(1, 'go'), say(2, 'done'), call])
	for (let [text, message] of [
		['keep #1\nkeep #1', 'line 2: duplicate'],
		['keep #99', 'line 1: unknown'],
		['keep #2\nkeep #1', 'line 2: reordering'],
		['queue next\nkeep #1', 'line 2: queue'],
		['edit t3', 'line 1: entry t3 is not editable'],
		['wat #1', 'line 1: expected'],
		['queue', 'line 1: expected'],
	])
		expect(() => rebaseRows.parse(text!, snapshot)).toThrow(message!)
	for (let text of ['', '# comments only\n', 'abort\n', 'keep #1\nabort\n'])
		expect(rebaseRows.parse(text, snapshot).aborted).toBe(true)
	expect(rebaseRows.parse('pick #1\nkeep #2\nkeep #3', snapshot).plan.drop).toEqual([])
})

test('multi-result rows edit one output through its call number and expose paired drop groups', () => {
	let second: HistoryRecord = {
		...call,
		n: 4,
		block: { type: 'tool_call', id: 'b', name: 'read', input: { path: 'file.txt' } },
	}
	let multi: HistoryRecord = {
		...result,
		blocks: [
			{ type: 'tool_result', id: 'a', output: 'a' },
			{ type: 'tool_result', id: 'b', output: 'b' },
		],
	}
	let snapshot = rebaseRows.build([prompt(1, 'go'), call, second, multi])
	expect(new Set(snapshot.rows[1]!.group)).toEqual(new Set([3, 5, 4]))
	let edited = rebaseRows.parse('keep #1\nedit #3\nkeep #4', snapshot, { 3: 'changed a' })
	expect(edited.plan.edit).toEqual([{ n: 3, text: 'changed a' }])
	let current = replay.current([...snapshot.records, { type: 'rebase', ...edited.plan, n: 6, ts }])
	expect(current.find((r) => r.n === 5)).toMatchObject({
		blocks: [
			{ id: 'a', output: 'changed a' },
			{ id: 'b', output: 'b' },
		],
	})
	let parsed = rebaseRows.parse('keep #1\ndrop #3\nkeep #4', snapshot)
	expect(replay.current([...snapshot.records, { type: 'rebase', ...parsed.plan, n: 6, ts }]).map((r) => r.n)).toEqual([
		1,
	])
})

test('deleting one row of a signed drop group refuses another edited row with its todo line', () => {
	let snapshot = rebaseRows.build([
		prompt(1, 'go'),
		{ type: 'assistant', n: 2, ts, block: { type: 'thinking', text: 'reason', signature: 'sig' } },
		say(3, 'answer'),
	])
	expect(() => rebaseRows.parse('keep u1\nedit a3', snapshot)).toThrow(
		'line 2: edited entry a3 belongs to a dropped group',
	)
})

test('waiting messages are editable rows; dropping removes all revisions and undo restores the inbox', () => {
	let raw: HistoryRecord[] = [
		prompt(1, 'go'),
		{
			type: 'inbox',
			n: 2,
			ts,
			id: 'message',
			text: 'original',
			from: 'other-session',
			label: 'Other session',
			delivery: 'next-round',
		},
		{
			type: 'inbox',
			n: 3,
			ts,
			id: 'message',
			text: 'current',
			from: 'other-session',
			label: 'Other session',
			delivery: 'next-round',
		},
	]
	let snapshot = rebaseRows.build(raw)
	expect(snapshot.rows[1]).toMatchObject({
		n: 2,
		ns: [2, 3],
		kind: 'interjecting',
		summary: 'Other session: current',
		editN: 3,
		text: 'current',
	})
	let edited = rebaseRows.parse('keep #1\nedit #2', snapshot, { 2: 'replacement' })
	let current = replay.current([...raw, { type: 'rebase', n: 4, ts, ...edited.plan }])
	expect(inbox.pending(current)).toMatchObject([
		{ n: 2, text: 'replacement', from: 'other-session', delivery: 'next-round' },
	])
	let dropped = rebaseRows.parse('keep #1', snapshot)
	let rewrite: HistoryRecord = { type: 'rebase', n: 4, ts, ...dropped.plan }
	expect(inbox.pending(replay.current([...raw, rewrite]))).toEqual([])
	expect(
		inbox.pending(replay.current([...raw, rewrite, { type: 'rebase', n: 5, ts, base: 3, drop: [], edit: [] }])),
	).toMatchObject([{ text: 'current' }])
})

test('dropping a delivered prompt never resurrects its inbox messages', () => {
	let raw: HistoryRecord[] = [
		prompt(1, 'go'),
		{ type: 'inbox', n: 2, ts, id: 'message', text: 'from another session', from: 'other-session' },
		{ ...prompt(3, 'from another session'), inbox: ['message'] },
	]
	let snapshot = rebaseRows.build(raw)
	expect(snapshot.rows.map((row) => row.n)).toEqual([1, 3])
	let dropped = rebaseRows.parse('keep #1', snapshot)
	let current = replay.current([...raw, { type: 'rebase', n: 4, ts, ...dropped.plan }])
	expect(inbox.pending(current)).toEqual([])
	expect(current.map((r) => r.n)).toEqual([1])
})

test('rebase rows format timestamps in the requested timezone across local midnight', () => {
	let raw: HistoryRecord[] = [
		{ type: 'user', n: 1, ts: '2026-12-05T21:55:00.000Z', blocks: [{ type: 'text', text: 'before' }] },
		{ type: 'user', n: 2, ts: '2026-12-05T22:05:00.000Z', blocks: [{ type: 'text', text: 'after' }] },
		{ type: 'user', n: 3, ts: '2026-12-05T22:15:00.000Z', blocks: [{ type: 'text', text: 'same day' }] },
	]
	let helsinki = rebaseRows.build(raw, { timezone: 'Europe/Helsinki' })
	expect(helsinki.rows.map((r) => r.time)).toEqual(['2026-12-05 23:55', '2026-12-06 00:05', '00:15'])
	let ny = rebaseRows.build(raw, { timezone: 'America/New_York' })
	expect(ny.rows.map((r) => r.time)).toEqual(['2026-12-05 16:55', '17:05', '17:15'])
})

test('every visible transcript card has a matching rebase row and sparse drop target', () => {
	let raw: HistoryRecord[] = [
		prompt(1, 'human prompt'),
		{ type: 'user', n: 2, ts, blocks: [{ type: 'text', text: 'from peer', from: 'other-tab', label: 'Other' }] },
		{ type: 'user', n: 3, ts, blocks: [{ type: 'text', text: 'bg done', from: 'other-tab', label: 'bash t9' }] },
		{ type: 'user', n: 4, ts, blocks: [{ type: 'text', text: 'continued', origin: 'model' }] },
		{ type: 'user', n: 5, ts, blocks: [{ type: 'image', blob: 'abcdef123456', mediaType: 'image/png', bytes: 100 }] },
		{ type: 'assistant', n: 6, ts, block: { type: 'thinking', text: 'pondering', signature: 'sig' } },
		{
			type: 'assistant',
			n: 7,
			ts,
			block: { type: 'tool_call', id: 'c1', name: 'bash', input: { command: 'rm -rf x' } },
		},
		{
			type: 'question',
			n: 8,
			ts,
			id: 'q-approve',
			call: 'c1',
			form: {
				text: 'Run command?',
				quote: { text: 'rm -rf x' },
				fields: [{ type: 'choice', name: 'run', options: ['yes', 'no'] }],
			},
		},
		{ type: 'answer', n: 9, ts, question: 'q-approve', answers: { run: 'yes' } },
		{ type: 'user', n: 10, ts, blocks: [{ type: 'tool_result', id: 'c1', output: 'ok' }] },
		{
			type: 'assistant',
			n: 11,
			ts,
			block: { type: 'hosted_tool', id: 'h1', name: 'search', input: { q: 'hal' }, output: 'hits' },
		},
		{ type: 'user', n: 12, ts, blocks: [{ type: 'tool_result', id: 'orphan', output: 'orphan output' }] },
		say(13, 'assistant reply'),
		{ type: 'round', n: 14, ts, usage: { input: 10 } },
		{ type: 'file_changes', n: 15, ts, toolId: 'c1', cwd: '/', files: [] },
		{ type: 'turn_end', n: 16, ts, status: 'completed', usage: {} },
		{ type: 'user', n: 17, ts, blocks: [], notices: [{ source: 1, text: 'delivery carrier' }] },
		{ type: 'command', n: 18, ts, text: '/help' },
		{ type: 'output', n: 19, ts, text: 'help output' },
		{
			type: 'output',
			n: 20,
			ts,
			text: 'abc1234 fix bug',
			commit: { hash: 'abc1234567890', short: 'abc1234', subject: 'fix bug', files: [] },
		},
		{ type: 'output', n: 21, ts, text: 'synthetic reply', synthetic: true },
		{ type: 'output', n: 22, ts, text: 'standalone notice', notice: true },
		{ type: 'output', n: 23, ts, text: 'dropped text', dropped: 1 },
		{
			type: 'output',
			n: 24,
			ts,
			text: 'prompt file changed',
			change: { name: 'SYSTEM.md', what: 'changed', diff: '+a' },
		},
		{ type: 'command', n: 25, ts, text: '/model sol', from: 'tab-9', label: 'tab 9 · tab-9' },
		{ type: 'output', n: 26, ts, text: 'Switched model' },
		{ type: 'rate_limit', n: 27, ts, provider: 'anthropic', model: 'm', until: ts, text: 'Rate limited until 10:00' },
		{
			type: 'question',
			n: 28,
			ts,
			id: 'q-secret',
			form: {
				text: 'Enter API key',
				fields: [
					{ type: 'text', name: 'who', label: 'User' },
					{ type: 'secret', name: 'key', label: 'Key' },
				],
			},
		},
		{ type: 'answer', n: 29, ts, question: 'q-secret', answers: { who: 'Antti' }, secrets: ['key'] },
		{
			type: 'question',
			n: 30,
			ts,
			id: 'q-cmd',
			from: { command: 'cd', args: '' },
			form: { text: 'Pick directory', fields: [{ type: 'text', name: 'dir' }] },
		},
		{ type: 'answer', n: 31, ts, question: 'q-cmd', answers: {}, canceled: true },
		{
			type: 'question',
			n: 32,
			ts,
			id: 'q-open',
			form: { text: 'Proceed?', fields: [{ type: 'choice', name: 'ok', options: ['yes', 'no'] }] },
		},
		{ type: 'turn_end', n: 33, ts, status: 'paused', usage: {} },
		{ type: 'turn_end', n: 34, ts, status: 'error', error: 'Refused by provider', usage: {} },
		{ type: 'compact', n: 35, ts, summary: 'Earlier summary', prompts: 2 },
		{
			type: 'rebase',
			n: 36,
			ts,
			base: 35,
			drop: [],
			edit: [],
			applied: true,
			text: 'History rewritten: 1 card hidden. `/rebase undo` to go back.',
		},
	]
	let snap = rebaseRows.build(raw)
	let t = transcript.fromSnapshot({
		meta: { id: 's1', cwd: '/', model: 'fake/m', createdAt: ts },
		state: { type: 'idle' },
		history: raw,
	})
	let visible = transcriptRows.rows(t.items).filter((row) => row.item.type !== 'image')
	expect(visible.length).toBeGreaterThan(20)
	for (let card of visible) {
		let n = Number(card.item.key.split('.')[0])
		let row = snap.rows.find((r) => r.ns.includes(n))
		expect(row).toBeDefined()
		if (row!.n === n) expect(rebaseRows.id(row!)).toBe(titles.blockId(card.item))
		expect(rebaseSparse.parse(`drop ${titles.blockId(card.item)}`, snap).plan.drop).toContain(n)
	}
	// Bookkeeping records have no standalone rows.
	for (let hidden of [14, 15, 16, 17]) expect(snap.rows.some((r) => r.ns.includes(hidden))).toBe(false)
	// Human command owns only adjacent plain output; commit/synthetic/notice/other-session output stay independent.
	expect(snap.rows.find((r) => r.n === 18)!.ns).toEqual([18, 19])
	for (let standalone of [20, 21, 22, 23, 24, 26])
		expect(snap.rows.find((r) => r.n === standalone)?.ns).toEqual([standalone])
	// Approval question joins its tool exchange; command question does not join a command by proximity.
	expect(snap.rows.find((r) => r.n === 8)!.group).toEqual(expect.arrayContaining([6, 7, 8, 9, 10]))
	expect(snap.rows.find((r) => r.n === 30)!.group).toEqual([30, 31])
	// Question summaries redact secrets and show canceled/unanswered states; questions are noneditable.
	let secretQ = snap.rows.find((r) => r.n === 28)!
	expect(secretQ.editable).toBe(false)
	expect(secretQ.summary).toContain('User: Antti, Key: (given)')
	expect(snap.rows.find((r) => r.n === 30)!.summary).toContain('(canceled)')
	expect(snap.rows.find((r) => r.n === 32)!.summary).toContain('(not answered)')
	// Dropping all rows leaves zero visible cards in the transcript.
	let cleared = rebase.apply(snap.records, { base: 36, drop: snap.rows.flatMap((r) => r.ns), edit: [] })
	let after = transcript.fromSnapshot({
		meta: { id: 's1', cwd: '/', model: 'fake/m', createdAt: ts },
		state: { type: 'idle' },
		history: cleared,
	})
	expect(transcriptRows.rows(after.items)).toEqual([])
})
