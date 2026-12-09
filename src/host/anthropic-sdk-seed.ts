// Message mapping, SessionStore history seeding, and zero-Zod in-process
// MCP tool registration for Claude Agent SDK turns (anthropic-sdk.ts).

import type { McpSdkServerConfigWithInstance, SessionStore, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import { blocks, type Message, type ReplayBlock, type ToolResultBlock, type UserBlock } from '../common/blocks.ts'
import { imageFit } from './image-fit.ts'
import { provider, type ProviderRequest, type ToolDef } from './provider.ts'

export const MCP_SERVER = 'hal'
export const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER}__`

export type McpContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

export type McpToolResult = {
	content: McpContent[]
	isError?: boolean
}

export type ToolCallHandler = (
	toolUseId: string | undefined,
	name: string,
	args: Record<string, unknown>,
) => Promise<McpToolResult>

function toSdkToolName(name: string): string {
	return name.startsWith(MCP_TOOL_PREFIX) ? name : `${MCP_TOOL_PREFIX}${name}`
}

function fromSdkToolName(name: string): string {
	return name.startsWith(MCP_TOOL_PREFIX) ? name.slice(MCP_TOOL_PREFIX.length) : name
}

function redactedData(signature: string): string | undefined {
	if (!signature.startsWith('{')) return undefined
	try {
		let v = JSON.parse(signature)
		return typeof v?.redacted === 'string' ? v.redacted : undefined
	} catch {
		return undefined
	}
}

// Converts one Hal user block to an Anthropic wire block without cache_control
// (Claude Code manages its own 1h cache breakpoints; 5m markers cause HTTP 400).
function userBlock(b: UserBlock, req: ProviderRequest): Record<string, unknown> {
	if (b.type === 'text') return { type: 'text', text: b.text }
	if (b.type === 'image') {
		let image = req.image?.(b.blob, 2576, { format: 'webp', maxBytes: imageFit.anthropicMaxBytes })
		if (!image) return { type: 'text', text: provider.imageNote('Hal cannot read or shrink it') }
		return { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } }
	}
	let images = b.isError ? [] : blocks.resultImages(b)
	let content = images.length
		? [{ type: 'text', text: b.output }, ...images.map((image) => userBlock(image, req))]
		: b.output
	return { type: 'tool_result', tool_use_id: b.id, content, ...(b.isError ? { is_error: true } : {}) }
}

// Converts one Hal assistant replay block for SessionStore seeding.
function assistantBlock(b: ReplayBlock): Record<string, unknown> | undefined {
	if (b.type === 'text') return { type: 'text', text: b.text }
	if (b.type === 'tool_call') return { type: 'tool_use', id: b.id, name: toSdkToolName(b.name), input: b.input }
	if (b.provider !== 'anthropic' || !b.signature) return undefined
	let data = redactedData(b.signature)
	if (data !== undefined) return { type: 'redacted_thinking', data }
	return { type: 'thinking', thinking: b.text, signature: b.signature }
}

// Converts a Hal tool_result into an MCP CallToolResult.
function mcpToolResult(b: ToolResultBlock, req: ProviderRequest): McpToolResult {
	let content: McpContent[] = [{ type: 'text', text: b.output }]
	if (!b.isError) {
		for (let img of blocks.resultImages(b)) {
			let image = req.image?.(img.blob, 2576, { format: 'webp', maxBytes: imageFit.anthropicMaxBytes })
			if (image) content.push({ type: 'image', data: image.data, mimeType: image.mediaType })
			else content.push({ type: 'text', text: provider.imageNote('Hal cannot read or shrink it') })
		}
	}
	return { content, ...(b.isError && { isError: true }) }
}

// Canonical fingerprint of a message slice for prefix-match reuse checks.
function messagesKey(messages: Message[]): string {
	return String(
		Bun.hash(
			JSON.stringify(
				messages.map((m) =>
					m.role === 'user'
						? [
								'u',
								m.blocks.map((b) =>
									b.type === 'text'
										? ['t', b.text]
										: b.type === 'image'
											? ['i', b.blob]
											: ['r', b.id, b.output, !!b.isError, b.images?.map((x) => x.blob)],
								),
							]
						: [
								'a',
								m.blocks.map((b) =>
									b.type === 'text'
										? ['t', b.text]
										: b.type === 'tool_call'
											? ['c', b.id, b.name, b.input]
											: ['k', b.provider, b.text, b.signature],
								),
							],
				),
			),
		),
	)
}

export type AssistantSummaryPart =
	| { type: 'text'; text: string }
	| { type: 'tool_call'; id: string; name: string; input: unknown }

// Fingerprint of assistant content (text + tool calls) emitted by a live round.
function assistantSummaryKey(list: AssistantSummaryPart[]): string {
	return String(Bun.hash(JSON.stringify(list)))
}

function assistantMessageKey(m: Message | undefined): string | undefined {
	if (!m || m.role !== 'assistant') return undefined
	let parts: AssistantSummaryPart[] = []
	for (let b of m.blocks) {
		if (b.type === 'text') parts.push({ type: 'text', text: b.text })
		else if (b.type === 'tool_call') parts.push({ type: 'tool_call', id: b.id, name: b.name, input: b.input })
	}
	return assistantSummaryKey(parts)
}

// Splits req.messages into SessionStore entries to seed via --resume and
// the user content blocks to push as the active turn's SDKUserMessage.
// Trailing tool_result blocks go into SessionStore so Claude Code never
// sees an unmatched tool_use at the end of a resumed transcript.
function buildSeed(
	req: ProviderRequest,
	seedSessionId: string,
	cwd: string,
): { entries: SessionStoreEntry[]; userContent: Record<string, unknown>[] } {
	let last = req.messages.at(-1)
	if (!last || last.role !== 'user')
		throw new Error('Claude Agent SDK requires the conversation to end with a user message')

	let prior = req.messages.slice(0, -1)
	let trailingResults = last.blocks.filter((b): b is ToolResultBlock => b.type === 'tool_result')
	let trailingUser = last.blocks.filter((b) => b.type !== 'tool_result')

	let entries: SessionStoreEntry[] = []
	let parentUuid: string | null = null
	let now = new Date().toISOString()
	let base = {
		isSidechain: false,
		sessionId: seedSessionId,
		timestamp: now,
		cwd,
		userType: 'external',
		version: '2.1.337',
	}
	let pushEntry = (type: 'user' | 'assistant', message: Record<string, unknown>) => {
		let uuid = crypto.randomUUID()
		entries.push({ ...base, type, uuid, parentUuid, message })
		parentUuid = uuid
	}

	let seedMessages: Message[] = trailingResults.length ? [...prior, { role: 'user', blocks: trailingResults }] : prior

	for (let m of seedMessages) {
		if (m.role === 'user') {
			let content = m.blocks.map((b) => userBlock(b, req))
			if (!content.length) continue
			pushEntry('user', { role: 'user', content })
		} else {
			let content = m.blocks.map(assistantBlock).filter((b): b is Record<string, unknown> => b !== undefined)
			if (!content.length) continue
			let hasToolUse = content.some((b) => b.type === 'tool_use')
			pushEntry('assistant', {
				id: `msg_seed_${crypto.randomUUID().slice(0, 12)}`,
				type: 'message',
				role: 'assistant',
				model: req.model,
				content,
				stop_reason: hasToolUse ? 'tool_use' : 'end_turn',
			})
		}
	}

	let userContent = trailingUser.length
		? trailingUser.map((b) => userBlock(b, req))
		: [{ type: 'text', text: 'Continue from the tool result above.' }]
	return { entries, userContent }
}

function createSeedStore(seedSessionId: string, entries: SessionStoreEntry[]): SessionStore {
	return {
		async append() {},
		async load(key) {
			return key.sessionId === seedSessionId ? entries : null
		},
	}
}

// Builds an in-process SDK MCP server directly on the SDK's bundled MCP
// Server request handlers so Hal needs neither zod nor @modelcontextprotocol/sdk.
function createHalMcpServer(
	createSdkMcpServer: (opts: { name: string; version?: string }) => McpSdkServerConfigWithInstance,
	toolDefs: ToolDef[],
	onCall: ToolCallHandler,
): McpSdkServerConfigWithInstance {
	let srv = createSdkMcpServer({ name: MCP_SERVER, version: '1.0.0' })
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
		let name = typeof request?.params?.name === 'string' ? request.params.name : ''
		let args =
			request?.params?.arguments && typeof request.params.arguments === 'object'
				? (request.params.arguments as Record<string, unknown>)
				: {}
		let toolUseId =
			typeof request?.params?._meta?.['claudecode/toolUseId'] === 'string'
				? (request.params._meta['claudecode/toolUseId'] as string)
				: undefined
		return await onCall(toolUseId, name, args)
	})
	return srv
}

export const anthropicSdkSeed = {
	MCP_SERVER,
	MCP_TOOL_PREFIX,
	toSdkToolName,
	fromSdkToolName,
	userBlock,
	mcpToolResult,
	messagesKey,
	assistantSummaryKey,
	assistantMessageKey,
	buildSeed,
	createSeedStore,
	createHalMcpServer,
}
