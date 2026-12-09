// Stream-event, usage, rate-limit, effort, and error translation for
// Claude Agent SDK turns (anthropic-sdk.ts).

import type { Options, SDKMessage, SDKRateLimitInfo } from '@anthropic-ai/claude-agent-sdk'
import type { StopReason, StreamEvent, Usage } from '../common/blocks.ts'
import { anthropicSdkSeed, type AssistantSummaryPart } from './anthropic-sdk-seed.ts'
import { limits } from './limits.ts'
import { modelEffort } from './model-effort.ts'
import { usage, type Windows } from './usage.ts'

export type SdkRoundAgent = {
	account: string
	sdkSessionId: string
	iter: AsyncIterator<SDKMessage>
	expectedToolIds: string[]
	lastAssistantKey?: string
	stderr: string[]
	closed: boolean
}

const REASONS: Record<string, StopReason> = {
	end_turn: 'end',
	stop_sequence: 'end',
	pause_turn: 'end',
	tool_use: 'tool_use',
	max_tokens: 'max_tokens',
	model_context_window_exceeded: 'max_tokens',
	refusal: 'refusal',
}

const ERROR_STATUS: Record<string, number> = {
	overloaded_error: 529,
	rate_limit_error: 429,
	api_error: 500,
	invalid_request_error: 400,
	authentication_error: 401,
	permission_error: 403,
	not_found_error: 404,
}

const WINDOW_NAMES: Record<string, string> = {
	five_hour: '5h',
	seven_day: '7d',
	seven_day_opus: '7d_opus',
	seven_day_sonnet: '7d_sonnet',
}

function mapEffort(model: string, effort?: string): { effort?: Options['effort']; thinking?: Options['thinking'] } {
	let level = effort ?? modelEffort.capability('anthropic', model)?.default
	if (!level) return {}
	if (level === 'none') return { thinking: { type: 'disabled' } }
	if (level === 'minimal' || level === 'low') return { effort: 'low' }
	if (level === 'medium') return { effort: 'medium' }
	if (level === 'high') return { effort: 'high' }
	return { effort: 'max' }
}

function mapUsage(u: any): Usage | undefined {
	if (!u) return undefined
	let out: Usage = {}
	if (typeof u.input_tokens === 'number') out.input = u.input_tokens
	if (typeof u.output_tokens === 'number') out.output = u.output_tokens
	if (typeof u.cache_read_input_tokens === 'number') out.cacheRead = u.cache_read_input_tokens
	if (typeof u.cache_creation_input_tokens === 'number') out.cacheWrite = u.cache_creation_input_tokens
	return Object.keys(out).length ? out : undefined
}

function observeRateLimit(account: string, info: SDKRateLimitInfo): { rejectedUntil?: number } {
	let name = info.rateLimitType ? WINDOW_NAMES[info.rateLimitType] : undefined
	let resetsMs = typeof info.resetsAt === 'number' && info.resetsAt > 0 ? info.resetsAt * 1000 : undefined
	if (name && typeof info.utilization === 'number' && Number.isFinite(info.utilization)) {
		let used = info.utilization <= 1 ? info.utilization * 100 : info.utilization
		let windows: Windows = {
			[name]: {
				used: Math.max(0, Math.min(100, used)),
				...(resetsMs && { resets: new Date(resetsMs).toISOString() }),
			},
		}
		usage.record('anthropic', account, windows)
	}
	if (info.status === 'rejected') {
		if (resetsMs) limits.set(limits.key('anthropic', account), resetsMs)
		return { rejectedUntil: resetsMs }
	}
	return {}
}

function classifyError(text: string, rejectedUntil?: number): { status?: number; retryAt?: number } {
	if (rejectedUntil || /\b429\b|rate[ _-]?limit|usage limit|hit your limit|quota exceeded/i.test(text))
		return { status: 429, retryAt: rejectedUntil }
	if (
		/\b401\b|not logged in|please run \/login|authentication_error|invalid[_ ]grant|unauthorized|oauth token|expired/i.test(
			text,
		)
	)
		return { status: 401 }
	if (/\b529\b|overloaded/i.test(text)) return { status: 529 }
	let http = /\bHTTP\s+(\d{3})\b/i.exec(text)
	if (http) return { status: Number(http[1]) }
	return {}
}

