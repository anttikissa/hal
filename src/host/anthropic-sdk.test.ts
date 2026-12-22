// Claude Agent SDK transport through provider.stream: real SDK + bundled
// claude CLI against a local fake Anthropic Messages SSE server (no
// network, no real credentials). Covers parallel Hal tool calls, warm
// process reuse, SessionStore re-seeding on rewrite/restart/steering,
// rate-limit usage observation, and 429 account rotation.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Message, StreamEvent } from '../common/blocks.ts'
import { anthropicSdk } from './anthropic-sdk.ts'
import { auth } from './auth.ts'
import { limits } from './limits.ts'
import { login } from './login.ts'
import { nativeTool } from './native-tool.ts'
import { paths } from './paths.ts'
import { provider } from './provider.ts'
import { providers } from './providers.ts'
import { usage } from './usage.ts'

function addSdkAccount(name: string): void {
	paths.init()
	mkdirSync(paths.claudeSdkDir(name), { recursive: true, mode: 0o700 })
	login.save({ claudeSdk: name }, 'anthropic')
}

function sse(events: [string, unknown][]): string {
	return events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('')
}

function textSse(id: string, model: string, text: string): Response {
	return new Response(
		sse([
			[
				'message_start',
				{
					type: 'message_start',
					message: {
						id,
						type: 'message',
						role: 'assistant',
						model,
						content: [],
						stop_reason: null,
						usage: { input_tokens: 15, output_tokens: 1 },
					},
				},
			],
			['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
			['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
			['content_block_stop', { type: 'content_block_stop', index: 0 }],
			['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 6 } }],
			['message_stop', { type: 'message_stop' }],
		]),
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

async function collect(gen: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
	let out: StreamEvent[] = []
	for await (let ev of gen) out.push(ev)
	return out
}

let home = ''
let server: ReturnType<typeof Bun.serve> | null = null
const origExtraEnv = anthropicSdk.extraEnv

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), 'hal-anthropic-sdk-test-'))
	paths.state.home = home
	auth.close()
	limits.close()
	usage.close()
	providers.init()
})

afterEach(() => {
	anthropicSdk.stopAll()
	anthropicSdk.extraEnv = origExtraEnv
	server?.stop(true)
	server = null
	auth.close()
	limits.close()
	usage.close()
	paths.state.home = undefined
	rmSync(home, { recursive: true, force: true })
})

