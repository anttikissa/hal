import { expect, test } from 'bun:test'
import { connection } from '../common/connection.ts'
import type { Event } from '../common/protocol.ts'
import { print } from './print.ts'

async function harness(
	job: Parameters<typeof print.run>[0],
	check: (h: {
		run: ReturnType<typeof print.run>
		sent: any[]
		out: string[]
		err: string[]
		event(e: Event): void
	}) => Promise<void>,
) {
	let send = connection.send
	let sent: any[] = [],
		out: string[] = [],
		err: string[] = []
	connection.send = (c) => {
		sent.push(c)
	}
	try {
		let run = print.run(job, { out: (s) => out.push(s), err: (s) => err.push(s) })
		await check({ run, sent, out, err, event: run.onEvent })
	} finally {
		connection.send = send
	}
}

const tabs: Event = {
	type: 'tabs',
	tabs: [{ id: '07-bah', name: 'target', cwd: '/tmp', model: 'test', state: { type: 'idle' } }],
}

test('print creates an autoclosing tab and returns a question with exit 3', async () => {
	await harness({ prompt: 'task', cwd: '/tmp' }, async ({ run, sent, event, out }) => {
		run.begin()
		expect(sent[0]).toMatchObject({ autoclose: true, interactive: false })
		event({ type: 'ack', id: sent[0].id, tab: '07-bah' })
		event({ type: 'snapshot', sessionId: '07-bah', snapshot: { meta: { model: 'anthropic/claude-opus-5-5' } } as any })
		let prompt = sent.find((s) => s.type === 'submit')
		event({ type: 'turn-start', sessionId: '07-bah', provider: 'test', command: prompt.id })
		event({
			type: 'stream',
			sessionId: '07-bah',
			event: { type: 'text', text: 'Need input.\n<question>Which file?</question>' },
		})
		event({ type: 'turn-end', sessionId: '07-bah', status: 'completed' })
		expect(await run.done).toBe(3)
		expect(out.join('')).toBe('Need input.\nWhich file?\n')
	})
})

test('print withholds the prompt if an older host ignores --tools', async () => {
	await harness({ prompt: 'task', cwd: '/tmp', tools: [], model: 'fake/m1' }, async ({ run, sent, event }) => {
		run.begin()
		event({ type: 'ack', id: sent[0].id, tab: '07-bah' })
		event({ type: 'snapshot', sessionId: '07-bah', snapshot: { meta: { model: 'fake/m1' } } as any })
		expect(await run.done).toBe(2)
		expect(sent.some((s) => s.type === 'submit')).toBe(false)
	})
})

// Invariant (bug fix): without a default model, hal -p exits instead of
// waiting forever on the intro's question.
test('print refuses a new tab running the intro', async () => {
	await harness({ prompt: 'task', cwd: '/tmp' }, async ({ run, sent, event }) => {
		run.begin()
		event({ type: 'ack', id: sent[0].id, tab: '07-bah' })
		event({ type: 'snapshot', sessionId: '07-bah', snapshot: { meta: { model: 'hal/intro' } } as any })
		expect(await run.done).toBe(2)
		expect(sent.some((s) => s.type === 'submit')).toBe(false)
	})
})

// Invariant (bug fix): a turn blocked on a broken login fails hal -p
// with the full error instead of waiting for a login nobody does.
test('print fails with the error when its turn blocks on login', async () => {
	await harness({ prompt: 'task', cwd: '/tmp' }, async ({ run, sent, event, err }) => {
		run.begin()
		event({ type: 'ack', id: sent[0].id, tab: '07-bah' })
		event({ type: 'snapshot', sessionId: '07-bah', snapshot: { meta: { model: 'anthropic/claude-opus-5-5' } } as any })
		let prompt = sent.find((s) => s.type === 'submit')
		event({ type: 'turn-start', sessionId: '07-bah', provider: 'test', command: prompt.id })
		event({ type: 'output', sessionId: '07-bah', text: 'm: auth.ason: no apiKey', error: true } as Event)
		event({ type: 'state', sessionId: '07-bah', state: { type: 'blocked', reason: 'log in: no apiKey' } })
		expect(await run.done).toBe(1)
		expect(err).toEqual(['hal: m: auth.ason: no apiKey\n'])
		expect(sent.at(-1)).toMatchObject({ type: 'tab-close', sessionId: '07-bah' })
	})
})

