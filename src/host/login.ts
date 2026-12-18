// /login claude: runs Claude Code's own `claude auth login --claudeai`
// with an owner-only CLAUDE_CONFIG_DIR under <home>/secrets/claude-sdk/<id>/
// so Claude Code keeps its credentials in its own folder while Hal records
// only `{ claudeSdk, email?, plan? }` in secrets/auth.ason.
// The child process stays alive between showing the URL and receiving the
// pasted authorization code (in memory: a restart expires the prompt).
// Errors never echo the pasted code. Also holds login.save(), shared with
// /login chatgpt (login-chatgpt.ts).

import { chmodSync, existsSync, mkdirSync, rmSync } from 'fs'
import { join } from 'path'
import { auth, type Kind } from './auth.ts'
import { limits } from './limits.ts'
import { liveFiles } from './live-file.ts'
import { paths } from './paths.ts'
import { secrets } from './secrets.ts'
import { slash } from './slash.ts'

type Entry = Record<string, any>

type Pending = {
	sessionId?: string
	id: string
	dir: string
	proc: ReturnType<typeof Bun.spawn>
	stdout: string
	stderr: string
	outDone: Promise<void>
	errDone: Promise<void>
	timer: ReturnType<typeof setTimeout>
}

const state = {
	pending: new Map<string, Pending>(),
	hooked: false,
}

// Path to the bundled Claude Code CLI binary shipped by the Agent SDK's
// platform optional dependency, or 'claude' if not found locally.
function claudeBinary(): string {
	let base = join(paths.repoRoot(), 'node_modules', '@anthropic-ai')
	let plat = process.platform
	let arch = process.arch
	let ext = plat === 'win32' ? '.exe' : ''
	for (let suffix of [`${plat}-${arch}`, `${plat}-${arch}-musl`]) {
		let candidate = join(base, `claude-agent-sdk-${suffix}`, `claude${ext}`)
		if (existsSync(candidate)) return candidate
	}
	return 'claude'
}

function command(): string[] {
	return [login.claudeBinary()]
}

function cleanupDir(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true })
	} catch {}
}

function kill(entry: Pending, removeDir: boolean): void {
	clearTimeout(entry.timer)
	try {
		entry.proc.kill()
	} catch {}
	if (removeDir) cleanupDir(entry.dir)
}

function cancel(id?: string): void {
	if (id !== undefined) {
		let entry = state.pending.get(id)
		if (!entry) return
		state.pending.delete(id)
		kill(entry, true)
		return
	}
	for (let [k, entry] of state.pending) {
		state.pending.delete(k)
		kill(entry, true)
	}
}

function cancelSession(sessionId: string): void {
	for (let [k, entry] of state.pending) {
		if (entry.sessionId !== sessionId) continue
		state.pending.delete(k)
		kill(entry, true)
	}
}

function ensureHook(): void {
	if (state.hooked) return
	state.hooked = true
	slash.state.dismissed.add((sessionId) => login.cancelSession(sessionId))
}

function redact(text: string, secret: string): string {
	let out = text
	if (secret) out = out.split(secret).join('<redacted>')
	return out.replace(/([?&]code=)[^&\s]+/gi, '$1<redacted>')
}

// Adds the login to this home's credentials file as a `kind` account,
// replacing the entry with the same identity (anthropic claudeSdk: email
// or folder id, dropping legacy OAuth fields; openai: ChatGPT accountId);
// creates the file (0600) if there is none.
function save(entry: Entry, kind: Kind = 'anthropic'): void {
	let path = paths.authFile()
	let created = !existsSync(path)
	let data: Entry = created ? secrets.file(path, {}, { watch: false }) : auth.store()
	let old = data[kind]
	let list: Entry[] = old === undefined ? [] : Array.isArray(old) ? old : [old]
	let same =
		kind === 'anthropic' && entry.claudeSdk
			? list.findIndex(
					(e) =>
						(entry.email && e?.email === entry.email && !e?.apiKey) ||
						(e?.claudeSdk && e.claudeSdk === entry.claudeSdk),
				)
			: (() => {
					let id = kind === 'openai' ? 'accountId' : 'email'
					return entry[id] ? list.findIndex((e) => e?.[id] === entry[id]) : -1
				})()
	if (same >= 0) {
		let prev = list[same]
		list[same] = entry.claudeSdk ? { ...entry } : { ...prev, ...entry }
		if (entry.claudeSdk && prev?.claudeSdk && prev.claudeSdk !== entry.claudeSdk)
			cleanupDir(paths.claudeSdkDir(prev.claudeSdk))
	} else list.push(entry)
	data[kind] = list.length === 1 ? list[0] : list
	liveFiles.save(data)
	if (created) liveFiles.close(data)
	// The name auth.all gives this account; its old limits no longer hold.
	let i = same >= 0 ? same : list.length - 1
	limits.forget(kind, auth.accountName(kind, list[i] ?? {}, i))
}