describe('anthropic-sdk transport', () => {
	test('restoring history keeps the selected login and a rejected sole account blocks without retry', async () => {
		addSdkAccount('personal')
		let load = anthropicSdk.loadSdk
		let storage: string | undefined
		anthropicSdk.loadSdk = async () =>
			({
				async *query({ options }: any) {
					if (options.resume) storage = options.env.CLAUDE_SECURESTORAGE_CONFIG_DIR
					yield { type: 'result', is_error: true, api_error: 'no_credential', result: 'Not logged in' }
				},
			}) as any
		try {
			let messages: Message[] = [
				{ role: 'assistant', blocks: [{ type: 'text', text: 'Welcome' }] },
				{ role: 'user', blocks: [{ type: 'text', text: 'Hello' }] },
			]
			let events = await collect(provider.stream('anthropic/claude-opus-5-5', { messages }))
			expect(storage).toBe(paths.claudeSdkDir('personal'))
			let error = events.find((e) => e.type === 'error')
			expect(error?.failure).toBe('auth')
			expect(error?.message).toContain('/login claude personal')
			expect(error?.body).toContain('no_credential')
			expect(error?.retryAt).toBeUndefined()
		} finally {
			anthropicSdk.loadSdk = load
		}
	})

	test("a 5-hour limit reply limits the account by its status, whatever the message's wording", async () => {
		addSdkAccount('personal')
		let load = anthropicSdk.loadSdk
		anthropicSdk.loadSdk = async () =>
			({
				async *query() {
					yield {
						type: 'result',
						is_error: true,
						api_error_status: 429,
						api_error: 'usage_limit_reached',
						result: "You've hit your 5-hour limit · resets 5:40am (UTC) · out of usage credits",
					}
				},
			}) as any
		try {
			let messages: Message[] = [{ role: 'user', blocks: [{ type: 'text', text: 'Hello' }] }]
			let events = await collect(provider.stream('anthropic/claude-opus-5-5', { messages }))
			let error = events.find((e) => e.type === 'error')
			expect(error).toMatchObject({ failure: 'limited', limited: { account: 'personal' } })
		} finally {
			anthropicSdk.loadSdk = load
		}
	})

	test('streams parallel Hal tool calls, reuses the live process across rounds and turns, and re-seeds on history rewrite', async () => {
		let seenBodies: any[] = []
		let turn = 0
		server = Bun.serve({
			port: 0,
			async fetch(req) {
				let url = new URL(req.url)
				let body = await req.json().catch(() => ({}))
				if (!url.pathname.endsWith('/messages'))
					return new Response('{}', { headers: { 'content-type': 'application/json' } })
				seenBodies.push(body)
				turn++
				if (turn === 1) {
					return new Response(
						sse([
							[
								'message_start',
								{
									type: 'message_start',
									message: {
										id: 'msg_1',
										type: 'message',
										role: 'assistant',
										model: body.model,
										content: [],
										stop_reason: null,
										usage: { input_tokens: 12, cache_read_input_tokens: 100, output_tokens: 1 },
									},
								},
							],
							[
								'content_block_start',
								{
									type: 'content_block_start',
									index: 0,
									content_block: { type: 'tool_use', id: 'toolu_1', name: 'mcp__hal__tool', input: {} },
								},
							],
							[
								'content_block_delta',
								{
									type: 'content_block_delta',
									index: 0,
									delta: { type: 'input_json_delta', partial_json: '{"cmd":"READ a.ts"}' },
								},
							],
							['content_block_stop', { type: 'content_block_stop', index: 0 }],
							[
								'content_block_start',
								{
									type: 'content_block_start',
									index: 1,
									content_block: { type: 'tool_use', id: 'toolu_2', name: 'mcp__hal__tool', input: {} },
								},
							],
							[
								'content_block_delta',
								{
									type: 'content_block_delta',
									index: 1,
									delta: { type: 'input_json_delta', partial_json: '{"cmd":"READ b.ts"}' },
								},
							],
							['content_block_stop', { type: 'content_block_stop', index: 1 }],
							[
								'message_delta',
								{ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 25 } },
							],
							['message_stop', { type: 'message_stop' }],
						]),
						{ headers: { 'content-type': 'text/event-stream' } },
					)
				}
				let reply = turn === 2 ? 'Read both files.' : turn === 3 ? 'Warm turn 2 reply.' : 'Rebased reply.'
				return textSse(`msg_${turn}`, body.model, reply)
			},
		})

		addSdkAccount('personal')
		anthropicSdk.extraEnv = () => ({
			ANTHROPIC_BASE_URL: `http://127.0.0.1:${server!.port}`,
			ANTHROPIC_API_KEY: 'sk-ant-test-fake',
		})

		let sessionId = '01-sdk-test'
		let tools = [nativeTool.def()]
		let system = 'You are Hal test prompt.'

		// Turn 1: user prompt + trailing <hal-note> user message -> two parallel mcp__hal__tool calls stripped back to 'tool'.
		let m1: Message[] = [
			{ role: 'user', blocks: [{ type: 'text', text: 'Read a.ts and b.ts' }] },
			{ role: 'user', blocks: [{ type: 'text', text: '<hal-note>Current session name: "SDK test".</hal-note>' }] },
		]
		let ev1 = await collect(provider.stream('anthropic/claude-opus-5-5', { sessionId, system, tools, messages: m1 }))
		let calls = ev1.filter((e) => e.type === 'tool_call')
		expect(calls).toEqual([
			{ type: 'tool_call', id: 'toolu_1', name: 'tool', input: { cmd: 'READ a.ts' } },
			{ type: 'tool_call', id: 'toolu_2', name: 'tool', input: { cmd: 'READ b.ts' } },
		])
		expect(ev1.at(-1)).toEqual({ type: 'done', reason: 'tool_use' })
		expect(ev1.some((e) => e.type === 'usage' && e.account === 'personal')).toBe(true)
		expect(seenBodies[0].tools).toHaveLength(1)
		expect(seenBodies[0].tools[0].name).toBe('mcp__hal__tool')

		let agentBefore = anthropicSdk.state.agents.get(sessionId)
		expect(agentBefore).toBeDefined()

		// Round 2: feed both tool results back -> same live agent process resolves MCP handlers.
		let m2: Message[] = [
			...m1,
			{
				role: 'assistant',
				blocks: [
					{ type: 'tool_call', id: 'toolu_1', name: 'tool', input: { cmd: 'READ a.ts' } },
					{ type: 'tool_call', id: 'toolu_2', name: 'tool', input: { cmd: 'READ b.ts' } },
				],
			},
			{
				role: 'user',
				blocks: [
					{ type: 'tool_result', id: 'toolu_1', output: 'alpha' },
					{ type: 'tool_result', id: 'toolu_2', output: 'beta' },
				],
			},
		]
		let ev2 = await collect(provider.stream('anthropic/claude-opus-5-5', { sessionId, system, tools, messages: m2 }))
		expect(anthropicSdk.state.agents.get(sessionId)).toBe(agentBefore)
		expect(seenBodies[1].tools).toEqual(seenBodies[0].tools)
		expect(
			ev2
				.filter((e) => e.type === 'text')
				.map((e) => e.text)
				.join(''),
		).toBe('Read both files.')
		expect(ev2.at(-1)).toEqual({ type: 'done', reason: 'end' })

		// Turn 2: follow-up user prompt + trailing <hal-note> user message -> still the exact same live process.
		let m3: Message[] = [
			...m2,
			{ role: 'assistant', blocks: [{ type: 'text', text: 'Read both files.' }] },
			{ role: 'user', blocks: [{ type: 'text', text: 'Now summarize.' }] },
			{ role: 'user', blocks: [{ type: 'text', text: '<hal-note>Current session name: "SDK test".</hal-note>' }] },
		]
		let ev3 = await collect(provider.stream('anthropic/claude-opus-5-5', { sessionId, system, tools, messages: m3 }))
		expect(anthropicSdk.state.agents.get(sessionId)).toBe(agentBefore)
		expect(JSON.stringify(seenBodies[2].messages.at(-1))).toContain('Now summarize.')
		expect(JSON.stringify(seenBodies[2].messages.at(-1))).toContain('Current session name')
		expect(
			ev3
				.filter((e) => e.type === 'text')
				.map((e) => e.text)
				.join(''),
		).toBe('Warm turn 2 reply.')

		// History rewrite (simulating /compact or /rebase): spawns a new process seeded via SessionStore.
		let compacted: Message[] = [
			{ role: 'user', blocks: [{ type: 'text', text: 'Compacted summary: read a.ts (alpha) and b.ts (beta).' }] },
			{ role: 'assistant', blocks: [{ type: 'text', text: 'Understood.' }] },
			{ role: 'user', blocks: [{ type: 'text', text: 'Continue after compact.' }] },
		]
		let ev4 = await collect(
			provider.stream('anthropic/claude-opus-5-5', { sessionId, system, tools, messages: compacted }),
		)
		expect(anthropicSdk.state.agents.get(sessionId)).not.toBe(agentBefore)
		expect(
			ev4
				.filter((e) => e.type === 'text')
				.map((e) => e.text)
				.join(''),
		).toBe('Rebased reply.')
		let nonSystem = seenBodies[3].messages.filter((m: any) => m.role !== 'system')
		expect(nonSystem.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user'])
		expect(JSON.stringify(nonSystem[0].content)).toContain('Compacted summary')
	}, 20_000)

	test('rotates to the second claude-sdk account when the first hits 429', async () => {
		let calls = 0
		server = Bun.serve({
			port: 0,
			async fetch(req) {
				let url = new URL(req.url)
				if (!url.pathname.endsWith('/messages'))
					return new Response('{}', { headers: { 'content-type': 'application/json' } })
				calls++
				if (calls === 1) {
					return new Response(
						JSON.stringify({
							type: 'error',
							error: { type: 'rate_limit_error', message: 'Rate limit exceeded (429)' },
						}),
						{ status: 429, headers: { 'content-type': 'application/json', 'retry-after': '120' } },
					)
				}
				return textSse('msg_ok', 'claude-opus-5-5', 'From second account')
			},
		})

		addSdkAccount('first')
		addSdkAccount('second')
		anthropicSdk.extraEnv = () => ({
			ANTHROPIC_BASE_URL: `http://127.0.0.1:${server!.port}`,
			ANTHROPIC_API_KEY: 'sk-ant-test-fake',
		})

		let sessionId = '02-rotate'
		let messages: Message[] = [{ role: 'user', blocks: [{ type: 'text', text: 'Hi' }] }]
		let errEvents = await collect(provider.stream('anthropic/claude-opus-5-5', { sessionId, system: 'Test', messages }))
		let err = errEvents.find((e) => e.type === 'error')
		expect(err?.type).toBe('error')
		expect(err?.status).toBe(429)
		expect(err?.message).toContain('first')

		// Next stream automatically picks 'second' because 'first' is now recorded as rate-limited.
		let okEvents = await collect(provider.stream('anthropic/claude-opus-5-5', { sessionId, system: 'Test', messages }))
		expect(
			okEvents
				.filter((e) => e.type === 'text')
				.map((e) => e.text)
				.join(''),
		).toBe('From second account')
		expect(okEvents.some((e) => e.type === 'usage' && e.account === 'second')).toBe(true)
	}, 20_000)

	test('preserves trailing tool_result and steering text when re-seeding via SessionStore', async () => {
		let seenMessages: any[] = []
		server = Bun.serve({
			port: 0,
			async fetch(req) {
				let url = new URL(req.url)
				let body = await req.json().catch(() => ({}))
				if (!url.pathname.endsWith('/messages'))
					return new Response('{}', { headers: { 'content-type': 'application/json' } })
				seenMessages = body.messages
				return textSse('msg_steer', body.model, 'Handled steer.')
			},
		})

		addSdkAccount('personal')
		anthropicSdk.extraEnv = () => ({
			ANTHROPIC_BASE_URL: `http://127.0.0.1:${server!.port}`,
			ANTHROPIC_API_KEY: 'sk-ant-test-fake',
		})

		let messages: Message[] = [
			{ role: 'user', blocks: [{ type: 'text', text: 'Check a.ts' }] },
			{
				role: 'assistant',
				blocks: [{ type: 'tool_call', id: 'toolu_prev', name: 'tool', input: { cmd: 'READ a.ts' } }],
			},
			{
				role: 'user',
				blocks: [
					{ type: 'tool_result', id: 'toolu_prev', output: 'real contents of a.ts' },
					{ type: 'text', text: 'Also check b.ts' },
				],
			},
		]
		let ev = await collect(
			provider.stream('anthropic/claude-opus-5-5', {
				sessionId: '03-steer',
				system: 'Test',
				tools: [nativeTool.def()],
				messages,
			}),
		)
		expect(
			ev
				.filter((e) => e.type === 'text')
				.map((e) => e.text)
				.join(''),
		).toBe('Handled steer.')
		let nonSystem = seenMessages.filter((m: any) => m.role !== 'system')
		let wireText = JSON.stringify(nonSystem)
		expect(wireText).toContain('real contents of a.ts')
		expect(wireText).toContain('Also check b.ts')
		expect(wireText).not.toContain('Tool call interrupted')
	}, 20_000)

	test('keeps live process across expanded multi-command tool calls and trailing hal-note with tool_result', async () => {
		let seenBodies: any[] = []
		let turn = 0
		server = Bun.serve({
			port: 0,
			async fetch(req) {
				let url = new URL(req.url)
				let body = await req.json().catch(() => ({}))
				if (!url.pathname.endsWith('/messages'))
					return new Response('{}', { headers: { 'content-type': 'application/json' } })
				seenBodies.push(body)
				turn++
				if (turn === 1) {
					return new Response(
						sse([
							[
								'message_start',
								{
									type: 'message_start',
									message: {
										id: 'msg_m1',
										type: 'message',
										role: 'assistant',
										model: body.model,
										content: [],
										stop_reason: null,
										usage: { input_tokens: 10, output_tokens: 1 },
									},
								},
							],
							[
								'content_block_start',
								{
									type: 'content_block_start',
									index: 0,
									content_block: { type: 'tool_use', id: 'toolu_multi', name: 'mcp__hal__tool', input: {} },
								},
							],
							[
								'content_block_delta',
								{
									type: 'content_block_delta',
									index: 0,
									delta: { type: 'input_json_delta', partial_json: '{"cmd":"READ a.ts\\nBASH echo hi"}' },
								},
							],
							['content_block_stop', { type: 'content_block_stop', index: 0 }],
							[
								'message_delta',
								{ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } },
							],
							['message_stop', { type: 'message_stop' }],
						]),
						{ headers: { 'content-type': 'text/event-stream' } },
					)
				}
				let reply = turn === 2 ? 'Handled expanded call and notice.' : 'Warm follow-up.'
				return textSse(`msg_m${turn}`, body.model, reply)
			},
		})

		addSdkAccount('personal')
		anthropicSdk.extraEnv = () => ({
			ANTHROPIC_BASE_URL: `http://127.0.0.1:${server!.port}`,
			ANTHROPIC_API_KEY: 'sk-ant-test-fake',
		})

		let sessionId = '04-expanded-and-note'
		let tools = [nativeTool.def()]
		let system = 'You are Hal test prompt.'
		let m1: Message[] = [{ role: 'user', blocks: [{ type: 'text', text: 'Run edit and bash' }] }]
		await collect(provider.stream('anthropic/claude-opus-5-5', { sessionId, system, tools, messages: m1 }))
		let agentBefore = anthropicSdk.state.agents.get(sessionId)
		expect(agentBefore).toBeDefined()

		// Hal expands multi-command `tool` calls into [toolu_multi, <uuid>] and may append a trailing <hal-note> user message.
		let m2: Message[] = [
			...m1,
			{
				role: 'assistant',
				blocks: [
					{ type: 'tool_call', id: 'toolu_multi', name: 'tool', input: { cmd: 'READ a.ts' } },
					{
						type: 'tool_call',
						id: 'c8f372d4-c2a5-4b41-8284-3d5ceda61020',
						name: 'tool',
						input: { cmd: 'BASH echo hi' },
					},
				],
			},
			{
				role: 'user',
				blocks: [
					{ type: 'tool_result', id: 'toolu_multi', output: 'first-out' },
					{ type: 'tool_result', id: 'c8f372d4-c2a5-4b41-8284-3d5ceda61020', output: 'second-out' },
				],
			},
			{
				role: 'user',
				blocks: [{ type: 'text', text: '<hal-note>Tool output notice.</hal-note>' }],
			},
		]
		let ev2 = await collect(provider.stream('anthropic/claude-opus-5-5', { sessionId, system, tools, messages: m2 }))
		expect(anthropicSdk.state.agents.get(sessionId)).toBe(agentBefore)
		expect(
			ev2
				.filter((e) => e.type === 'text')
				.map((e) => e.text)
				.join(''),
		).toBe('Handled expanded call and notice.')
		let lastWire = JSON.stringify(seenBodies[1].messages.at(-1))
		expect(lastWire).toContain('first-out')
		expect(lastWire).toContain('second-out')
		expect(lastWire).toContain('Tool output notice.')
		expect(seenBodies[1].tools).toEqual(seenBodies[0].tools)

		// Follow-up turn still stays on the exact same live process.
		let m3: Message[] = [
			...m2,
			{ role: 'assistant', blocks: [{ type: 'text', text: 'Handled expanded call and notice.' }] },
			{ role: 'user', blocks: [{ type: 'text', text: 'Continue.' }] },
		]
		let ev3 = await collect(provider.stream('anthropic/claude-opus-5-5', { sessionId, system, tools, messages: m3 }))
		expect(anthropicSdk.state.agents.get(sessionId)).toBe(agentBefore)
		expect(
			ev3
				.filter((e) => e.type === 'text')
				.map((e) => e.text)
				.join(''),
		).toBe('Warm follow-up.')
		expect(seenBodies).toHaveLength(3)
	}, 20_000)
})
