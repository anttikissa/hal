// Provider interface and the shared HTTP/SSE plumbing behind it. A
// provider only maps a neutral request to one HTTP request and parses
// SSE messages back into stream events; fetch, SSE framing, timeouts
// and abort live here once. Wire mappings: tasks/7f/mapping.md.

import { blocks, type ErrorEvent, type Message, type StreamEvent } from '../common/blocks.ts'
import { clock } from './clock.ts'
import { limits } from './limits.ts'
import { usage } from './usage.ts'
import { auth } from './auth.ts'
import { statusUsage } from './status-usage.ts'
import type { Capability } from './model-effort.ts'
import { tokenEstimates } from '../common/token-estimates.ts'
import { tokenCalibration } from './token-calibration.ts'

export type ToolDef = { name: string; description: string; inputSchema: Record<string, unknown> }

export type ProviderRequest = {
	// Model name without the "provider/" prefix.
	model: string
	effort?: string
	system?: string
	messages: Message[]
	tools?: ToolDef[]
	allowHostedTools?: boolean
	maxTokens?: number
	image?: (blob: string) => ProviderImage | undefined
	// The session the request is for, for providers that want it.
	sessionId?: string
	cacheId?: string
}

// `account` names the credentials used, for providers with several
// (rate limits are per account; a 401 is reported back by name).
// `encoding` compresses the body, for endpoints verified to accept it:
// HTTP re-sends the whole conversation every round. `parse` replaces
// the provider's parser for a gateway that speaks several protocols.
export type HttpRequest = {
	url: string
	headers: Record<string, string>
	body: unknown
	account?: string
	encoding?: 'zstd' | 'gzip'
	parse?: Provider['parse']
	json?: (text: string) => Iterable<StreamEvent>
}

type Failure = NonNullable<ErrorEvent['failure']>

// One server-sent event. `data` stays text: not every stream is all
// JSON (Chat Completions ends with "[DONE]").
export type SseMessage = { event: string | undefined; data: string }

export type Provider = {
	// May be async, e.g. to refresh credentials; throwing becomes an error
	// event, keeping the error's `failure` and `retryAt` if it has them.
	request(req: ProviderRequest): HttpRequest | Promise<HttpRequest>
	imageProtocol?: 'anthropic' | 'openai' | 'gemini' | false
	// The account's credentials were rejected (401).
	rejected?(account: string): string | void
	// The account (a paid key) has no credits left.
	spent?(account: string): void
	// The request's stream over another transport (a WebSocket), as SSE
	// bytes; undefined sends it over HTTP.
	open?(http: HttpRequest, req: ProviderRequest, signal?: AbortSignal): Promise<ReadableStream<Uint8Array> | undefined>
	// Provider runs tools inside one long turn; soft-steer messages interrupt
	// the stream so the provider can inject them into the running turn.
	inTurnSteer?: boolean
	// Provider executes side-effectful tools itself, so Hal must not
	// automatically retry failed provider rounds.
	noAutoRetry?: boolean
	// Provider owns its own conversation context; before it reports usage,
	// Hal shows context as unknown instead of 0.
	externalContext?: boolean
	// Whether a rate-limited, broken or held account hands the session to
	// another login of this provider. Default true; agy sets it false
	// because its terms forbid pooling entitlements.
	rotateAccounts?: boolean
	// Optional lifecycle hooks for providers that run per-session processes.
	stop?(sessionId: string): void
	stopAll?(): void
	// Should end with done or error; shared code adds an error if not.
	parse(messages: AsyncIterable<SseMessage>): AsyncIterable<StreamEvent>
	available?(): boolean
	// The model names it offers (without "provider/"), for the picker.
	models?(signal: AbortSignal): Promise<string[]>
	// Non-secret identity of the credentials behind a model catalog.
	modelsKey?(): string
	// Built-in model names, offered beside the models.dev cache's when
	// the provider's own list is unavailable.
	known?(): string[]
	// Input tokens `model` takes here, when the account caps it below
	// what models.dev says (a ChatGPT subscription).
	contextWindow?(model: string): number | undefined
	// The reasoning effort a request for `model` sets, if it sets one:
	// block headers show it (task hp).
	effort?(model: string): string | undefined
	// Display name for `model` when the provider supplies its own catalog.
	displayName?(model: string): string | undefined
	capability?(model: string): Capability | undefined
}

