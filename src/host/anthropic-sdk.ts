// Claude Agent SDK transport for per-account Claude Code login folders
// (task qh5). Keeps one long-lived `claude` process per active session,
// exposes Hal's native `tool` via in-process MCP, forwards raw Anthropic
// stream_event frames to anthropic.parse(), and re-seeds via SessionStore
// whenever history diverges (/compact, /rebase, restart, prompt/account switch).

import type {
	Options,
	Query,
	SDKMessage,
	SDKRateLimitInfo,
	SDKUserMessage,
	SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk'
import { blocks, type Message, type ToolResultBlock } from '../common/blocks.ts'
import { anthropic } from './anthropic.ts'
import { limits } from './limits.ts'
import { login } from './login.ts'
import { modelEffort } from './model-effort.ts'
import type { HttpRequest, ProviderRequest } from './provider.ts'
import { usage } from './usage.ts'

type Sdk = typeof import('@anthropic-ai/claude-agent-sdk')
type McpResult = {
	content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]
	isError?: boolean
}
type Slot = { resolve?: (res: McpResult) => void; reject?: (err: Error) => void; result?: McpResult }
type Queue<T> = { push: (item: T) => void; end: () => void; iterable: AsyncGenerator<T> }

type Agent = {
	sessionKey: string
	account: string
	configKey: string
	sdkSessionId: string
	input: Queue<SDKUserMessage>
	query: Query
	iter: AsyncIterator<SDKMessage>
	expectedToolIds: string[]
	pendingTools: Map<string, Slot>
	userMsgCount: number
	userPrefixKey: string
	lastTextKey?: string
	stderr: string[]
	idleTimer?: ReturnType<typeof setTimeout>
	closed: boolean
}

const MCP_PREFIX = 'mcp__hal__'
const toSdkName = (n: string) => (n.startsWith(MCP_PREFIX) ? n : `${MCP_PREFIX}${n}`)
const fromSdkName = (n: string) => (n.startsWith(MCP_PREFIX) ? n.slice(MCP_PREFIX.length) : n)
const hash = (v: unknown) => String(Bun.hash(JSON.stringify(v)))
const messagesKey = (ms: Message[]) => hash(ms.map((m) => [m.role, m.blocks]))
const textKey = (text: string) => hash(text.replace(/\n\nSources:[\s\S]*$/, ''))

const WINDOWS: Record<string, string> = {
	five_hour: '5h',
	seven_day: '7d',
	seven_day_opus: '7d_opus',
	seven_day_sonnet: '7d_sonnet',
	overage: 'overage',
}

function createQueue<T>(): Queue<T> {
	let items: T[] = []
	let wake: (() => void) | null = null
	let ended = false
	let notify = () => {
		let w = wake
		wake = null
		w?.()
	}
	async function* gen(): AsyncGenerator<T> {
		while (true) {
			while (items.length) yield items.shift()!
			if (ended) return
			await new Promise<void>((r) => (wake = r))
		}
	}
	return {
		push: (item) => {
			if (!ended) items.push(item)
			notify()
		},
		end: () => {
			ended = true
			notify()
		},
		iterable: gen(),
	}
}

function mapEffort(model: string, effort?: string): { effort?: Options['effort']; thinking?: Options['thinking'] } {
	let level = effort ?? modelEffort.capability('anthropic', model)?.default
	if (!level) return {}
	if (level === 'none') return { thinking: { type: 'disabled' } }
	return {
		effort: level === 'minimal' || level === 'low' ? 'low' : level === 'medium' || level === 'high' ? level : 'max',
	}
}