// Invariant (bug fix): hal -p sends its prompt after /model even when
// /model prints nothing, and not after a /model error.
test('print submits after a silent /model and fails on its error', async () => {
	for (let error of [false, true]) {
		await harness({ prompt: 'task', cwd: '/tmp', model: 'anthropic/claude-opus-5-5' }, async ({ run, sent, event }) => {
			run.begin()
			event({ type: 'ack', id: sent[0].id, tab: '07-bah' })
			let model = sent.find((s) => s.type === 'submit')
			expect(model.interactive).toBe(false)
			event({ type: 'ack', id: model.id })
			if (error) event({ type: 'output', sessionId: '07-bah', text: 'no such model', error: true } as Event)
			let probe = sent.at(-1)
			event({ type: 'ack', id: probe.id })
			let prompt = sent.find((s) => s.type === 'submit' && s.text === 'task')
			if (error) return (expect(await run.done).toBe(1), expect(prompt).toBeUndefined())
			event({ type: 'turn-start', sessionId: '07-bah', provider: 'test', command: prompt.id })
			event({ type: 'turn-end', sessionId: '07-bah', status: 'completed' })
			expect(await run.done).toBe(0)
		})
	}
})

test('print queues a user prompt and ignores the preceding turn', async () => {
	await harness(
		{ prompt: 'answer', cwd: '/tmp', session: '1', delivery: 'queue' },
		async ({ run, sent, event, out }) => {
			event(tabs)
			run.begin()
			expect(sent[0]).toMatchObject({ type: 'open', sessionId: '07-bah' })
			event({ type: 'snapshot', sessionId: '07-bah', snapshot: {} as any })
			let prompt = sent[1]
			expect(prompt).toMatchObject({ type: 'submit', text: 'answer', delivery: 'queue', interactive: false })
			expect(prompt.from).toBeUndefined()
			event({ type: 'inbox', sessionId: '07-bah', inbox: [{ id: prompt.id, text: 'answer' }] })
			event({ type: 'stream', sessionId: '07-bah', event: { type: 'text', text: 'unrelated' } })
			event({ type: 'turn-end', sessionId: '07-bah', status: 'completed' })
			expect(out).toEqual([])
			// Batched delivery need not carry this prompt's command id.
			event({ type: 'inbox', sessionId: '07-bah', inbox: [] })
			event({ type: 'turn-start', sessionId: '07-bah', provider: 'test', inbox: [prompt.id, 'another-message'] })
			event({ type: 'stream', sessionId: '07-bah', event: { type: 'text', text: '<summary>Done</summary>' } })
			event({ type: 'turn-end', sessionId: '07-bah', status: 'completed' })
			expect(await run.done).toBe(0)
			expect(out).toEqual(['Done\n'])
		},
	)
})

test('print waits for asynchronous tabs, defaults to soft-steer, and rejects unknown targets', async () => {
	await harness({ prompt: 'answer', cwd: '/tmp', session: '07-bah' }, async ({ run, sent, event }) => {
		run.begin()
		expect(sent).toEqual([])
		event(tabs)
		event({ type: 'snapshot', sessionId: '07-bah', snapshot: {} as any })
		expect(sent[1].delivery).toBe('soft-steer')
		event({ type: 'rejected', id: sent[1].id, command: 'submit', reason: 'failed' })
		expect(await run.done).toBe(1)
	})
	await harness({ prompt: 'answer', cwd: '/tmp', session: '99' }, async ({ run, event, err }) => {
		run.begin()
		event(tabs)
		expect(await run.done).toBe(2)
		expect(err).toEqual(['hal: no session 99\n'])
	})
})