class Canceled extends Error {}

function encode(json: string, encoding: HttpRequest['encoding']): BodyInit {
	if (encoding === 'zstd') return Bun.zstdCompressSync(json) as Uint8Array<ArrayBuffer>
	if (encoding === 'gzip') return Bun.gzipSync(json) as Uint8Array<ArrayBuffer>
	return json
}

// Providers reject lone surrogates (half an emoji, e.g. from a cut
// tool output); one in history would fail every later request.
// Tested once, then the tests were deleted. If you change this code,
// first write tests for: lone high and low surrogates, intact pairs.
function requestJson(body: unknown): string {
	return JSON.stringify(body, (_, v) => (typeof v === 'string' ? v.toWellFormed() : v))
}

// Read one chunk, failing on abort or when no data arrives in time, so
// a half-dead connection cannot hang a turn forever.
async function read(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal) {
	if (signal?.aborted) throw new Canceled()
	let timer: ReturnType<typeof setTimeout> | undefined
	let onAbort: (() => void) | undefined
	let ms = provider.streamTimeoutMs
	let stop = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`Stream read timed out (no data for ${ms}ms)`)), ms)
		onAbort = () => reject(new Canceled())
		signal?.addEventListener('abort', onAbort)
	})
	try {
		return await Promise.race([reader.read(), stop])
	} finally {
		clearTimeout(timer)
		signal?.removeEventListener('abort', onAbort!)
	}
}

