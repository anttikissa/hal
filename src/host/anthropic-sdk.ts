// Claude Agent SDK transport for per-account Claude Code login folders
// (task qh5). Keeps one long-lived `claude` process per active session,
// exposes Hal's native `tool` via in-process MCP, and re-seeds via
// SessionStore whenever history diverges (/compact, /rebase, restart,
// prompt change, or account switch).

import type { Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { StreamEvent, ToolResultBlock } from '../common/blocks.ts'
import { anthropicSdkSeed, type McpToolResult } from './anthropic-sdk-seed.ts'
import { anthropicSdkStream } from './anthropic-sdk-stream.ts'
import { loginClaudeSdk } from './login-claude-sdk.ts'
import type { HttpRequest, ProviderRequest, SseMessage } from './provider.ts'

type SdkModule = typeof import('@anthropic-ai/claude-agent-sdk')

type AsyncQueue<T> = {
	push: (item: T) => void
	end: () => void
	iterable: AsyncIterable<T>
}

type PendingSlot = {
	resolve?: (res: McpToolResult) => void
	reject?: (err: Error) => void
	result?: McpToolResult
}

type Agent = {
	sessionKey: string
	configDir: string
	account: string
	configKey: string
	sdkSessionId: string
	input: AsyncQueue<SDKUserMessage>
	query: Query
	iter: AsyncIterator<SDKMessage>
	// Tool use IDs emitted at the end of the previous round waiting for Hal results.
	expectedToolIds: string[]
	// Two-sided rendezvous between MCP tools/call and Hal's next round.
	pendingTools: Map<string, PendingSlot>
	// Messages sent BEFORE the last assistant reply (for exact prefix reuse check).
	userMsgCount: number
	userPrefixKey: string
	lastAssistantKey?: string
	stderr: string[]
	idleTimer?: ReturnType<typeof setTimeout>
	closed: boolean
}

function createQueue<T>(): AsyncQueue<T> {
	let items: T[] = []
	let wake: ((r: IteratorResult<T>) => void) | null = null
	let ended = false
	return {
		push(item: T) {
			if (ended) return
			if (wake) {
				let w = wake
				wake = null
				w({ value: item, done: false })
			} else items.push(item)
		},
		end() {
			if (ended) return
			ended = true
			if (wake) {
				let w = wake
				wake = null
				w({ value: undefined as any, done: true })
			}
		},
		iterable: {
			[Symbol.asyncIterator]() {
				return {
					next() {
						if (items.length) return Promise.resolve({ value: items.shift()!, done: false })
						if (ended) return Promise.resolve({ value: undefined as any, done: true })
						return new Promise<IteratorResult<T>>((resolve) => {
							wake = resolve
						})
					},
				}
			},
		},
	}
}

function closeAgent(agent: Agent): void {
	if (agent.closed) return
	agent.closed = true
	if (agent.idleTimer) {
		clearTimeout(agent.idleTimer)
		agent.idleTimer = undefined
	}
	if (anthropicSdk.state.agents.get(agent.sessionKey) === agent) anthropicSdk.state.agents.delete(agent.sessionKey)
	for (let slot of agent.pendingTools.values()) slot.reject?.(new Error('Claude Agent SDK session closed'))
	agent.pendingTools.clear()
	agent.expectedToolIds = []
	agent.input.end()
	try {
		agent.query.close()
	} catch {}
}

function armIdle(agent: Agent): void {
	if (agent.idleTimer) clearTimeout(agent.idleTimer)
	if (anthropicSdk.idleMs <= 0) return
	agent.idleTimer = setTimeout(() => {
		if (!agent.closed) closeAgent(agent)
	}, anthropicSdk.idleMs)
	agent.idleTimer.unref?.()
}

function stop(sessionId: string): void {
	let agent = anthropicSdk.state.agents.get(sessionId)
	if (agent) closeAgent(agent)
}

function stopAll(): void {
	for (let agent of anthropicSdk.state.agents.values()) closeAgent(agent)
}

function buildEnv(configDir: string): Record<string, string | undefined> {
	let extra = anthropicSdk.extraEnv()
	let env: Record<string, string | undefined> = {
		...process.env,
		CLAUDE_CONFIG_DIR: configDir,
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
		CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
		CLAUDE_CODE_MAX_RETRIES: '0',
		...extra,
	}
	// Never let an ambient API key hijack a claude-sdk subscription folder,
	// unless tests explicitly injected one through extraEnv().
	if (!extra.ANTHROPIC_API_KEY) delete env.ANTHROPIC_API_KEY
	return env
}

function canResumeTools(agent: Agent, req: ProviderRequest, configKey: string): ToolResultBlock[] | undefined {
	if (agent.closed || agent.configKey !== configKey || !agent.expectedToolIds.length) return undefined
	if (req.messages.length !== agent.userMsgCount + 2) return undefined
	if (anthropicSdkSeed.messagesKey(req.messages.slice(0, agent.userMsgCount)) !== agent.userPrefixKey) return undefined
	let assistant = req.messages[agent.userMsgCount]
	let last = req.messages[agent.userMsgCount + 1]
	if (assistant?.role !== 'assistant' || last?.role !== 'user') return undefined
	if (!last.blocks.length || last.blocks.some((b) => b.type !== 'tool_result')) return undefined
	let results = last.blocks as ToolResultBlock[]
	let got = new Set(results.map((r) => r.id))
	if (got.size !== agent.expectedToolIds.length) return undefined
	for (let id of agent.expectedToolIds) if (!got.has(id)) return undefined
	return results
}

function canContinueTurn(agent: Agent, req: ProviderRequest, configKey: string): boolean {
	if (agent.closed || agent.configKey !== configKey || agent.expectedToolIds.length > 0) return false
	if (req.messages.length !== agent.userMsgCount + 2) return false
	if (anthropicSdkSeed.messagesKey(req.messages.slice(0, agent.userMsgCount)) !== agent.userPrefixKey) return false
	if (anthropicSdkSeed.assistantMessageKey(req.messages[agent.userMsgCount]) !== agent.lastAssistantKey) return false
	let last = req.messages[agent.userMsgCount + 1]
	return last?.role === 'user' && last.blocks.every((b) => b.type !== 'tool_result')
}

async function startAgent(
	sessionKey: string,
	configDir: string,
	account: string,
	configKey: string,
	req: ProviderRequest,
): Promise<Agent> {
	let sdk = await anthropicSdk.loadSdk()
	let cwd = anthropicSdk.cwd(req)
	let seedId = crypto.randomUUID()
	let { entries, userContent } = anthropicSdkSeed.buildSeed(req, seedId, cwd)
	let input = createQueue<SDKUserMessage>()
	let pendingTools = new Map<string, PendingSlot>()
	let stderr: string[] = []
	let toolDefs = req.tools ?? []

	let mcpServer = toolDefs.length
		? anthropicSdkSeed.createHalMcpServer(sdk.createSdkMcpServer, toolDefs, (toolUseId) => {
				let key = toolUseId ?? `__ord_${pendingTools.size}`
				let existing = pendingTools.get(key)
				if (existing?.result) {
					pendingTools.delete(key)
					return Promise.resolve(existing.result)
				}
				return new Promise<McpToolResult>((resolve, reject) => {
					pendingTools.set(key, { resolve, reject })
				})
			})
		: undefined

	let options: Options = {
		model: req.model,
		cwd,
		systemPrompt: req.system ?? '',
		tools: [],
		...(mcpServer && {
			mcpServers: { [anthropicSdkSeed.MCP_SERVER]: mcpServer },
			allowedTools: toolDefs.map((t) => anthropicSdkSeed.toSdkToolName(t.name)),
		}),
		...anthropicSdkStream.mapEffort(req.model, req.effort),
		includePartialMessages: true,
		settingSources: [],
		pathToClaudeCodeExecutable: loginClaudeSdk.claudeBinary(),
		env: buildEnv(configDir),
		stderr(chunk: string) {
			if (stderr.length < 40) stderr.push(chunk)
		},
		...(entries.length
			? { resume: seedId, sessionStore: anthropicSdkSeed.createSeedStore(seedId, entries) }
			: { persistSession: false }),
	}

	input.push({
		type: 'user',
		session_id: entries.length ? seedId : '',
		parent_tool_use_id: null,
		message: { role: 'user', content: userContent as any },
	})

	let q = sdk.query({ prompt: input.iterable, options })
	let agent: Agent = {
		sessionKey,
		configDir,
		account,
		configKey,
		sdkSessionId: entries.length ? seedId : '',
		input,
		query: q,
		iter: q[Symbol.asyncIterator](),
		expectedToolIds: [],
		pendingTools,
		userMsgCount: req.messages.length,
		userPrefixKey: anthropicSdkSeed.messagesKey(req.messages),
		stderr,
		closed: false,
	}
	anthropicSdk.state.agents.set(sessionKey, agent)
	return agent
}

async function open(
	http: HttpRequest,
	req: ProviderRequest,
	signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
	let body = http.body as { configDir: string }
	let configDir = body.configDir
	let account = http.account ?? configDir
	let sessionKey = req.sessionId ?? `__ephemeral_${crypto.randomUUID()}`
	let configKey = String(
		Bun.hash(
			JSON.stringify([configDir, req.model, req.effort ?? '', req.system ?? '', (req.tools ?? []).map((t) => t.name)]),
		),
	)

	let agent = anthropicSdk.state.agents.get(sessionKey)
	let toolResults = agent ? canResumeTools(agent, req, configKey) : undefined
	if (agent && toolResults) {
		agent.expectedToolIds = []
		agent.userMsgCount = req.messages.length
		agent.userPrefixKey = anthropicSdkSeed.messagesKey(req.messages)
		for (let r of toolResults) {
			let res = anthropicSdkSeed.mcpToolResult(r, req)
			let slot = agent.pendingTools.get(r.id)
			if (slot?.resolve) {
				agent.pendingTools.delete(r.id)
				slot.resolve(res)
			} else agent.pendingTools.set(r.id, { result: res })
		}
	} else if (agent && canContinueTurn(agent, req, configKey)) {
		let last = req.messages.at(-1)!
		let content = last.blocks.map((b) => anthropicSdkSeed.userBlock(b as any, req))
		agent.userMsgCount = req.messages.length
		agent.userPrefixKey = anthropicSdkSeed.messagesKey(req.messages)
		agent.input.push({
			type: 'user',
			session_id: agent.sdkSessionId,
			parent_tool_use_id: null,
			message: { role: 'user', content: content as any },
		})
	} else {
		if (agent) closeAgent(agent)
		agent = await startAgent(sessionKey, configDir, account, configKey, req)
	}

	let encoder = new TextEncoder()
	return new ReadableStream<Uint8Array>({
		async start(controller) {
			let emit = (event: StreamEvent) => {
				try {
					controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
				} catch {}
			}
			if (agent!.idleTimer) {
				clearTimeout(agent!.idleTimer)
				agent!.idleTimer = undefined
			}
			try {
				await anthropicSdkStream.runRound(
					agent!,
					{ close: () => closeAgent(agent!), armIdle: () => armIdle(agent!), emit },
					signal,
				)
			} finally {
				if (!req.sessionId && agent && !agent.closed) closeAgent(agent)
				try {
					controller.close()
				} catch {}
			}
		},
		cancel() {
			if (agent && !agent.closed) closeAgent(agent)
		},
	})
}

async function* parse(messages: AsyncIterable<SseMessage>): AsyncGenerator<StreamEvent> {
	for await (let m of messages) {
		yield JSON.parse(m.data) as StreamEvent
	}
}

let cachedSdk: Promise<SdkModule> | undefined

export const anthropicSdk = {
	open,
	parse,
	stop,
	stopAll,
	// Closes an idle Claude Code process after 10 minutes without turns.
	idleMs: 10 * 60_000,
	loadSdk: (): Promise<SdkModule> => (cachedSdk ??= import('@anthropic-ai/claude-agent-sdk')),
	cwd: (req: ProviderRequest): string => {
		if (!req.sessionId) return process.cwd()
		try {
			let { sessions } = require('./sessions.ts') as typeof import('./sessions.ts')
			return sessions.state.open.get(req.sessionId)?.cwd ?? process.cwd()
		} catch {
			return process.cwd()
		}
	},
	extraEnv: (): Record<string, string | undefined> => ({}),
	state: {
		agents: new Map<string, Agent>(),
	},
}