// Consumes one Hal round from the live SDK iterator until either a
// tool_use pause (MCP tools/call holds the SDK loop) or a terminal
// result/error event.
async function runRound(
	agent: SdkRoundAgent,
	hooks: { close: () => void; armIdle: () => void; emit: (event: StreamEvent) => void },
	signal?: AbortSignal,
): Promise<void> {
	let onAbort = () => hooks.close()
	signal?.addEventListener('abort', onAbort, { once: true })

	let tools = new Map<number, { id: string; name: string; json: string; input?: unknown; server?: true }>()
	let searches = new Map<string, Record<string, unknown>>()
	let cited = new Set<string>()
	let written = ''
	let reason: StopReason | undefined
	let explanation: string | undefined
	let emittedParts: AssistantSummaryPart[] = []
	let roundToolIds: string[] = []
	let rejectedUntil: number | undefined
	let sawMessageStop = false

	try {
		while (!signal?.aborted && !agent.closed) {
			let step = await agent.iter.next()
			if (step.done) {
				if (sawMessageStop) {
					agent.lastAssistantKey = anthropicSdkSeed.assistantSummaryKey(emittedParts)
					hooks.emit({ type: 'done', reason: reason ?? 'end', ...(explanation !== undefined && { explanation }) })
					hooks.close()
					return
				}
				let tail = agent.stderr.join('').trim()
				let message = tail || 'Claude Agent SDK process ended unexpectedly'
				let info = classifyError(message, rejectedUntil)
				hooks.close()
				hooks.emit({ type: 'error', message, ...info, ...(tail && { body: tail }) })
				return
			}

			let msg: SDKMessage = step.value
			if (msg.type === 'system' && msg.subtype === 'init' && typeof msg.session_id === 'string') {
				agent.sdkSessionId = msg.session_id
				continue
			}
			if (msg.type === 'rate_limit_event') {
				let obs = observeRateLimit(agent.account, msg.rate_limit_info)
				if (obs.rejectedUntil) rejectedUntil = obs.rejectedUntil
				continue
			}
			if (msg.type === 'stream_event') {
				let ev: any = msg.event
				switch (ev?.type) {
					case 'message_start': {
						let u = mapUsage(ev.message?.usage)
						if (u) hooks.emit({ type: 'usage', usage: u })
						break
					}
					case 'content_block_start': {
						let b = ev.content_block
						if (b?.type === 'tool_use' || b?.type === 'server_tool_use')
							tools.set(ev.index, {
								id: b.id,
								name: anthropicSdkSeed.fromSdkToolName(b.name),
								json: '',
								input: b.input,
								...(b.type === 'server_tool_use' && { server: true as const }),
							})
						else if (b?.type === 'redacted_thinking')
							hooks.emit({ type: 'signature', value: JSON.stringify({ redacted: b.data }) })
						else if (b?.type === 'web_search_tool_result') {
							let results: any[] = Array.isArray(b.content) ? b.content : []
							let urls = results.map((r) => r?.url).filter((u): u is string => typeof u === 'string')
							let failed = !Array.isArray(b.content)
							let output = failed
								? `Web search failed: ${b.content?.error_code ?? 'unknown error'}\n${JSON.stringify(ev)}`
								: urls.length
									? ['Sources:', ...urls].join('\n')
									: ''
							hooks.emit({
								type: 'hosted_tool',
								id: b.tool_use_id,
								name: 'web_search',
								input: searches.get(b.tool_use_id) ?? {},
								output,
								...(failed && { isError: true }),
							})
						}
						break
					}
					case 'content_block_delta': {
						let d = ev.delta
						if (d?.type === 'text_delta') {
							written += d.text
							hooks.emit({ type: 'text', text: d.text })
						} else if (d?.type === 'citations_delta' && typeof d.citation?.url === 'string') cited.add(d.citation.url)
						else if (d?.type === 'thinking_delta') hooks.emit({ type: 'thinking', text: d.thinking })
						else if (d?.type === 'signature_delta') hooks.emit({ type: 'signature', value: d.signature })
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
						let resolved =
							input && typeof input === 'object' && !Array.isArray(input)
								? (input as Record<string, unknown>)
								: { invalidJson: t.json }
						roundToolIds.push(t.id)
						emittedParts.push({ type: 'tool_call', id: t.id, name: t.name, input: resolved })
						hooks.emit({ type: 'tool_call', id: t.id, name: t.name, input: resolved })
						break
					}
					case 'message_delta': {
						let u = mapUsage(ev.usage)
						if (u) hooks.emit({ type: 'usage', usage: u })
						if (ev.delta?.stop_reason) reason = REASONS[ev.delta.stop_reason] ?? 'end'
						if (typeof ev.delta?.stop_details?.explanation === 'string') explanation = ev.delta.stop_details.explanation
						break
					}
					case 'message_stop': {
						for (let t of tools.values()) {
							if (t.server) continue
							let resolved = { invalidJson: t.json }
							roundToolIds.push(t.id)
							emittedParts.push({ type: 'tool_call', id: t.id, name: t.name, input: resolved })
							hooks.emit({ type: 'tool_call', id: t.id, name: t.name, input: resolved })
						}
						tools.clear()
						let sources = [...cited].filter((u) => !written.includes(u))
						if (sources.length) {
							let text = `\n\nSources:\n${sources.join('\n')}\n`
							written += text
							hooks.emit({ type: 'text', text })
						}
						if (written) emittedParts.unshift({ type: 'text', text: written })
						sawMessageStop = true
						// Pause the round on tool_use while MCP tools/call holds the SDK
						// loop open; Hal runs the tools and resolves them on the next round.
						if (reason === 'tool_use' && roundToolIds.length > 0) {
							agent.expectedToolIds = roundToolIds
							agent.lastAssistantKey = anthropicSdkSeed.assistantSummaryKey(emittedParts)
							hooks.armIdle()
							hooks.emit({ type: 'done', reason: 'tool_use', ...(explanation !== undefined && { explanation }) })
							return
						}
						break
					}
					case 'error': {
						let e = ev.error ?? {}
						let message = e.message ?? 'Claude Agent SDK stream error'
						hooks.close()
						hooks.emit({ type: 'error', message, status: ERROR_STATUS[e.type], body: JSON.stringify(ev) })
						return
					}
				}
				continue
			}

			if (msg.type === 'result') {
				if (msg.is_error) {
					let parts = [
						...('errors' in msg && Array.isArray(msg.errors) ? msg.errors : []),
						...('result' in msg && typeof msg.result === 'string' && msg.result ? [msg.result] : []),
					]
					let tail = agent.stderr.join('').trim()
					let message = parts.join('\n').trim() || tail || `Claude Agent SDK error (${msg.subtype})`
					let info = classifyError(message, rejectedUntil)
					hooks.close()
					hooks.emit({
						type: 'error',
						message,
						...info,
						body: tail ? `${JSON.stringify(msg)}\n${tail}` : JSON.stringify(msg),
					})
					return
				}
				agent.expectedToolIds = []
				agent.lastAssistantKey = anthropicSdkSeed.assistantSummaryKey(emittedParts)
				hooks.armIdle()
				hooks.emit({ type: 'done', reason: reason ?? 'end', ...(explanation !== undefined && { explanation }) })
				return
			}
		}
	} catch (err: any) {
		let tail = agent.stderr.join('').trim()
		let message = err instanceof Error ? err.message : String(err)
		if (tail && !message.includes(tail)) message += `\n${tail}`
		let info = classifyError(message, rejectedUntil)
		hooks.close()
		if (!signal?.aborted) hooks.emit({ type: 'error', message, ...info, ...(tail && { body: tail }) })
	} finally {
		signal?.removeEventListener('abort', onAbort)
	}
}

export const anthropicSdkStream = { mapEffort, mapUsage, observeRateLimit, classifyError, runRound }