test('remote print resolves cwd from remote home, expands ~, and keeps absolute -d', async () => {
	await harness({ prompt: 'hi' }, async ({ run, sent, event }) => {
		run.begin()
		expect(sent).toEqual([])
		event({ type: 'home', path: '/Users/alice' })
		expect(sent[0]).toMatchObject({ type: 'tab-new', cwd: '/Users/alice' })
	})
	await harness({ prompt: 'hi', dir: '~/work/app' }, async ({ run, sent, event }) => {
		event({ type: 'home', path: '/Users/alice' })
		run.begin()
		expect(sent[0]).toMatchObject({ type: 'tab-new', cwd: '/Users/alice/work/app', trust: true })
	})
	await harness({ prompt: 'hi', dir: '/opt/proj' }, async ({ run, sent }) => {
		run.begin()
		expect(sent[0]).toMatchObject({ type: 'tab-new', cwd: '/opt/proj', trust: true })
	})
	await harness({ prompt: 'hi' }, async ({ run, sent, event }) => {
		run.begin()
		event(tabs)
		expect(sent[0]).toMatchObject({ type: 'tab-new', cwd: '/tmp' })
	})
})

test('print recovers a completed or in-progress turn from a reconnect snapshot', async () => {
	// Completed while disconnected: snapshot carries the prompt, reply and turn_end.
	await harness({ prompt: 'build', cwd: '/tmp' }, async ({ run, sent, event, out }) => {
		run.begin()
		event({ type: 'ack', id: sent[0].id, tab: '07-bah' })
		event({ type: 'snapshot', sessionId: '07-bah', snapshot: { meta: { model: 'fake/m1' } } as any })
		let prompt = sent.find((s) => s.type === 'submit')
		event({
			type: 'snapshot',
			sessionId: '07-bah',
			snapshot: {
				meta: { model: 'fake/m1' },
				state: { type: 'idle' },
				history: [
					{ type: 'user', blocks: [{ type: 'text', text: 'build' }], command: prompt.id, ts: '' },
					{ type: 'assistant', block: { type: 'text', text: 'planning' }, ts: '' },
					{ type: 'assistant', block: { type: 'tool_call', id: 'c1', name: 'bash', input: {} }, ts: '' },
					{ type: 'assistant', block: { type: 'text', text: 'Built ok.' }, ts: '' },
					{ type: 'turn_end', status: 'completed', usage: { input: 0, output: 0 }, ts: '' },
				],
			} as any,
		})
		expect(await run.done).toBe(0)
		expect(out).toEqual(['Built ok.\n'])
	})

	// Still streaming on reconnect: snapshot restores live text and later deltas append cleanly.
	await harness({ prompt: 'build', cwd: '/tmp' }, async ({ run, sent, event, out }) => {
		run.begin()
		event({ type: 'ack', id: sent[0].id, tab: '07-bah' })
		event({ type: 'snapshot', sessionId: '07-bah', snapshot: { meta: { model: 'fake/m1' } } as any })
		let prompt = sent.find((s) => s.type === 'submit')
		event({
			type: 'snapshot',
			sessionId: '07-bah',
			snapshot: {
				meta: { model: 'fake/m1' },
				state: { type: 'running', phase: 'streaming' },
				history: [{ type: 'user', blocks: [{ type: 'text', text: 'build' }], command: prompt.id, ts: '' }],
				turn: { provider: 'test', blocks: [{ type: 'text', text: 'Hello ' }], usage: { input: 0, output: 0 } },
			} as any,
		})
		event({ type: 'stream', sessionId: '07-bah', event: { type: 'text', text: 'world' } })
		event({ type: 'turn-end', sessionId: '07-bah', status: 'completed' })
		expect(await run.done).toBe(0)
		expect(out).toEqual(['Hello world\n'])
	})
})
