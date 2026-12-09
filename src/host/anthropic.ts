// Anthropic Messages provider with OAuth (Claude subscription) or API
// key credentials from src/host/auth.ts. Wire mapping:
// tasks/7f/mapping.md; OAuth contract: tasks/ya/anthropic.ts.

import {
	blocks,
	type ReplayBlock,
	type StopReason,
	type StreamEvent,
	type Usage,
	type UserBlock,
} from '../common/blocks.ts'
import { auth } from './auth.ts'
import { imageFit } from './image-fit.ts'
import { provider, type ProviderRequest, type SseMessage } from './provider.ts'
import { modelEffort } from './model-effort.ts'
import { provider as catalog } from './providers/anthropic.ts'

// OAuth tokens are rejected (disguised as a 429) unless the first system
// block is one of the Claude Code identities; this one claims least.
const IDENTITY = "You are a Claude agent, built on Anthropic's Claude Agent SDK."
const OAUTH_BETAS = 'claude-code-20250219,oauth-2025-04-20'
// The Claude Code version reported in the OAuth user-agent, as the
// Agent SDK does; the entrypoint slot honestly says "hal".
const CLAUDE_CODE_VERSION = '2.1.322'
// Tool inputs use standard buffered streaming: Hal only executes complete
// parsed calls, so eager fragments add risk without earlier execution.
// Smallest thinking budget the API accepts.
const MIN_THINKING = 1024

const ephemeral = { type: 'ephemeral' }

// Redacted thinking has no text; its data rides in the signature.
function redactedData(signature: string): string | undefined {
	if (!signature.startsWith('{')) return undefined
	try {
		let v = JSON.parse(signature)
		return typeof v?.redacted === 'string' ? v.redacted : undefined
	} catch {
		return undefined
	}
}

