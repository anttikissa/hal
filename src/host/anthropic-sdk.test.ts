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
				return new Response(
					sse([
						[
							'message_start',
							{
								type: 'message_start',
								message: {
									id: `msg_${turn}`,
									type: 'message',
									role: 'assistant',
									model: body.model,
									content: [],
									stop_reason: null,
									usage: { input_tokens: 20, output_tokens: 1 },
								},
							},
						],
						[
							'content_block_start',
							{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
						],
						[
							'content_block_delta',
							{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
						],
						['content_block_stop', { type: 'content_block_stop', index: 0 }],
						[
							'message_delta',
							{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } },
						],
						['message_stop', { type: 'message_stop' }],
					]),
					{ headers: { 'content-type': 'text/event-stream' } },
				)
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
				return new Response(
					sse([
						[
							'message_start',
							{
								type: 'message_start',
								message: {
									id: 'msg_ok',
									type: 'message',
									role: 'assistant',
									model: 'claude-opus-5-5',
									content: [],
									stop_reason: null,
									usage: { input_tokens: 5, output_tokens: 1 },
								},
							},
						],
						[
							'content_block_start',
							{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
						],
						[
							'content_block_delta',
							{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'From second account' } },
						],
						['content_block_stop', { type: 'content_block_stop', index: 0 }],
						[
							'message_delta',
							{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
						],
						['message_stop', { type: 'message_stop' }],
					]),
					{ headers: { 'content-type': 'text/event-stream' } },
				)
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
				return new Response(
					sse([
						[
							'message_start',
							{
								type: 'message_start',
								message: {
									id: 'msg_steer',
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
							{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
						],
						[
							'content_block_delta',
							{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Handled steer.' } },
						],
						['content_block_stop', { type: 'content_block_stop', index: 0 }],
						[
							'message_delta',
							{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
						],
						['message_stop', { type: 'message_stop' }],
					]),
					{ headers: { 'content-type': 'text/event-stream' } },
				)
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
})