// Spawns `claude auth login --claudeai` in a fresh owner-only folder and
// waits until it prints the claude.ai sign-in URL.
async function start(sessionId?: string): Promise<{ id: string; url: string }> {
	ensureHook()
	if (sessionId) login.cancelSession(sessionId)
	paths.init()
	let parent = paths.claudeSdkDir()
	mkdirSync(parent, { recursive: true, mode: 0o700 })
	chmodSync(parent, 0o700)
	let id = crypto.randomUUID().slice(0, 8)
	let dir = paths.claudeSdkDir(id)
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	chmodSync(dir, 0o700)
	let proc: ReturnType<typeof Bun.spawn>
	try {
		proc = Bun.spawn([...login.command(), 'auth', 'login', '--claudeai'], {
			env: { ...process.env, CLAUDE_CONFIG_DIR: dir, BROWSER: 'false' },
			stdin: 'pipe',
			stdout: 'pipe',
			stderr: 'pipe',
		})
	} catch (e) {
		cleanupDir(dir)
		throw new Error(`Claude login failed to start: ${e instanceof Error ? e.message : e}`)
	}
	let entry: Pending = {
		sessionId,
		id,
		dir,
		proc,
		stdout: '',
		stderr: '',
		outDone: Promise.resolve(),
		errDone: Promise.resolve(),
		timer: setTimeout(() => login.cancel(id), login.timeoutMs),
	}
	entry.timer.unref?.()

	let urlReady = Promise.withResolvers<string>()
	let checkUrl = (buf: string) => {
		let m = /https:\/\/[^\s\p{Cc}]+/u.exec(buf)
		if (m && /[\r\n]/.test(buf.slice(m.index + m[0].length))) urlReady.resolve(m[0])
	}
	let drain = async (stream: ReadableStream<Uint8Array>, onChunk: (text: string) => void) => {
		let decoder = new TextDecoder()
		for await (let chunk of stream) onChunk(decoder.decode(chunk, { stream: true }))
		let tail = decoder.decode()
		if (tail) onChunk(tail)
	}
	entry.outDone = drain(proc.stdout as ReadableStream<Uint8Array>, (text) => {
		entry.stdout += text
		checkUrl(entry.stdout)
	})
	entry.errDone = drain(proc.stderr as ReadableStream<Uint8Array>, (text) => {
		entry.stderr += text
		checkUrl(entry.stderr)
	})
	void proc.exited.then(async (code) => {
		await Promise.all([entry.outDone.catch(() => {}), entry.errDone.catch(() => {})])
		let detail = [entry.stdout.trim(), entry.stderr.trim()].filter(Boolean).join('\n')
		urlReady.reject(
			new Error(`Claude login exited before printing a URL (code ${code})${detail ? `:\n${detail}` : ''}`),
		)
	})

	let startTimer = setTimeout(
		() => urlReady.reject(new Error('Claude login timed out waiting for sign-in URL')),
		login.startTimeoutMs,
	)
	startTimer.unref?.()
	try {
		let url = await urlReady.promise
		state.pending.set(id, entry)
		return { id, url }
	} catch (e) {
		kill(entry, true)
		throw e
	} finally {
		clearTimeout(startTimer)
	}
}