// An image goes as a base64 source, read now from the session's blob.
// Shrunk to Opus 5.5's own 2576 px long edge, so nothing is lost: a
// request with many images rejects sides over 3000 px.
function userBlock(b: UserBlock, req: ProviderRequest): unknown {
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

// Only thinking signed by this provider can be sent back; foreign or
// unsigned thinking is dropped (the API rejects it).
function assistantBlock(b: ReplayBlock): unknown {
	if (b.type === 'text') return { type: 'text', text: b.text }
	if (b.type === 'tool_call') return { type: 'tool_use', id: b.id, name: b.name, input: b.input }
	if (b.provider !== 'anthropic' || !b.signature) return undefined
	let data = redactedData(b.signature)
	return data !== undefined
		? { type: 'redacted_thinking', data }
		: { type: 'thinking', thinking: b.text, signature: b.signature }
}

function toMessages(req: ProviderRequest): any[] {
	let out: any[] = []
	let earlier: any
	for (let m of req.messages) {
		let content: any[] = m.role === 'user' ? m.blocks.map((b) => userBlock(b, req)) : m.blocks.map(assistantBlock)
		if (m.role === 'user')
			content.push(
				...m.blocks.flatMap((b) =>
					b.type === 'tool_result' && b.isError ? blocks.resultImages(b).map((image) => userBlock(image, req)) : [],
				),
			)
		// The API rejects empty text blocks and empty messages.
		let keep = (b: any) => b && (b.type !== 'text' || b.text !== '')
		// The old input ended at its last block sent: foreign thinking and
		// empty text drop out, as they did then.
		if (m.cache) earlier = content.slice(0, m.cache).findLast(keep)
		content = content.filter(keep)
		// The API rejects text after tool_use (task a0z: Sources follow a
		// round's calls); calls go last, the rest keeps its order.
		if (m.role === 'assistant')
			content = [...content.filter((b) => b.type !== 'tool_use'), ...content.filter((b) => b.type === 'tool_use')]
		if (content.length) out.push({ role: m.role, content })
	}
	// Cache the whole prefix: the next turn starts with it. A second marker
	// at an earlier request's input end reaches its cache when it lies past
	// the API's 20-position lookback (cacheMarker.markCache, task g5j).
	let last = out.at(-1)?.content.at(-1)
	if (last) last.cache_control = ephemeral
	if (earlier) earlier.cache_control = ephemeral
	return out
}

// Models that reject a manual thinking budget; later versions of these
// families too.
function adaptive(model: string): boolean {
	return /^claude-(?:opus-(?:4-[678]|5(?:-|$))|sonnet-(?:4-6|5(?:-|$))|fable-5(?:-|$))/.test(
		modelEffort.lineage('anthropic', model),
	)
}

// `webSearch`: whether the endpoint offers Anthropic's hosted web search.
function body(req: ProviderRequest, oauth: boolean, webSearch = true): Record<string, unknown> {
	let maxTokens = req.maxTokens ?? anthropic.maxTokens
	let system: unknown[] = []
	if (oauth) system.push({ type: 'text', text: IDENTITY })
	// The model reads the blocks joined with no separator; a blank line
	// keeps ours a paragraph of its own (constant, so caching holds).
	if (req.system)
		system.push({ type: 'text', text: oauth ? `\n\n${req.system}` : req.system, cache_control: ephemeral })
	let b: Record<string, unknown> = {
		model: req.model,
		max_tokens: maxTokens,
		stream: true,
		messages: anthropic.toMessages(req),
	}
	if (system.length) b.system = system
	if (req.tools?.length)
		b.tools = req.tools.map((t) => ({
			name: t.name,
			description: t.description,
			...(t.name === 'bash'
				? { strict: true, input_schema: { ...t.inputSchema, additionalProperties: false } }
				: { input_schema: t.inputSchema }),
		}))
	if (webSearch && req.tools?.some((t) => t.name === 'tool') && catalog.webSearch(req.model))
		(b.tools as unknown[]).push({ type: 'web_search_20250305', name: 'web_search' })
	if (adaptive(req.model)) b.thinking = { type: 'adaptive', display: 'summarized' }
	else if (/^claude-(opus|sonnet)/.test(req.model) && maxTokens > MIN_THINKING) {
		b.thinking = {
			type: 'enabled',
			budget_tokens: Math.max(MIN_THINKING, Math.min(anthropic.thinkingBudget, maxTokens - 1024)),
		}
	}
	Object.assign(b, modelEffort.wire('anthropic', req.model, req.effort, maxTokens))
	return b
}

// Headers for the next usable account (auth.ts), which may be chosen
// for `model`. A claude-sdk folder account returns `sdkDir` instead of
// HTTP auth headers so request() routes it through anthropic-sdk.ts.
async function headers(
	model?: string,
	req?: ProviderRequest,
): Promise<{ headers: Record<string, string>; oauth: boolean; account: string; sdkDir?: string }> {
	let cred = await auth.anthropic(model, { session: req?.sessionId })
	if (cred.type === 'sdk') return { headers: {}, oauth: false, account: cred.account, sdkDir: cred.value }
	let oauth = cred.type === 'token'
	let headers: Record<string, string> = oauth
		? {
				authorization: `Bearer ${cred.value}`,
				'anthropic-beta': OAUTH_BETAS,
				'user-agent': `claude-cli/${CLAUDE_CODE_VERSION} (external, hal)`,
				'x-app': 'cli',
			}
		: { 'x-api-key': cred.value }
	headers['anthropic-version'] = '2023-06-01'
	return { headers, oauth, account: cred.account }
}

async function request(req: ProviderRequest) {
	let { headers, oauth, account, sdkDir } = await anthropic.headers(req.model, req)
	if (sdkDir) {
		let { anthropicSdk } = require('./anthropic-sdk.ts') as typeof import('./anthropic-sdk.ts')
		return {
			url: 'claude-sdk://',
			headers: {},
			body: { configDir: sdkDir },
			account,
			parse: anthropicSdk.parse,
		}
	}
	// The Messages API takes gzip bodies (zstd is refused with a 400).
	return {
		url: anthropic.apiUrl,
		headers,
		body: anthropic.body(req, oauth),
		account,
		...(anthropic.gzip && { encoding: 'gzip' as const }),
	}
}

// The models the account may use (GET /v1/models). On failure the
// picker falls back to models.dev (host/models.ts).
async function models(signal: AbortSignal): Promise<string[]> {
	let h = await anthropic.headers()
	if (h.sdkDir) throw new Error('claude-sdk accounts use the models.dev catalog')
	let url = new URL(anthropic.apiUrl)
	url.pathname = url.pathname.replace(/\/messages$/, '/models')
	url.searchParams.set('limit', '1000')
	let res = await provider.fetch(String(url), { headers: h.headers, signal })
	if (!res.ok) throw new Error(`HTTP ${res.status} listing models`)
	let body = (await res.json()) as { data?: { id?: unknown }[] }
	let ids = (body.data ?? []).flatMap((m) => (typeof m.id === 'string' ? [m.id] : []))
	if (!ids.length) throw new Error('no models listed')
	return ids
}

const reasons: Record<string, StopReason> = {
	end_turn: 'end',
	stop_sequence: 'end',
	pause_turn: 'end',
	tool_use: 'tool_use',
	max_tokens: 'max_tokens',
	model_context_window_exceeded: 'max_tokens',
	refusal: 'refusal',
}

// Anthropic error types, as HTTP statuses for retry decisions.
const errorStatus: Record<string, number> = {
	overloaded_error: 529,
	rate_limit_error: 429,
	api_error: 500,
	invalid_request_error: 400,
	authentication_error: 401,
	permission_error: 403,
	not_found_error: 404,
}

function usage(u: any): Usage | undefined {
	if (!u) return undefined
	let out: Usage = {}
	if (typeof u.input_tokens === 'number') out.input = u.input_tokens
	if (typeof u.output_tokens === 'number') out.output = u.output_tokens
	if (typeof u.cache_read_input_tokens === 'number') out.cacheRead = u.cache_read_input_tokens
	if (typeof u.cache_creation_input_tokens === 'number') out.cacheWrite = u.cache_creation_input_tokens
	return Object.keys(out).length ? out : undefined
}

async function* parse(messages: AsyncIterable<SseMessage>): AsyncGenerator<StreamEvent> {
	// Tool input arrives as JSON fragments per content block index.
	// `server`: a tool Anthropic runs itself (web_search); its result
	// arrives as a later block and becomes a hosted tool card.
	let tools = new Map<number, { id: string; name: string; json: string; input: unknown; server?: true }>()
	let searches = new Map<string, Record<string, unknown>>()
	let cited = new Set<string>()
	let written = ''
	let reason: StopReason | undefined
	let explanation: string | undefined
	// A call whose input is not JSON, cut off by max_tokens or broken: a
	// call whose input holds the raw text, so nothing the model wrote is
	// lost. A cut-off round runs none of its calls (turn-policy.ts).
	let broken: { id: string; name: string; json: string }[] = []
	for await (let m of messages) {
		let ev = JSON.parse(m.data)
		switch (ev.type) {
			case 'message_start': {
				let u = usage(ev.message?.usage)
				if (u) yield { type: 'usage', usage: u }
				break
			}
			case 'content_block_start': {
				let b = ev.content_block
				if (b?.type === 'tool_use' || b?.type === 'server_tool_use')
					tools.set(ev.index, {
						id: b.id,
						name: b.name,
						json: '',
						input: b.input,
						...(b.type === 'server_tool_use' && { server: true as const }),
					})
				else if (b?.type === 'redacted_thinking')
					yield { type: 'signature', value: JSON.stringify({ redacted: b.data }) }
				else if (b?.type === 'web_search_tool_result') {
					let results: any[] = Array.isArray(b.content) ? b.content : []
					let urls = results.map((r) => r?.url).filter((u): u is string => typeof u === 'string')
					let failed = !Array.isArray(b.content)
					let output = failed
						? `Web search failed: ${b.content?.error_code ?? 'unknown error'}\n${m.data}`
						: urls.length
							? ['Sources:', ...urls].join('\n')
							: ''
					yield {
						type: 'hosted_tool',
						id: b.tool_use_id,
						name: 'web_search',
						input: searches.get(b.tool_use_id) ?? {},
						output,
						...(failed && { isError: true }),
					}
				}
				break
			}
			case 'content_block_delta': {
				let d = ev.delta
				if (d?.type === 'text_delta') {
					written += d.text
					yield { type: 'text', text: d.text }
				} else if (d?.type === 'citations_delta' && typeof d.citation?.url === 'string') cited.add(d.citation.url)
				else if (d?.type === 'thinking_delta') yield { type: 'thinking', text: d.thinking }
				else if (d?.type === 'signature_delta') yield { type: 'signature', value: d.signature }
				else if (d?.type === 'input_json_delta') {
					let t = tools.get(ev.index)
					if (t) t.json += d.partial_json
				}
				break
			}
			case 'content_block_stop': {
				let t = tools.get(ev.index)
				if (!t) break
				tools.delete(ev.index)
				// Argument-less calls may send no deltas, only the start input.
				let input: unknown = t.input ?? {}
				if (t.json) {
					try {
						input = JSON.parse(t.json)
					} catch {
						input = undefined
					}
				}
				if (t.server) {
					if (input && typeof input === 'object' && !Array.isArray(input))
						searches.set(t.id, input as Record<string, unknown>)
					break
				}
				if (!input || typeof input !== 'object' || Array.isArray(input)) {
					broken.push({ id: t.id, name: t.name, json: t.json })
					break
				}
				yield { type: 'tool_call', id: t.id, name: t.name, input: input as Record<string, unknown> }
				break
			}
			case 'message_delta': {
				let u = usage(ev.usage)
				if (u) yield { type: 'usage', usage: u }
				if (ev.delta?.stop_reason) reason = reasons[ev.delta.stop_reason] ?? 'end'
				if (typeof ev.delta?.stop_details?.explanation === 'string') explanation = ev.delta.stop_details.explanation
				break
			}
			case 'message_stop': {
				// A call still open when the stream ends was cut off mid-input.
				for (let t of tools.values()) if (!t.server) broken.push({ id: t.id, name: t.name, json: t.json })
				// The model sees its malformed call as a tool error and may retry.
				for (let b of broken) yield { type: 'tool_call', id: b.id, name: b.name, input: { invalidJson: b.json } }
				let sources = [...cited].filter((u) => !written.includes(u))
				if (sources.length) yield { type: 'text', text: `\n\nSources:\n${sources.join('\n')}\n` }
				yield { type: 'done', reason: reason ?? 'end', ...(explanation !== undefined && { explanation }) }
				return
			}
			case 'error': {
				let e = ev.error ?? {}
				yield { type: 'error', message: e.message ?? 'Stream error', status: errorStatus[e.type], body: m.data }
				return
			}
		}
	}
}

export const anthropic = {
	// ?beta=true is required for OAuth tokens; without it requests land
	// on a pool that answers 529 overloaded far more often.
	apiUrl: 'https://api.anthropic.com/v1/messages?beta=true',
	// --anthropic-url turns this off: other servers may not take gzip.
	gzip: true,
	// Current Claude models allow at least 64k output: big file writes.
	maxTokens: 64_000,
	thinkingBudget: 10_000,
	toMessages,
	body,
	headers,
	request,
	models,
	parse,
}
