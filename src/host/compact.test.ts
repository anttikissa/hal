// Context boundaries against the real host (tasks bc, vh, fgr): COMPACT,
// /compact and /clear, what the next request holds and what clients show.
import type { Message } from '../common/blocks.ts'
import { describe, expect, test } from 'bun:test'
import type { HistoryRecord } from '../common/replay.ts'
import { compact } from './compact.ts'
import { calls, client, created, fresh, restartHost, shown, until, useHost } from './host-fixture.test.ts'
import { history } from './history.ts'
import { historyInput } from './history-input.ts'

useHost()

type C = ReturnType<typeof client>

const INSTRUCTION = 'CONTEXT CHECKPOINT COMPACTION'
const isSummaryCall = (call: (typeof calls)[number] | undefined) =>
	JSON.stringify(call?.input.messages.at(-1) ?? '').includes(INSTRUCTION)

// Waits for the summary request after call `from` and answers it.
async function summarize(from: number, answer = 'Findings and next action.'): Promise<(typeof calls)[number]> {
	await until(() => calls.length > from && isSummaryCall(calls.at(-1)))
	let call = calls.at(-1)!
	call.push({ type: 'text', text: answer }, { type: 'done', reason: 'end' })
	return call
}

// A prompt answered with `answer`; waits for its turn end.
async function ask(c: C, id: string, text: string, answer = `re ${text}`): Promise<void> {
	let ends = c.of('turn-end').length
	let before = calls.length
	c.conn.send({ type: 'submit', sessionId: id, text })
	await until(() => calls.length > before)
	calls.at(-1)!.push({ type: 'text', text: answer }, { type: 'done', reason: 'end' })
	await until(() => c.of('turn-end').length > ends)
}

async function command(c: C, id: string, text: string): Promise<void> {
	let outputs = c.events.length
	let before = calls.length
	c.conn.send({ type: 'submit', sessionId: id, text })
	if (text.startsWith('/compact')) await summarize(before)
	await until(() => c.events.slice(outputs).some((e) => e.type === 'divider' || e.type === 'output'))
}

const text = (m: any) => JSON.stringify(m)
const big = (word: string) => `${word} ${'x'.repeat(90_000)}`

test('COMPACT takes no summary: Hal asks the model at the boundary, then continues the turn', async () => {
	let c = client(),
		id = created(c)
	c.conn.send({ type: 'submit', sessionId: id, text: 'Keep this exact requirement' })
	await until(() => calls.length === 1)
	calls[0]!.push(
		{ type: 'text', text: big('Old evidence') },
		{ type: 'tool_call', id: 'help', name: 'tool', input: { cmd: 'HELP COMPACT' } },
		{ type: 'done', reason: 'tool_use' },
	)
	await until(() => calls.length === 2)
	calls[1]!.push(
		{ type: 'tool_call', id: 'checkpoint', name: 'tool', input: { cmd: 'COMPACT prepare checkpoint' } },
		{ type: 'done', reason: 'tool_use' },
	)
	let call = await summarize(2, 'Model-written state')
	// The summary request is the normal request: it holds the finished round.
	expect(text(call.input.messages)).toContain('Old evidence')
	expect(text(call.input.messages)).toContain('checkpoint')
	expect(call.input.tools.length).toBe(1)
	await until(() => calls.length === 4)
	let input = calls[3]!.input.messages
	expect(text(input)).toContain('Resume the unfinished task now.')
	expect(input[0].blocks[0].text).toStartWith('Context checkpoint')
	expect(input[0].blocks[0].text).toContain('Model-written state')
	expect(input[0].blocks[0].text).not.toContain('prepare checkpoint')
	expect(text(input)).toContain('Keep this exact requirement')
	expect(text(input)).not.toContain('Old evidence')
	expect(c.of('turn-end').length).toBe(0)
	calls[3]!.push({ type: 'done', reason: 'end' })
	await until(() => c.of('turn-end').length === 1)
	c.conn.send({ type: 'submit', sessionId: id, text: '/compact undo' })
	await until(() => history.readSync(id).some((r) => r.type === 'rebase'))
	expect(text(await historyInput.messages(id))).toContain('Old evidence')
})