// Split a byte stream into SSE messages (WHATWG framing: event/data
// fields, multi-line data, CR/LF/CRLF, comments). Cancels the body when
// the consumer stops early.
async function* sse(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SseMessage> {
	let reader = body.getReader() as ReadableStreamDefaultReader<Uint8Array>
	let decoder = new TextDecoder()
	let buf = ''
	let event: string | undefined
	let data: string[] = []
	let dispatch = (): SseMessage | undefined => {
		let msg = data.length ? { event, data: data.join('\n') } : undefined
		event = undefined
		data = []
		return msg
	}
	let field = (line: string) => {
		if (line.startsWith(':')) return
		let colon = line.indexOf(':')
		let name = colon < 0 ? line : line.slice(0, colon)
		let value = colon < 0 ? '' : line.slice(colon + 1)
		if (value.startsWith(' ')) value = value.slice(1)
		if (name === 'event') event = value
		else if (name === 'data') data.push(value)
	}
	try {
		while (true) {
			let { done, value } = await read(reader, signal).catch((e) => {
				// A dropped or stalled connection: trying again may work.
				if (e instanceof Error && !(e instanceof Canceled)) (e as { failure?: Failure }).failure ??= 'temporary'
				throw e
			})
			buf += done ? decoder.decode() : decoder.decode(value, { stream: true })
			// A trailing \r may be half of \r\n: keep it until more arrives.
			let cut = !done && buf.endsWith('\r') ? buf.length - 1 : buf.length
			let lines = buf.slice(0, cut).split(/\r\n|\r|\n/)
			buf = lines.pop()! + buf.slice(cut)
			for (let line of lines) {
				if (line === '') {
					let msg = dispatch()
					if (msg) yield msg
				} else field(line)
			}
			if (done) {
				if (buf) field(buf)
				let msg = dispatch()
				if (msg) yield msg
				return
			}
		}
	} finally {
		reader.cancel().catch(() => {})
	}
}

function errorText(err: unknown): string {
	if (!(err instanceof Error)) return String(err)
	let code = (err as { code?: unknown }).code
	return code && !err.message.includes(String(code)) ? `${err.message} (${code})` : err.message
}

// What fixes an HTTP failure, if anything does.
function failure(status: number | undefined): Failure | undefined {
	if (status === 429) return 'limited'
	if (status === 401) return 'auth'
	if (status === 408 || (status !== undefined && status >= 500)) return 'temporary'
	return undefined
}

// Out of credits, as OpenAI (insufficient_quota and billing codes, often
// with 429) and Anthropic (400 "credit balance is too low") say it.
function noCredits(e: ErrorEvent): boolean {
	if (e.status === 402) return true
	return /insufficient_quota|billing_hard_limit_reached|billing_not_active|credit balance is too low/i.test(
		`${e.body ?? ''} ${e.message}`,
	)
}

// The model is refused for this account's plan, not for everyone: OpenAI
// answers 400 "model is not supported when using Codex with a ChatGPT
// account" once a subscription lapses to free.
function notOnAccount(e: ErrorEvent): boolean {
	return (
		(e.status === 400 || e.status === 403) &&
		/not supported when using Codex with a ChatGPT account/i.test(`${e.body ?? ''} ${e.message}`)
	)
}

// The provider's own words from an error body, for the user.
function detail(body: string): string {
	try {
		let v = JSON.parse(body)
		let m = v?.error?.message ?? v?.message ?? (typeof v?.error === 'string' ? v.error : undefined)
		if (typeof m === 'string') return m
	} catch {}
	return body.trim().replace(/\s+/g, ' ').slice(0, 300)
}

// When a rate limit lifts (epoch ms), from whichever of retry-after
// (seconds or a date), Anthropic's unified reset (unix seconds) or a
// reset in the body (OpenAI usage limits: wrapped in `error` over HTTP,
// bare in a stream error) says latest.
function resetAt(headers: Headers, body: string): number | undefined {
	let now = clock.now()
	let times: number[] = []
	let after = headers.get('retry-after')
	if (after) times.push(/^\d+(\.\d+)?$/.test(after.trim()) ? now + Number(after) * 1000 : Date.parse(after))
	let unified = Number(headers.get('anthropic-ratelimit-unified-reset') ?? NaN)
	if (unified > 0) times.push(unified * 1000)
	try {
		let v = JSON.parse(body)
		let e = typeof v?.error === 'object' ? v.error : v
		if (typeof e?.resets_at === 'number') times.push(e.resets_at * 1000)
		if (typeof e?.resets_in_seconds === 'number') times.push(now + e.resets_in_seconds * 1000)
	} catch {}
	let valid = times.filter((t) => Number.isFinite(t))
	return valid.length ? Math.max(...valid) : undefined
}

// Classifies a failed round and remembers what it teaches: a rate
// limit (per account, or per model for providers without accounts)
// and rejected credentials. With an account, the limit is that
// account's: retry at once, which picks the next one (auth.ts).
// Names the subscription account behind a failure, and its plan. A
// rejected request re-reads the plan so a lapsed subscription (plus →
// free) shows as the cause, not just a refused model.
async function who(kind: string, name: string | undefined, status: number): Promise<string> {
	if (!name) return ''
	if (kind !== 'openai' && kind !== 'anthropic') return ` (${name})`
	let find = () => auth.all(kind).list.find((a) => a.name === name)
	let account = find()
	if (!account) return ` (${name})`
	let changed =
		kind === 'openai' && (status === 400 || status === 403)
			? await statusUsage.refresh(kind, account).catch(() => undefined)
			: undefined
	let entry = find()?.entry ?? account.entry
	let label = [entry.email ?? name, entry.plan].filter(Boolean).join(', ')
	return ` (${label}${changed ? `; plan changed ${changed}` : ''})`
}

// When the account's spent usage windows (100% used) reset, if any:
// the 429 itself may not say, and guessing a minute retries the
// account every minute for hours.
function spentUntil(kind: string, account: string): number | undefined {
	let times = Object.values(usage.windows(kind, account))
		.filter((w) => w.used >= 100 && w.resets)
		.map((w) => Date.parse(w.resets!))
	return times.length ? Math.max(...times) : undefined
}

function failed(p: Provider, modelId: string, account: string | undefined, e: ErrorEvent, reset?: number): ErrorEvent {
	e.failure ??= provider.failure(e.status)
	let now = clock.now()
	if (account && p.spent && provider.noCredits(e)) {
		// Not a rate limit: waiting will not refill it. Set the account
		// aside and retry at once on the next, or block on login.
		p.spent(account)
		e.failure = 'auth'
		e.retryAt = now
		return e
	}
	if (account && provider.notOnAccount(e)) {
		// Preserve the access error while trying the remaining accounts.
		limits.set(limits.key(modelId, account), now + provider.planLimitMs, [e.message, e.body].filter(Boolean).join('\n'))
		e.failure = 'auth'
		e.retryAt = now
		return e
	}
	if (e.status === 429) {
		if (account) {
			// A subscription's models share one quota, except a model with
			// its own credits (Anthropic credits_required: Fable).
			let own = /credits_required/.test(e.body ?? '') ? modelId : modelId.split('/')[0]!
			let kind = modelId.split('/')[0]!
			let until = reset ?? spentUntil(kind, account) ?? now + provider.accountLimitMs
			limits.set(limits.key(own, account), until)
			let entry =
				kind === 'openai' || kind === 'anthropic'
					? auth.all(kind).list.find((a) => a.name === account)?.entry
					: undefined
			e.limited = { account: entry?.email ?? account, until }
			e.retryAt = now
		} else if (reset !== undefined) {
			limits.set(limits.key(modelId), reset)
			e.retryAt = reset
		}
	}
	if (e.status === 401 && account && p.rejected) {
		let instruction = p.rejected(account)
		if (instruction) e.message += `\n${instruction}`
		else e.retryAt = now
	}
	return e
}

// Stream one model turn. Always yields exactly one terminal event (done
// or error) last, and never throws.
async function* stream(
	modelId: string,
	input: Omit<ProviderRequest, 'model'>,
	signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
	let canceled: ErrorEvent = { type: 'error', message: 'Canceled', canceled: true }
	let id = blocks.parseModelId(modelId)
	if (!id) {
		yield { type: 'error', message: `Model id must be provider/model, got '${modelId}'` }
		return
	}
	let p: Provider | undefined
	try {
		p = Object.hasOwn(provider.state.providers, id.provider) ? provider.state.providers[id.provider] : undefined
	} catch (e) {
		yield { type: 'error', message: errorText(e) }
		return
	}
	if (!p) {
		let known = Object.keys(provider.state.providers).join(', ') || 'none'
		yield { type: 'error', message: `Unknown provider '${id.provider}' (known: ${known})` }
		return
	}
	// A connection open while the machine slept is usually dead with no
	// error to show for it: drop it (guard for laptop sleep).
	let conn = new AbortController()
	let slept = false
	let stopConn = () => conn.abort()
	signal?.addEventListener('abort', stopConn)
	let offWake = clock.onWake(() => {
		slept = true
		conn.abort()
	})
	try {
		let http = await p.request({ ...input, model: id.model })
		if (signal?.aborted) throw new Canceled()
		let limited = http.account ? limits.on(modelId, http.account) : limits.until(limits.key(modelId))
		if (limited) {
			yield { type: 'error', message: `${modelId} is rate limited`, failure: 'limited', retryAt: limited }
			return
		}
		let socket = await p.open?.(http, { ...input, model: id.model }, signal)
		let res: Response
		try {
			res = socket
				? new Response(socket)
				: await provider.fetch(http.url, {
						method: 'POST',
						headers: {
							'content-type': 'application/json',
							...(http.encoding && { 'content-encoding': http.encoding }),
							...http.headers,
						},
						body: encode(provider.requestJson(http.body), http.encoding),
						signal: conn.signal,
					})
		} catch (e) {
			if (e instanceof Error) (e as { failure?: Failure }).failure ??= 'temporary'
			throw e
		}
		usage.observe(id.provider, http.account, res.headers)
		if (!res.ok || !res.body) {
			let body = await res.text()
			let message = `HTTP ${res.status} from ${id.provider}${await who(id.provider, http.account, res.status)}`
			let text = provider.detail(body)
			if (text) message += `: ${text}`
			// OpenCode Go answers 403 "Endpoint is unavailable" when the
			// upstream model refuses the conversation's content.
			if (res.status === 403 && /Endpoint is unavailable/.test(text))
				message += ' (The upstream model likely refused this conversation; try another model or provider.)'
			yield failed(
				p,
				modelId,
				http.account,
				{ type: 'error', message, status: res.status, body },
				provider.resetAt(res.headers, body),
			)
			return
		}
		let counted: { input?: number; cacheRead?: number; cacheWrite?: number } = {}
		let events = http.json ? http.json(await res.text()) : (http.parse ?? p.parse)(provider.sse(res.body, conn.signal))
		for await (let event of events) {
			if (signal?.aborted) throw new Canceled()
			if (event.type === 'error') {
				// Name the account, as an HTTP failure does: rotation tries several.
				event.message += await who(id.provider, http.account, event.status ?? 0)
				yield failed(
					p,
					modelId,
					http.account,
					event,
					provider.resetAt(new Headers(), event.body ?? '') ?? event.retryAt,
				)
				return
			}
			if (event.type === 'usage') {
				Object.assign(counted, event.usage)
				if (http.account) event = { ...event, account: http.account }
			}
			if (
				event.type === 'done' &&
				!input.messages.some((m) =>
					m.blocks.some((b) => b.type === 'image' || (b.type === 'tool_result' && blocks.resultImages(b).length)),
				)
			) {
				let chars = tokenEstimates.characters(
					input.messages,
					(input.system?.length ?? 0) + JSON.stringify(input.tools ?? []).length,
				)
				tokenCalibration.observe(
					modelId,
					chars,
					(counted.input ?? 0) + (counted.cacheRead ?? 0) + (counted.cacheWrite ?? 0),
				)
			}
			yield event
			if (event.type === 'done') return
		}
		if (signal?.aborted) throw new Canceled()
		yield { type: 'error', message: `Stream from ${id.provider} ended without finishing`, failure: 'temporary' }
	} catch (err) {
		if (signal?.aborted) yield canceled
		else if (slept) yield { type: 'error', message: 'connection lost (the computer slept)', failure: 'temporary' }
		else if (err instanceof Canceled) yield canceled
		else {
			let e: ErrorEvent = { type: 'error', message: errorText(err) }
			let { failure, retryAt } = err as { failure?: Failure; retryAt?: number }
			if (failure) e.failure = failure
			if (typeof retryAt === 'number') e.retryAt = retryAt
			yield e
		}
	} finally {
		offWake()
		signal?.removeEventListener('abort', stopConn)
	}
}

function register(name: string, p: Provider): void {
	provider.state.providers[name] = p
}

export type ProviderImage = { mediaType: string; data: string }

export const provider = {
	// Told to the model in place of an image a request cannot carry.
	imageNote: (why: string): string => `<hal-note>An image was attached here, but ${why}.</hal-note>`,
	state: { providers: {} as Record<string, Provider> },
	// Longest silence tolerated mid-stream; chunks normally arrive every ~100ms.
	streamTimeoutMs: 120_000,
	// How long an account that hit 429 without a reset time is skipped.
	accountLimitMs: 60_000,
	// How long an account stays aside for a model its plan refuses.
	planLimitMs: 3_600_000,
	fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
	register,
	failure,
	noCredits,
	notOnAccount,
	detail,
	resetAt,
	sse,
	requestJson,
	stream,
}
