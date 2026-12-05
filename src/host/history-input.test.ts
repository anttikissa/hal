// Provider input rebuilt from history (history-input.ts): messages and
// single-round turns.
import { expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import type { Message } from '../common/blocks.ts'
import { history } from './history.ts'
import { historyInput } from './history-input.ts'
import { anthropic } from './anthropic.ts'
import { clients } from './clients.ts'
import { compact } from './compact.ts'
import { liveFiles } from './live-file.ts'
import { replay } from '../common/replay.ts'
import { sessions } from './sessions.ts'
import { busy } from './busy.ts'
import { drain, fakeStream, newSession, useHistory } from './history-fixture.test.ts'

useHistory()

test('a prompt after a failed turn is its own message, told of the failure', async () => {
	let id = newSession()
	let sent = fakeStream((input) =>
		input.messages.length === 1
			? [{ type: 'error', message: 'HTTP 400 from fake', status: 400 }]
			: [{ type: 'done', reason: 'end' }],
	)
	history.submit(id, 'Say just the word pong')
	await drain(historyInput.turn(id))
	history.submit(id, 'k')
	await drain(historyInput.turn(id))
	expect(sent[1]).toEqual([
		{
			role: 'user',
			blocks: [{ type: 'text', text: expect.stringMatching(/^\[[\d -]+:\d\d[^\]\n]*\]\nSay just the word pong$/) }],
		},
		{
			role: 'user',
			blocks: [{ type: 'text', text: expect.stringContaining('The turn failed with an error: HTTP 400 from fake') }],
		},
		{ role: 'user', blocks: [{ type: 'text', text: expect.stringMatching(/^\[[\d -]+:\d\d[^\]\n]*\]\nk$/) }] },
	])
})

test('thinking signatures live in blobs and replay exactly, rebuilt from disk alone', async () => {
	let id = newSession()
	let signature = `{"type":"reasoning","id":"rs_1","encrypted_content":"gAAA\\u0000'\`\${x}"}\n\t\\ ä😀 ${'z'.repeat(5000)}`
	let sent = fakeStream((input) =>
		input.messages.length === 1
			? [
					{ type: 'thinking', text: 'why' },
					{ type: 'signature', value: signature },
					{ type: 'text', text: 'ok' },
					{ type: 'done', reason: 'end' },
				]
			: [{ type: 'done', reason: 'end' }],
	)
	history.submit(id, 'q1')
	await drain(historyInput.turn(id))
	// Every record is one line, and the signature is not among them.
	let lines = readFileSync(history.file(id), 'utf8').trimEnd().split('\n')
	expect(lines).toHaveLength(4)
	expect(lines.join('\n')).not.toContain('zzzz')
	sessions.closeAll()
	await history.open(id)
	history.submit(id, 'q2')
	await drain(historyInput.turn(id))
	expect(sent[1]![1]).toEqual({
		role: 'assistant',
		blocks: [
			{ type: 'thinking', text: 'why', signature, provider: 'fake' },
			{ type: 'text', text: 'ok' },
		],
	})
})

test('a failed turn stores the provider body with the message, never just a headline', async () => {
	let id = newSession()
	fakeStream(() => [{ type: 'error', message: 'Invalid JSON input', body: '{"command": "ls' }])
	history.submit(id, 'go')
	await drain(historyInput.turn(id))
	expect(history.readSync(id).at(-1)).toMatchObject({
		type: 'turn_end',
		status: 'error',
		error: 'Invalid JSON input\n{"command": "ls',
	})
})

test('a host notice reaches the next request once and never starts a turn', async () => {
	let id = newSession()
	history.append(id, { type: 'notice', text: 'Hal restarted.' })
	expect(busy.list()).not.toContain(id)
	let first = JSON.stringify(await historyInput.messages(id))
	expect(first).toContain('Hal restarted.')
	expect(busy.list()).not.toContain(id)
	expect(JSON.stringify(await historyInput.messages(id))).toBe(first)
})