test('/compact: the next request holds the summary and verbatim requests; the transcript stays whole', async () => {
	let c = client()
	let id = created(c)
	for (let i = 1; i <= 5; i++) await ask(c, id, `p${i}`, i === 1 ? big('re p1') : `re p${i}`)
	await command(c, id, '/compact')
	await ask(c, id, 'after')
	let input = calls.at(-1)!.input.messages
	expect(input[0].blocks[0].text).toContain('Findings and next action.')
	expect(text(input)).toContain('p1')
	expect(text(input)).not.toContain('re p1')
	expect(text(input)).toContain('re p5')
	expect(text(input)).toContain('after')
	let view = shown(c.views.get(id)!.items)!
	expect(view).toContainEqual({
		type: 'divider',
		text: 'Context compacted (5 prompts summarized). `/compact undo` to go back.',
	})
	expect(view.filter((i) => i.type === 'prompt').length).toBe(6)
	expect(shown((await fresh(id)).items)).toEqual(view)
	// A new host rebuilds the very same input.
	let before = await historyInput.messages(id)
	restartHost()
	history.open(id)
	expect(await historyInput.messages(id)).toEqual(before)
})

test('/compact during streaming waits for the round, passes its focus and continues', async () => {
	let c = client(),
		id = created(c)
	c.conn.send({ type: 'submit', sessionId: id, text: 'p1' })
	await until(() => calls.length === 1)
	c.conn.send({ type: 'submit', sessionId: id, text: '/compact preserve decisions' })
	expect(c.of('divider').length).toBe(0)
	calls[0]!.push(
		{ type: 'tool_call', id: 'r', name: 'tool', input: { cmd: 'HELP' } },
		{ type: 'done', reason: 'tool_use' },
	)
	let call = await summarize(1)
	expect(text(call.input.messages.at(-1))).toContain('Focus: preserve decisions')
	await until(() => calls.length === 3)
	expect(c.of('divider').length).toBe(1)
	expect(text(calls[2]!.input.messages)).toContain('p1')
	calls[2]!.push({ type: 'done', reason: 'end' })
	await until(() => c.of('turn-end').length === 1)
})

test('a failed summary writes nothing, shows the error and the turn goes on', async () => {
	let c = client(),
		id = created(c)
	c.conn.send({ type: 'submit', sessionId: id, text: 'work' })
	await until(() => calls.length === 1)
	calls[0]!.push(
		{ type: 'tool_call', id: 'k', name: 'tool', input: { cmd: 'COMPACT' } },
		{ type: 'done', reason: 'tool_use' },
	)
	await until(() => isSummaryCall(calls[1]))
	calls[1]!.push({ type: 'error', message: 'model overloaded', body: 'full body' })
	await until(() => calls.length === 3)
	expect(history.readSync(id).some((r) => r.type === 'compact')).toBe(false)
	expect(c.of('output').some((o: any) => o.error && o.text.includes('model overloaded\nfull body'))).toBe(true)
	expect(text(calls[2]!.input.messages)).toContain('work')
	expect(text(calls[2]!.input.messages)).toContain('Resume the unfinished task now.')
	calls[2]!.push({ type: 'done', reason: 'end' })
	await until(() => c.of('turn-end').length === 1)
})

test('/clear: the next request holds only later records; a compact after it covers only what followed', async () => {
	let c = client()
	let id = created(c)
	await ask(c, id, 'before')
	await command(c, id, '/clear')
	await ask(c, id, 'after')
	let input = calls.at(-1)!.input.messages
	expect(input.length).toBe(1)
	expect(text(input)).toContain('after')
	expect(text(input)).not.toContain('before')
	let view = shown(c.views.get(id)!.items)!
	expect(view.filter((i) => i.type === 'prompt').map((i: any) => i.text)).toEqual(['after'])
	expect(view[0]).toMatchObject({ type: 'output', text: 'Context cleared. `/clear undo` to go back.' })
	expect(shown((await fresh(id)).items)).toEqual(view)
	await command(c, id, '/clear')
	await ask(c, id, 'later')
	await command(c, id, '/compact')
	await ask(c, id, 'last')
	let messages = calls.at(-1)!.input.messages
	expect(messages[0].blocks[0].text).toContain('Findings and next action.')
	expect(text(messages)).toContain('later')
	expect(text(messages)).not.toContain('after')
})