function observeRateLimit(account: string, info: SDKRateLimitInfo): number | undefined {
	let name = info.rateLimitType ? WINDOWS[info.rateLimitType] : undefined
	let resetsMs = typeof info.resetsAt === 'number' && info.resetsAt > 0 ? info.resetsAt * 1000 : undefined
	if (name && typeof info.utilization === 'number' && Number.isFinite(info.utilization)) {
		let used = Math.max(0, Math.min(100, info.utilization <= 1 ? info.utilization * 100 : info.utilization))
		usage.record('anthropic', account, {
			[name]: { used, ...(resetsMs && { resets: new Date(resetsMs).toISOString() }) },
		})
	}
	if (info.status === 'rejected') {
		if (resetsMs) limits.set(limits.key('anthropic', account), resetsMs)
		return resetsMs
	}
	return undefined
}

function classifyError(text: string, retryAt?: number): { status?: number; retryAt?: number } {
	if (retryAt || /\b429\b|rate[ _-]?limit|usage limit|hit your limit|quota exceeded/i.test(text))
		return { status: 429, retryAt }
	if (
		/\b401\b|not logged in|please run \/login|authentication_error|invalid[_ ]grant|unauthorized|oauth token|expired/i.test(
			text,
		)
	)
		return { status: 401 }
	if (/\b529\b|overloaded/i.test(text)) return { status: 529 }
	let http = /\bHTTP\s+(\d{3})\b/i.exec(text)
	return http ? { status: Number(http[1]) } : {}
}

function mcpToolResult(b: ToolResultBlock, req: ProviderRequest): McpResult {
	let content: McpResult['content'] = [{ type: 'text', text: b.output }]
	if (!b.isError) {
		for (let img of blocks.resultImages(b)) {
			let m: any = anthropic.userBlock(img, req)
			if (m?.type === 'image') content.push({ type: 'image', data: m.source.data, mimeType: m.source.media_type })
			else if (m?.type === 'text') content.push({ type: 'text', text: m.text })
		}
	}
	return { content, ...(b.isError && { isError: true }) }
}

