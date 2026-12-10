// image: makes an image for any model. Most models have no image tool of
// their own, so Hal drives one: OpenAI's hosted image generation (ChatGPT
// sign-in or API key), then Antigravity's image generator. It skips
// rate-limited accounts and falls through to the next backend.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, isAbsolute, join, resolve } from 'path'
import { imageDimensions } from '../../common/image-dimensions.ts'
import { usageWindows } from '../../common/usage-windows.ts'
import { agy } from '../agy.ts'
import { agyAccounts, type AgyAccount } from '../agy-accounts.ts'
import { clients } from '../clients.ts'
import { clock } from '../clock.ts'
import { limits } from '../limits.ts'
import { openai } from '../openai.ts'
import { provider } from '../provider.ts'
import type { Tool, ToolContext, ToolOutput } from '../tools.ts'

const inPrompt = false
const summary = 'make an image from a prompt'
const help = `## IMAGE

Make an image from a text prompt. Saves it and attaches it.
IMAGE { out?, size? }
!!START
<prompt>
!!END
	out?: string     file path; default /tmp/hal-image-<time>.png
	size?: string    square | landscape | portrait (default square)
- Tries OpenAI (ChatGPT sign-in or API key), then Antigravity, skipping rate-limited accounts.
- Describe the whole image: subject, style, light, framing. A call takes 20-60 s.`

const sizes: Record<string, string> = { square: '1024x1024', landscape: '1536x1024', portrait: '1024x1536' }

const parameters = {
	type: 'object',
	properties: {
		prompt: { type: 'string' },
		out: { type: 'string' },
		size: { type: 'string', enum: Object.keys(sizes) },
	},
	required: ['prompt'],
}

const syntax = { usage: ['IMAGE { out?, size? }'], block: 'prompt' }

// Small, fast model that only drives the hosted image tool.
const openaiModel = 'gpt-6-luna'
const agyTimeoutMs = 300_000

export type ImageJob = { prompt: string; size: string; signal: AbortSignal; sessionId: string }
export type ImageMade = { bytes: Uint8Array; by: string }

// A backend's failure; `until` (epoch ms) when it is rate limited.
export class ImageSkip extends Error {
	until?: number
	constructor(message: string, until?: number) {
		super(message)
		this.until = until
	}
}

// OpenAI Responses with the hosted image_generation tool. openai.request
// picks the account (skipping limited ones) and the endpoint: Codex for a
// ChatGPT sign-in, api.openai.com for a key.
async function viaOpenai(job: ImageJob): Promise<ImageMade> {
	let http
	try {
		http = await openai.request({
			model: openaiModel,
			sessionId: job.sessionId,
			messages: [{ role: 'user', blocks: [{ type: 'text', text: `${job.prompt}\n\nSize: ${job.size}.` }] }],
		})
	} catch (e) {
		let err = e as { message?: string; retryAt?: number }
		throw new ImageSkip(`OpenAI: ${err.message ?? e}`, err.retryAt)
	}
	let who = http.account ? ` (${http.account})` : ''
	let body = http.body as Record<string, unknown>
	body.tools = [{ type: 'image_generation', output_format: 'png', size: job.size }]
	body.tool_choice = { type: 'image_generation' }
	delete body.text
	let json = JSON.stringify(body)
	let res = await provider.fetch(http.url, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			...(http.encoding && { 'content-encoding': http.encoding }),
			...http.headers,
		},
		body: http.encoding === 'zstd' ? (Bun.zstdCompressSync(json) as Uint8Array<ArrayBuffer>) : json,
		signal: job.signal,
	})
	const failed = (status: number, text: string, headers = new Headers()): ImageSkip => {
		if (status !== 429) return new ImageSkip(`OpenAI${who}: HTTP ${status}: ${provider.detail(text)}`)
		let until = provider.resetAt(headers, text) ?? clock.now() + provider.accountLimitMs
		if (http.account) limits.set(limits.key('openai', http.account), until)
		return new ImageSkip(`OpenAI${who}: rate limited: ${provider.detail(text)}`, until)
	}
	if (!res.ok || !res.body) throw failed(res.status, await res.text(), res.headers)
	for await (let m of provider.sse(res.body, job.signal)) {
		let ev: any
		try {
			ev = JSON.parse(m.data)
		} catch {
			continue
		}
		if (ev.type === 'response.output_item.done' && ev.item?.type === 'image_generation_call') {
			if (typeof ev.item.result !== 'string' || !ev.item.result)
				throw new ImageSkip(`OpenAI${who}: image ${ev.item.status ?? 'failed'}`)
			return { bytes: Buffer.from(ev.item.result, 'base64'), by: `OpenAI${who}` }
		}
		if (ev.type === 'response.failed' || ev.type === 'error') {
			let e = ev.response?.error ?? ev.error ?? ev
			throw failed(/rate_limit|usage_limit/.test(`${e?.code} ${e?.type}`) ? 429 : 500, JSON.stringify(e))
		}
	}
	throw new ImageSkip(`OpenAI${who}: the answer had no image`)
}