test('/clear right after /compact drops the summary too', async () => {
	let c = client()
	let id = created(c)
	await ask(c, id, 'before')
	await command(c, id, '/compact')
	await command(c, id, '/clear')
	expect(c.of('output').filter((o: any) => o.text === 'the context is already empty')).toEqual([])
	await ask(c, id, 'after')
	expect(text(calls.at(-1)!.input.messages)).not.toContain('before')
})

test('kept records: requests since the reset, and the latest work cut at a round start', () => {
	let ts = ''
	let n = 0
	let user = (t: string): HistoryRecord => ({ type: 'user', n: ++n, ts, blocks: [{ type: 'text', text: t }] })
	let call = (id: string): HistoryRecord => ({
		type: 'assistant',
		n: ++n,
		ts,
		block: { type: 'tool_call', id, name: 'bash', input: {} },
	})
	let result = (id: string, output = ''): HistoryRecord => ({
		type: 'user',
		n: ++n,
		ts,
		blocks: [{ type: 'tool_result', id, output }],
	})
	let records = [
		user('first'),
		call('a'),
		result('a', 'y'.repeat(100_000)),
		call('b'),
		call('c'),
		result('b'),
		result('c'),
		user('second'),
	]
	let seen = n
	records.push({ type: 'notice', n: ++n, ts, text: 'late' })
	// Requests 1 and 8; work from call b's round on (4-7), never result a
	// without its call; the late record 9.
	expect(compact.kept('s', records, seen)).toEqual([1, 4, 5, 6, 7, 8, 9])
})

test('a summary request without older messages stays valid in a one-prompt tool loop', () => {
	let call = (id: string): Message => ({
		role: 'assistant',
		blocks: [{ type: 'tool_call', id, name: 'bash', input: {} }],
	})
	let result = (id: string): Message => ({ role: 'user', blocks: [{ type: 'tool_result', id, output: '' }] })
	let messages: Message[] = [
		{ role: 'user', blocks: [{ type: 'text', text: 'go' }] },
		call('a'),
		result('a'),
		call('b'),
		result('b'),
	]
	for (let [drop, length] of [
		[1, 5],
		[2, 3],
		[4, 1],
	]) {
		let out = compact.request(messages, 'SUMMARIZE', drop!)
		expect(out.length).toBe(length!)
		expect(out[0]!.role).toBe('user')
		expect(out[0]!.blocks.some((b) => b.type === 'tool_result')).toBe(false)
	}
	expect(() => compact.request(messages, 'SUMMARIZE', 5)).toThrow('too long')
})