test('returning to a model marks its last input end beyond the lookback', async () => {
	let id = newSession()
	let opus = 'anthropic/claude-opus-5-5'
	history.append(id, { type: 'user', blocks: [{ type: 'text', text: 'first question' }] })
	let answer = history.append(id, { type: 'assistant', block: { type: 'text', text: 'answer' } })
	history.append(id, { type: 'round', usage: { input: 1 }, model: opus, block: answer.n })
	history.append(id, { type: 'user', blocks: [{ type: 'text', text: 'ask another model' }] })
	for (let i = 0; i < 15; i++) {
		history.append(id, {
			type: 'assistant',
			block: { type: 'tool_call', id: `c${i}`, name: 'bash', input: { command: 'ls' } },
		})
		history.append(id, { type: 'user', blocks: [{ type: 'tool_result', id: `c${i}`, output: 'x' }] })
		history.append(id, { type: 'round', usage: { input: 1 }, model: 'openai/gpt-6-astra' })
	}
	history.append(id, { type: 'user', blocks: [{ type: 'text', text: 'back' }] })
	let marked = (messages: Message[]) =>
		anthropic
			.toMessages({ model: 'claude-opus-5-5', messages })
			.flatMap((m) => m.content)
			.filter((b: any) => b.cache_control)
			.map((b: any) => b.text ?? b.type)
	expect(marked(await historyInput.messages(id, { model: opus }))).toEqual([
		expect.stringContaining('first question'),
		expect.stringContaining('back'),
	])
	// Once this model has the latest round, the newest marker reaches it.
	history.append(id, { type: 'round', usage: { input: 1 }, model: opus })
	expect(marked(await historyInput.messages(id, { model: opus }))).toEqual([expect.stringContaining('back')])
})

test('session timezone localizes new headers and materialized notices and stays frozen across zone switches and restarts', async () => {
	let id = newSession()
	let meta = sessions.open(id)
	meta.timezone = 'Europe/Helsinki'
	liveFiles.save(meta)
	history.append(id, { type: 'user', blocks: [{ type: 'text', text: 'first' }], ts: '2026-12-05T21:55:00.000Z' })
	history.append(id, {
		type: 'turn_end',
		status: 'error',
		error: 'boom',
		usage: {},
		ts: '2026-12-05T22:05:00.123Z',
	})
	history.append(id, { type: 'notice', text: 'Heads up', ts: '2026-12-05T22:06:00.456Z' })
	let before = await historyInput.messages(id)
	expect(before[0]!.blocks).toEqual([{ type: 'text', text: '[2026-12-05 23:55 u1]\nfirst' }])
	let noticeText = (before[1]!.blocks[0] as { text: string }).text
	expect(noticeText).toContain(
		'<hal-note>2026-12-06T00:05:00.123+02:00\nThe turn failed with an error: boom</hal-note>',
	)
	expect(noticeText).toContain('<hal-note>2026-12-06T00:06:00.456+02:00\nHeads up</hal-note>')

	// Switching client timezone leaves earlier headers and materialized notices byte-identical.
	meta.timezone = 'America/New_York'
	liveFiles.save(meta)
	history.append(id, { type: 'user', blocks: [{ type: 'text', text: 'second' }], ts: '2026-12-05T22:30:00.000Z' })
	let after = await historyInput.messages(id)
	expect(after.slice(0, before.length)).toEqual(before)
	expect(after.at(-1)!.blocks).toEqual([{ type: 'text', text: '[17:30 u6]\nsecond' }])

	// Reopening from disk after a host restart replays identically without live clients.
	clients.reset()
	history.state.cache.delete(id)
	expect(replay.toMessages(history.readSync(id))).toEqual(after)
})

test('compact freezes pending notices in the session timezone', async () => {
	let id = newSession()
	let meta = sessions.open(id)
	meta.timezone = 'Europe/Helsinki'
	liveFiles.save(meta)
	history.append(id, { type: 'user', blocks: [{ type: 'text', text: 'work' }], ts: '2026-12-05T07:00:00.000Z' })
	history.append(id, { type: 'assistant', block: { type: 'text', text: 'done' }, ts: '2026-12-05T07:01:00.000Z' })
	history.append(id, { type: 'turn_end', status: 'completed', usage: {}, ts: '2026-12-05T07:01:01.000Z' })
	history.append(id, { type: 'notice', text: 'Pending fact', ts: '2026-12-05T07:05:00.250Z' })
	let orig = compact.summarize
	compact.summarize = async () => 'Summary body'
	try {
		await compact.run(id)
	} finally {
		compact.summarize = orig
	}
	let frozen = history.readSync(id).findLast((r) => r.type === 'user' && r.notices?.length)
	expect(frozen?.type === 'user' ? frozen.notices?.[0]?.text : '').toBe(
		'<hal-note>2026-12-05T09:05:00.250+02:00\nPending fact</hal-note>',
	)
})