// Antigravity's agent delegates to its image-generator subagent and
// saves the file itself; it reports quota as text.
async function viaAgy(job: ImageJob): Promise<ImageMade> {
	let accounts: AgyAccount[]
	try {
		accounts = agyAccounts.list()
	} catch (e) {
		throw new ImageSkip(`Antigravity: ${e instanceof Error ? e.message : e}`)
	}
	if (!accounts.length) throw new ImageSkip('Antigravity: no login (run /login agy)')
	let reasons: string[] = []
	let untils: number[] = []
	for (let account of accounts) {
		let until = limits.on('agy/image', account.name)
		if (until) {
			reasons.push(`${account.name}: rate limited`)
			untils.push(until)
			continue
		}
		try {
			return { bytes: await tool.agyRun(job, account), by: `Antigravity (${account.name})` }
		} catch (e) {
			if (job.signal.aborted) throw e
			let s = e instanceof ImageSkip ? e : new ImageSkip(e instanceof Error ? e.message : String(e))
			if (s.until) {
				limits.set(limits.key('agy/image', account.name), s.until)
				untils.push(s.until)
			}
			reasons.push(`${account.name}: ${s.message}`)
		}
	}
	let allLimited = untils.length === accounts.length
	throw new ImageSkip(`Antigravity: ${reasons.join('; ')}`, allLimited ? Math.min(...untils) : undefined)
}

// Quota as agy words it: its own banner, or the image subagent's 429.
function agyQuota(text: string): number | undefined {
	let banner = agyAccounts.quota(text)
	if (banner) return clock.now() + banner.resetsIn * 1000
	if (!/RESOURCE_EXHAUSTED|ResourceExhausted|HTTP 429|quota exceeded/i.test(text)) return undefined
	let m = /reset after ((?:\d+h)?(?:\d+m)?(?:\d+s)?)/.exec(text)
	let part = (unit: string) => Number(new RegExp(`(\\d+)${unit}`).exec(m?.[1] ?? '')?.[1] ?? 0)
	let seconds = part('h') * 3600 + part('m') * 60 + part('s')
	return clock.now() + (seconds || 60) * 1000
}