describe('a prompt too long (task mq)', () => {
	const refusal = { type: 'error' as const, message: 'prompt is too long: 250000 tokens > 200000 maximum', status: 400 }

	test('the retry keeps the new prompt and image verbatim, also after restart', async () => {
		let c = client()
		let id = created(c)
		await ask(c, id, 'old context')
		let png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('IHDR-image')]).toString('base64')
		c.conn.send({ type: 'attach', sessionId: id, mediaType: 'image/png', data: png, id: 'picture' })
		let marker = c.of('attached').at(-1).marker
		c.conn.send({ type: 'submit', sessionId: id, text: `new question ${marker}` })
		await until(() => calls.length === 2)
		calls[1]!.push({ ...refusal })
		await summarize(2)
		await until(() => calls.length === 4)
		let messages = calls[3]!.input.messages
		expect(messages[0].blocks[0].text).toContain('Findings and next action.')
		expect(messages.at(-1).blocks).toMatchObject([
			{ type: 'text', text: expect.stringContaining('new question') },
			{ type: 'image', mediaType: 'image/png' },
		])
		expect(messages.at(-1).blocks[1].blob).toBe(c.of('attached').at(-1).blob)
		restartHost()
		history.open(id)
		expect(await historyInput.messages(id)).toEqual(messages)
	})

	test('a too-long summary request drops older messages; a second refusal fails the turn', async () => {
		let c = client()
		let id = created(c)
		await ask(c, id, 'p1')
		c.conn.send({ type: 'submit', sessionId: id, text: 'p2' })
		await until(() => calls.length === 2)
		calls[1]!.push({ ...refusal })
		await until(() => isSummaryCall(calls[2]))
		calls[2]!.push({ ...refusal })
		let call = await summarize(3)
		expect(call.input.messages[0]).toMatchObject({ role: 'user', blocks: [{ text: '[Older messages omitted.]' }] })
		await until(() => calls.length === 5)
		expect(calls[4]!.input.messages[0].blocks[0].text).toContain('Findings and next action.')
		calls[4]!.push({ ...refusal })
		await until(() => c.of('turn-end').length === 2)
		expect(c.of('turn-end').at(-1)).toMatchObject({
			status: 'error',
			error: expect.stringContaining('prompt is too long'),
		})
		expect(calls.length).toBe(5)
	})

	test('too long is recognized by provider wording and status', () => {
		expect(
			compact.tooLong({
				type: 'error',
				message: 'x',
				body: '{"error":{"code":"context_length_exceeded"}}',
				status: 400,
			}),
		).toBe(true)
		expect(compact.tooLong({ type: 'error', message: 'request too large', status: 413 })).toBe(true)
		expect(compact.tooLong({ type: 'error', message: 'HTTP 413 from anthropic', status: 413 })).toBe(true)
		expect(compact.tooLong({ type: 'error', message: 'request too large', status: 500 })).toBe(false)
		expect(compact.tooLong({ type: 'error', message: 'invalid tool schema', status: 400 })).toBe(false)
	})

	test('bare HTTP 413 escalates: prunes consumed images first, then compresses, then compacts once, then fails', async () => {
		let c = client()
		let id = created(c)
		let png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('IHDR-image')]).toString('base64')
		c.conn.send({ type: 'attach', sessionId: id, mediaType: 'image/png', data: png, id: 'old-pic' })
		let oldMarker = c.of('attached').at(-1).marker
		await ask(c, id, `first ${oldMarker}`)

		c.conn.send({ type: 'attach', sessionId: id, mediaType: 'image/png', data: png, id: 'new-pic' })
		let newMarker = c.of('attached').at(-1).marker
		c.conn.send({ type: 'submit', sessionId: id, text: `second ${newMarker}` })
		await until(() => calls.length === 2)

		let err413 = { type: 'error' as const, message: 'HTTP 413 from anthropic', status: 413 }
		// 1st 413: prunes consumed old image losslessly without compacting.
		calls[1]!.push({ ...err413 })
		await until(() => calls.length === 3)
		expect(JSON.stringify(calls[2]!.input.messages)).toContain('[pruned image;')
		expect(isSummaryCall(calls[2])).toBe(false)

		// 2nd & 3rd 413: compresses active images on the wire (2 steps), still without compacting.
		calls[2]!.push({ ...err413 })
		await until(() => calls.length === 4)
		expect(isSummaryCall(calls[3])).toBe(false)
		calls[3]!.push({ ...err413 })
		await until(() => calls.length === 5)
		expect(isSummaryCall(calls[4])).toBe(false)

		// 4th 413: falls back to one-time compact.
		calls[4]!.push({ ...err413 })
		await summarize(5)
		await until(() => calls.length === 7)
		expect(calls[6]!.input.messages[0].blocks[0].text).toContain('Findings and next action.')

		// 5th 413: stops escalating and fails loudly with the complete error.
		calls[6]!.push({ ...err413 })
		await until(() => c.of('turn-end').length === 2)
		expect(c.of('turn-end').at(-1)).toMatchObject({ status: 'error', error: 'HTTP 413 from anthropic' })
		expect(calls.length).toBe(7)
	})
})