// Trailing tool_result blocks go inside SessionStore right after their
// tool_use so Claude Code never synthesizes "[Tool call interrupted]".
function buildSeed(req: ProviderRequest, seedId: string, cwd: string) {
	let split = req.messages.length
	while (split > 0 && req.messages[split - 1]!.role === 'user') split--
	if (split === req.messages.length)
		throw new Error('Claude Agent SDK requires the conversation to end with a user message')
	let tailBlocks = req.messages.slice(split).flatMap((m) => (m.role === 'user' ? m.blocks : []))
	let trailingResults = tailBlocks.filter((b): b is ToolResultBlock => b.type === 'tool_result')
	let trailingUser = tailBlocks.filter((b) => b.type !== 'tool_result')
	let seedMessages = trailingResults.length
		? [...req.messages.slice(0, split), { role: 'user' as const, blocks: trailingResults }]
		: req.messages.slice(0, split)

	let entries: SessionStoreEntry[] = []
	let parentUuid: string | null = null
	let base = {
		isSidechain: false,
		sessionId: seedId,
		timestamp: new Date().toISOString(),
		cwd,
		userType: 'external',
		version: '2.1.337',
	}
	let push = (type: 'user' | 'assistant', message: Record<string, unknown>) => {
		let uuid = crypto.randomUUID()
		entries.push({ ...base, type, uuid, parentUuid, message })
		parentUuid = uuid
	}
	for (let m of seedMessages) {
		if (m.role === 'user') {
			let content = m.blocks.map((b) => anthropic.userBlock(b, req))
			if (content.length) push('user', { role: 'user', content })
		} else {
			let content = m.blocks
				.map((b) => {
					let x: any = anthropic.assistantBlock(b)
					return x?.type === 'tool_use' ? { ...x, name: toSdkName(x.name) } : x
				})
				.filter(Boolean)
			if (content.length)
				push('assistant', {
					id: `msg_seed_${crypto.randomUUID().slice(0, 12)}`,
					type: 'message',
					role: 'assistant',
					model: req.model,
					content,
					stop_reason: content.some((b: any) => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
				})
		}
	}
	let userContent = trailingUser.length
		? trailingUser.map((b) => anthropic.userBlock(b, req))
		: [{ type: 'text', text: 'Continue from the tool result above.' }]
	return { entries, userContent }
}

// Registers tools/list and tools/call directly on the SDK's bundled MCP
// Server so Hal avoids installing zod and @modelcontextprotocol/sdk.
function createMcp(sdk: Sdk, toolDefs: NonNullable<ProviderRequest['tools']>, pending: Map<string, Slot>) {
	let srv = sdk.createSdkMcpServer({ name: 'hal', version: '1.0.0' })
	let inner = (srv.instance as any).server
	inner.registerCapabilities({ tools: {} })
	inner._requestHandlers.set('tools/list', async () => ({
		tools: toolDefs.map((t) => ({
			name: t.name,
			description: t.description,
			inputSchema: t.inputSchema,
			_meta: { 'anthropic/alwaysLoad': true },
		})),
	}))
	inner._requestHandlers.set('tools/call', async (request: any) => {
		let key =
			typeof request?.params?._meta?.['claudecode/toolUseId'] === 'string'
				? request.params._meta['claudecode/toolUseId']
				: `__ord_${pending.size}`
		let existing = pending.get(key)
		if (existing?.result) {
			pending.delete(key)
			return existing.result
		}
		return new Promise<McpResult>((resolve, reject) => pending.set(key, { resolve, reject }))
	})
	return srv
}

function closeAgent(agent: Agent): void {
	if (agent.closed) return
	agent.closed = true
	if (agent.idleTimer) clearTimeout(agent.idleTimer)
	agent.idleTimer = undefined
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
	agent.idleTimer = setTimeout(() => !agent.closed && closeAgent(agent), anthropicSdk.idleMs)
	agent.idleTimer.unref?.()
}

// Whether the live process's transcript matches req up to the trailing user message(s).
function matchLive(agent: Agent | undefined, req: ProviderRequest, configKey: string) {
	if (!agent || agent.closed || agent.configKey !== configKey || req.messages.length < agent.userMsgCount + 2) return
	let assistant = req.messages[agent.userMsgCount]
	let tail = req.messages.slice(agent.userMsgCount + 1)
	if (assistant?.role !== 'assistant' || tail.some((m) => m.role !== 'user')) return
	if (messagesKey(req.messages.slice(0, agent.userMsgCount)) !== agent.userPrefixKey) return
	let tailBlocks = tail.flatMap((m) => (m.role === 'user' ? m.blocks : []))
	if (agent.expectedToolIds.length) {
		if (!tailBlocks.length || tailBlocks.some((b) => b.type !== 'tool_result')) return
		let results = tailBlocks as ToolResultBlock[]
		let got = new Set(results.map((r) => r.id))
		if (got.size === agent.expectedToolIds.length && agent.expectedToolIds.every((id) => got.has(id)))
			return { kind: 'tools' as const, results }
		return
	}
	if (!tailBlocks.length || tailBlocks.some((b) => b.type === 'tool_result')) return
	let text = assistant.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')
	if (textKey(text) === agent.lastTextKey) return { kind: 'turn' as const, blocks: tailBlocks }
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
	let { entries, userContent } = buildSeed(req, seedId, cwd)
	let input = createQueue<SDKUserMessage>()
	let pendingTools = new Map<string, Slot>()
	let stderr: string[] = []
	let toolDefs = req.tools ?? []
	let extra = anthropicSdk.extraEnv()
	let env: Record<string, string | undefined> = {
		...process.env,
		CLAUDE_CONFIG_DIR: configDir,
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
		CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
		CLAUDE_CODE_MAX_RETRIES: '0',
		...extra,
	}
	if (!extra.ANTHROPIC_API_KEY) delete env.ANTHROPIC_API_KEY
	let options: Options = {
		model: req.model,
		cwd,
		systemPrompt: req.system ?? '',
		tools: [],
		...(toolDefs.length && {
			mcpServers: { hal: createMcp(sdk, toolDefs, pendingTools) },
			allowedTools: toolDefs.map((t) => toSdkName(t.name)),
		}),
		...mapEffort(req.model, req.effort),
		includePartialMessages: true,
		settingSources: [],
		pathToClaudeCodeExecutable: login.claudeBinary(),
		env,
		stderr: (chunk) => {
			if (stderr.length < 40) stderr.push(chunk)
		},
		...(entries.length
			? {
					resume: seedId,
					sessionStore: { async append() {}, load: async (k) => (k.sessionId === seedId ? entries : null) },
				}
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
		account,
		configKey,
		sdkSessionId: entries.length ? seedId : '',
		input,
		query: q,
		iter: q[Symbol.asyncIterator](),
		expectedToolIds: [],
		pendingTools,
		userMsgCount: req.messages.length,
		userPrefixKey: messagesKey(req.messages),
		stderr,
		closed: false,
	}
	anthropicSdk.state.agents.set(sessionKey, agent)
	return agent
}

// Streams one Hal round as raw Anthropic SSE frames for anthropic.parse().
async function runRound(agent: Agent, send: (chunk: string) => void, signal?: AbortSignal): Promise<void> {
	let onAbort = () => closeAgent(agent)
	signal?.addEventListener('abort', onAbort, { once: true })
	let sendErr = (message: string, info: { status?: number; retryAt?: number }, body?: string) =>
		send(`event: sdk_error\ndata: ${JSON.stringify({ type: 'error', message, ...info, ...(body && { body }) })}\n\n`)

	let roundToolIds: string[] = []
	let written = ''
	let stopReason: string | undefined
	let heldStop: unknown
	let rejectedUntil: number | undefined

	try {
		while (!signal?.aborted && !agent.closed) {
			let step = await agent.iter.next()
			if (step.done) {
				if (heldStop) {
					agent.lastTextKey = textKey(written)
					send(`data: ${JSON.stringify(heldStop)}\n\n`)
					return closeAgent(agent)
				}
				let tail = agent.stderr.join('').trim()
				let message = tail || 'Claude Agent SDK process ended unexpectedly'
				closeAgent(agent)
				return sendErr(message, classifyError(message, rejectedUntil), tail || undefined)
			}
			let msg = step.value
			if (msg.type === 'system' && msg.subtype === 'init' && typeof msg.session_id === 'string')
				agent.sdkSessionId = msg.session_id
			else if (msg.type === 'rate_limit_event')
				rejectedUntil = observeRateLimit(agent.account, msg.rate_limit_info) ?? rejectedUntil
			else if (msg.type === 'stream_event') {
				let ev: any = msg.event
				if (ev?.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
					roundToolIds.push(ev.content_block.id)
					ev = { ...ev, content_block: { ...ev.content_block, name: fromSdkName(ev.content_block.name) } }
				} else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
					written += ev.delta.text
				} else if (ev?.type === 'message_delta' && ev.delta?.stop_reason) {
					stopReason = ev.delta.stop_reason
				} else if (ev?.type === 'message_stop') {
					if (stopReason === 'tool_use' && roundToolIds.length > 0) {
						agent.expectedToolIds = roundToolIds
						agent.lastTextKey = textKey(written)
						armIdle(agent)
						return send(`data: ${JSON.stringify(ev)}\n\n`)
					}
					heldStop = ev
					continue
				}
				send(`data: ${JSON.stringify(ev)}\n\n`)
				if (ev?.type === 'error') return closeAgent(agent)
			} else if (msg.type === 'result') {
				if (msg.is_error) {
					let parts = [
						...('errors' in msg && Array.isArray(msg.errors) ? msg.errors : []),
						...('result' in msg && typeof msg.result === 'string' && msg.result ? [msg.result] : []),
					]
					let tail = agent.stderr.join('').trim()
					let message = parts.join('\n').trim() || tail || `Claude Agent SDK error (${msg.subtype})`
					closeAgent(agent)
					return sendErr(
						message,
						classifyError(message, rejectedUntil),
						tail ? `${JSON.stringify(msg)}\n${tail}` : JSON.stringify(msg),
					)
				}
				agent.expectedToolIds = []
				agent.lastTextKey = textKey(written)
				armIdle(agent)
				return send(`data: ${JSON.stringify(heldStop ?? { type: 'message_stop' })}\n\n`)
			}
		}
	} catch (err: any) {
		let tail = agent.stderr.join('').trim()
		let message = err instanceof Error ? err.message : String(err)
		if (tail && !message.includes(tail)) message += `\n${tail}`
		closeAgent(agent)
		if (!signal?.aborted) sendErr(message, classifyError(message, rejectedUntil), tail || undefined)
	} finally {
		signal?.removeEventListener('abort', onAbort)
	}
}

async function open(
	http: HttpRequest,
	req: ProviderRequest,
	signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
	let configDir = (http.body as { configDir: string }).configDir
	let account = http.account ?? configDir
	let sessionKey = req.sessionId ?? `__ephemeral_${crypto.randomUUID()}`
	let configKey = hash([configDir, req.model, req.effort ?? '', req.system ?? '', (req.tools ?? []).map((t) => t.name)])
	let agent = anthropicSdk.state.agents.get(sessionKey)
	let live = matchLive(agent, req, configKey)
	if (agent && live?.kind === 'tools') {
		agent.expectedToolIds = []
		agent.userMsgCount = req.messages.length
		agent.userPrefixKey = messagesKey(req.messages)
		for (let r of live.results) {
			let res = mcpToolResult(r, req)
			let slot = agent.pendingTools.get(r.id)
			if (slot?.resolve) {
				agent.pendingTools.delete(r.id)
				slot.resolve(res)
			} else agent.pendingTools.set(r.id, { result: res })
		}
	} else if (agent && live?.kind === 'turn') {
		agent.userMsgCount = req.messages.length
		agent.userPrefixKey = messagesKey(req.messages)
		agent.input.push({
			type: 'user',
			session_id: agent.sdkSessionId,
			parent_tool_use_id: null,
			message: { role: 'user', content: live.blocks.map((b) => anthropic.userBlock(b as any, req)) as any },
		})
	} else {
		if (agent) closeAgent(agent)
		agent = await startAgent(sessionKey, configDir, account, configKey, req)
	}

	let encoder = new TextEncoder()
	return new ReadableStream<Uint8Array>({
		async start(controller) {
			if (agent!.idleTimer) clearTimeout(agent!.idleTimer)
			agent!.idleTimer = undefined
			try {
				await runRound(
					agent!,
					(chunk) => {
						try {
							controller.enqueue(encoder.encode(chunk))
						} catch {}
					},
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

let cachedSdk: Promise<Sdk> | undefined

export const anthropicSdk = {
	open,
	stop: (sessionId: string) => {
		let a = anthropicSdk.state.agents.get(sessionId)
		if (a) closeAgent(a)
	},
	stopAll: () => {
		for (let a of anthropicSdk.state.agents.values()) closeAgent(a)
		login.cancel()
	},
	idleMs: 10 * 60_000,
	loadSdk: (): Promise<Sdk> => (cachedSdk ??= import('@anthropic-ai/claude-agent-sdk')),
	cwd: (req: ProviderRequest): string => {
		if (!req.sessionId) return process.cwd()
		try {
			return (
				(require('./sessions.ts') as typeof import('./sessions.ts')).sessions.state.open.get(req.sessionId)?.cwd ??
				process.cwd()
			)
		} catch {
			return process.cwd()
		}
	},
	extraEnv: (): Record<string, string | undefined> => ({}),
	state: { agents: new Map<string, Agent>() },
}