// One throwaway agy ACP process per image, outside any Hal session.
async function agyRun(job: ImageJob, account: AgyAccount): Promise<Uint8Array> {
	let dir = `/tmp/hal-image-agy-${process.pid}-${clock.now()}`
	mkdirSync(dir, { recursive: true })
	let target = join(dir, 'image.png')
	let args = [...agy.command(), 'acp', '--disable-telemetry', '--dangerously-skip-permissions']
	if (account.geminiDir) args.push('--gemini-dir', account.geminiDir)
	let proc = Bun.spawn(args, {
		cwd: dir,
		// Makes agy read the account's login from its gemini dir.
		env: account.geminiDir ? { ...process.env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' } : process.env,
		stdin: 'pipe',
		stdout: 'pipe',
		stderr: 'ignore',
	})
	let stop = () => proc.kill()
	let timer = setTimeout(stop, agyTimeoutMs)
	job.signal.addEventListener('abort', stop)
	let calls = new Map<number, (m: any) => void>()
	let next = 0
	let text = ''
	let call = (method: string, params: object) =>
		new Promise<any>((done, fail) => {
			let id = ++next
			calls.set(id, (m) =>
				m.error ? fail(new Error(`${method}: ${m.error.message ?? JSON.stringify(m.error)}`)) : done(m.result),
			)
			proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
			proc.stdin.flush()
		})
	let reading = (async () => {
		let buf = ''
		let decoder = new TextDecoder()
		for await (let chunk of proc.stdout) {
			buf += decoder.decode(chunk, { stream: true })
			let lines = buf.split('\n')
			buf = lines.pop()!
			for (let line of lines) {
				let m: any
				try {
					m = JSON.parse(line)
				} catch {
					continue
				}
				let u = m.method === 'session/update' ? m.params?.update : undefined
				if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text
				else if (m.id !== undefined && !m.method) calls.get(m.id)?.(m)
			}
		}
		for (let done of calls.values()) done({ error: { message: 'agy exited' } })
	})()
	try {
		await call('initialize', {
			protocolVersion: 1,
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		})
		let session = await call('session/new', { cwd: dir, mcpServers: [] })
		if (!session?.sessionId) throw new ImageSkip('agy started no session (try /login agy)')
		let shape = Object.keys(sizes).find((k) => sizes[k] === job.size) ?? job.size
		await call('session/prompt', {
			sessionId: session.sessionId,
			prompt: [
				{
					type: 'text',
					text: `Generate exactly one ${shape} image with your image generation tool from this prompt:\n\n${job.prompt}\n\nSave it as ${target}. Reply only with the saved path.`,
				},
			],
		})
		if (existsSync(target)) return readFileSync(target)
		let made = tool.agyNewest(account, session.sessionId)
		if (made) return readFileSync(made)
		let until = tool.agyQuota(text)
		throw new ImageSkip(until ? 'rate limited' : `no image: ${text.trim().slice(-300) || 'empty answer'}`, until)
	} finally {
		clearTimeout(timer)
		job.signal.removeEventListener('abort', stop)
		proc.kill()
		await reading.catch(() => {})
	}
}

// agy keeps generated images in its conversation's brain directory.
function agyNewest(account: AgyAccount, session: string): string | undefined {
	let base = join(account.geminiDir ?? join(homedir(), '.gemini'), 'antigravity-cli/brain', session)
	if (!existsSync(base)) return undefined
	let files = readdirSync(base)
		.filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
		.map((f) => join(base, f))
	return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
}

function mediaType(bytes: Uint8Array): string {
	if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png'
	if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
	return 'image/webp'
}

async function run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
	let prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
	if (!prompt) throw new Error('prompt must be a non-empty string')
	let shape = typeof input.size === 'string' ? input.size : 'square'
	let size = sizes[shape] ?? (Object.values(sizes).includes(shape) ? shape : undefined)
	if (!size) throw new Error(`size must be square, landscape or portrait, got '${shape}'`)
	let out = typeof input.out === 'string' && input.out ? input.out : `/tmp/hal-image-${clock.now()}.png`
	if (out.startsWith('~/')) out = join(homedir(), out.slice(2))
	if (!isAbsolute(out)) out = resolve(ctx.cwd, out)
	let job: ImageJob = { prompt, size, signal: ctx.signal, sessionId: ctx.sessionId }
	let failures: string[] = []
	let untils: number[] = []
	for (let backend of tool.backends) {
		try {
			let made = await backend(job)
			let type = mediaType(made.bytes)
			mkdirSync(dirname(out), { recursive: true })
			writeFileSync(out, made.bytes)
			let dims = imageDimensions.read(Buffer.from(made.bytes), type)
			return {
				text: `Saved ${out}${dims ? ` (${dims.width}x${dims.height})` : ''} by ${made.by}`,
				image: { mediaType: type, data: Buffer.from(made.bytes).toString('base64'), source: out },
			}
		} catch (e) {
			if (ctx.signal.aborted) throw e
			if (e instanceof ImageSkip && e.until) untils.push(e.until)
			failures.push(e instanceof Error ? e.message : String(e))
		}
	}
	let next = untils.length ? Math.min(...untils) : 0
	let zone = clients.timezone(ctx.sessionId)
	let reset = next ? `\nFirst reset: ${usageWindows.reset(new Date(next).toISOString(), clock.now(), zone)}.` : ''
	return { text: `No backend could make the image:\n- ${failures.join('\n- ')}${reset}`, isError: true }
}

export const tool: Tool<ToolOutput> & {
	backends: ((job: ImageJob) => Promise<ImageMade>)[]
	agyRun: typeof agyRun
	agyNewest: typeof agyNewest
	agyQuota: typeof agyQuota
} = {
	name: 'image',
	inPrompt,
	summary,
	help,
	parameters,
	syntax,
	backends: [viaOpenai, viaAgy],
	agyRun,
	agyNewest,
	agyQuota,
	run,
}