async function readStatus(dir: string): Promise<{ loggedIn?: boolean; email?: string; plan?: string }> {
	let proc: ReturnType<typeof Bun.spawn>
	try {
		proc = Bun.spawn([...login.command(), 'auth', 'status', '--json'], {
			env: { ...process.env, CLAUDE_CONFIG_DIR: dir },
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		})
	} catch {
		return {}
	}
	let timer: ReturnType<typeof setTimeout> | undefined
	let timedOut = new Promise<number>((resolve) => {
		timer = setTimeout(() => {
			try {
				proc.kill()
			} catch {}
			resolve(-1)
		}, 5_000)
		timer.unref?.()
	})
	try {
		let code = await Promise.race([proc.exited, timedOut])
		if (code !== 0) return {}
		let raw = await new Response(proc.stdout as ReadableStream<Uint8Array>).text()
		let parsed = JSON.parse(raw)
		if (!parsed || typeof parsed !== 'object') return {}
		let email = typeof parsed.email === 'string' && parsed.email.includes('@') ? parsed.email.trim() : undefined
		let plan =
			typeof parsed.subscriptionType === 'string' && /^[\w -]{1,32}$/.test(parsed.subscriptionType)
				? parsed.subscriptionType
				: undefined
		return { loggedIn: parsed.loggedIn, email, plan }
	} catch {
		return {}
	} finally {
		clearTimeout(timer)
	}
}

// Sends the pasted code to the waiting `claude auth login` process, reads
// the account's email via `claude auth status --json`, and records the
// folder in secrets/auth.ason.
async function finish(id: string, pasted: string): Promise<string> {
	try {
		let entry = state.pending.get(id)
		if (!entry) throw new Error('Claude login expired; run /login claude again')
		state.pending.delete(id)
		clearTimeout(entry.timer)
		let code = pasted.trim()
		if (entry.proc.exitCode === null) {
			if (!code) {
				kill(entry, true)
				throw new Error('no code given; run /login claude again')
			}
			try {
				let stdin = entry.proc.stdin as import('bun').FileSink
				stdin.write(`${code}\n`)
				stdin.flush()
				stdin.end()
			} catch (e) {
				kill(entry, true)
				throw new Error(redact(`Claude login could not send code: ${e instanceof Error ? e.message : e}`, code))
			}
		}
		let finishTimer: ReturnType<typeof setTimeout> | undefined
		let timedOut = new Promise<never>((_, reject) => {
			finishTimer = setTimeout(() => {
				kill(entry, true)
				reject(new Error('Claude login timed out after submitting the code; run /login claude again'))
			}, login.finishTimeoutMs)
			finishTimer.unref?.()
		})
		let exitCode: number
		try {
			exitCode = await Promise.race([entry.proc.exited, timedOut])
			await Promise.all([entry.outDone.catch(() => {}), entry.errDone.catch(() => {})])
		} finally {
			clearTimeout(finishTimer)
		}
		if (exitCode !== 0) {
			cleanupDir(entry.dir)
			let detail = [entry.stderr.trim(), entry.stdout.trim()].filter(Boolean).join('\n')
			throw new Error(redact(`Claude login failed (code ${exitCode})${detail ? `:\n${detail}` : ''}`, code))
		}
		let status = await readStatus(entry.dir)
		if (status.loggedIn === false) {
			cleanupDir(entry.dir)
			throw new Error('Claude login did not complete; run /login claude again')
		}
		let email = status.email ?? /Logged in as ([^\r\n]+?)\.?(?:\r?\n|$)/.exec(entry.stdout)?.[1]?.trim()
		let record: Entry = { claudeSdk: entry.id, ...(email && { email }), ...(status.plan && { plan: status.plan }) }
		login.save(record, 'anthropic')
		let fp = auth.fingerprint(record)
		auth.state.broken.delete(fp)
		for (let key of auth.state.told) if (key.endsWith(` ${fp}`)) auth.state.told.delete(key)
		return email ?? entry.id
	} finally {
		auth.state.logins++
	}
}

export const login = {
	state,
	timeoutMs: 15 * 60_000,
	startTimeoutMs: 15_000,
	finishTimeoutMs: 60_000,
	claudeBinary,
	command,
	start,
	finish,
	cancel,
	cancelSession,
	save,
}
