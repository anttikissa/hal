// /login claude (interactive `claude auth login` in an owner-only folder),
// legacy Anthropic OAuth handling, and API keys from the environment.
// Uses a temp home and a tiny fake CLI script; never touches real credentials.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ason } from '../common/ason.ts'
import type { StreamEvent } from '../common/blocks.ts'
import type { Event } from '../common/protocol.ts'
import { auth } from './auth.ts'
import { command } from './commands/login.ts'
import { command as logoutCommand } from './commands/logout.ts'
import { history } from './history.ts'
import { host } from './host.ts'
import { limits } from './limits.ts'
import { liveFiles } from './live-file.ts'
import { login } from './login.ts'
import { paths } from './paths.ts'
import { sessions } from './sessions.ts'
import { status } from './status.ts'
import { statusUsage } from './status-usage.ts'
import { turns } from './turns.ts'

const savedHome = paths.state.home
const saved = { HOME: process.env.HOME, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY }
const orig = {
	pollMs: auth.pollMs,
	stream: turns.stream,
	onError: liveFiles.onError,
	command: login.command,
}
let home = ''
let fakeScript = ''

// Tiny fake `claude` CLI supporting `auth login --claudeai` and `auth status --json`.
const FAKE_CLAUDE = `
const args = process.argv.slice(2)
const dir = process.env.CLAUDE_CONFIG_DIR || ''
const fs = require('fs')
const path = require('path')
if (args[0] === 'auth' && args[1] === 'login') {
	const url = 'https://claude.ai/oauth/authorize?z-fake-state'
	process.stdout.write('Opening browser to sign in...\\nIf the browser did not open, visit: \\x1b]8;;' + url + '\\x07' + url + '\\x1b]8;;\\x07\\nPaste code here if prompted > ')
	let buf = ''
	process.stdin.setEncoding('utf8')
	process.stdin.on('data', (c) => (buf += c))
	process.stdin.on('end', () => {
		const code = buf.trim()
		if (code.startsWith('bad')) {
			process.stdout.write("Couldn't log in: code " + code + " was rejected.\\n")
			process.exit(1)
		}
		const email = code.includes('@') ? code : 'alice@example.com'
		fs.writeFileSync(path.join(dir, 'fake-email.txt'), email)
		process.stdout.write('Logged in as ' + email + '\\nLogin successful.\\n')
		process.exit(0)
	})
} else if (args[0] === 'auth' && args[1] === 'status') {
	const file = path.join(dir, 'fake-email.txt')
	if (!fs.existsSync(file)) {
		console.log(JSON.stringify({ loggedIn: false }))
		process.exit(0)
	}
	const email = fs.readFileSync(file, 'utf8').trim()
	console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email, subscriptionType: 'max' }))
	process.exit(0)
} else {
	process.exit(2)
}
`

beforeEach(() => {
	home = mkdtempSync(`${tmpdir()}/hal-login-`)
	mkdirSync(`${home}/secrets`)
	fakeScript = join(home, 'fake-claude.js')
	writeFileSync(fakeScript, FAKE_CLAUDE)
	paths.state.home = home
	process.env.HOME = `${home}/user`
	delete process.env.ANTHROPIC_API_KEY
	liveFiles.onError = () => {}
	login.command = () => [process.execPath, fakeScript]
})

afterEach(() => {
	login.cancel()
	host.reset()
	sessions.closeAll()
	history.state.running.clear()
	auth.close()
	Object.assign(auth, { pollMs: orig.pollMs })
	Object.assign(turns, { stream: orig.stream })
	login.command = orig.command
	liveFiles.onError = orig.onError
	paths.state.home = savedHome
	for (let [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k]
		else process.env[k] = v
	}
	rmSync(home, { recursive: true, force: true })
})

const file = () => `${home}/secrets/auth.ason`
const disk = () => ason.parse(readFileSync(file(), 'utf8')) as any
const ctx = { sessionId: 's', cwd: '/tmp', model: 'anthropic/m', setCwd() {}, setModel() {}, say() {} }

async function error(run: () => unknown): Promise<Error> {
	try {
		await run()
	} catch (e) {
		return e as Error
	}
	throw new Error('expected a failure')
}

async function runClaudeLogin(code: string) {
	let ask = await command.run('claude', undefined, ctx)
	expect(ask.ask?.text.match(/https:\/\/\S+/g)).toEqual(['https://claude.ai/oauth/authorize?z-fake-state'])
	expect(ask.ask?.text).not.toContain('3x')
	expect(ask.ask?.fields[0]).toMatchObject({ type: 'secret', name: 'code' })
	return await command.run(ask.askArgs!, { code }, ctx)
}

test('/login claude runs claude auth login, replaces legacy OAuth entry, and redacts failed codes', async () => {
	// Legacy OAuth entry in auth.ason must not crash /status or ANTHROPIC_API_KEY fallback.
	writeFileSync(
		file(),
		ason.stringify({
			anthropic: { accessToken: 'legacy-tok', refreshToken: 'legacy-ref', email: 'alice@example.com' },
		}) + '\n',
		{ mode: 0o600 },
	)
	expect(await statusUsage.rows('s', 'anthropic/m')).toEqual([])
	process.env.ANTHROPIC_API_KEY = 'env-key'
	expect(await auth.anthropic()).toMatchObject({ type: 'api-key', value: 'env-key' })
	delete process.env.ANTHROPIC_API_KEY

	// Bad code fails, cleans up folder, and never echoes the code.
	let askBad = await command.run('claude', undefined, ctx)
	let badId = askBad.askArgs!.split(' ')[1]!
	let err = await error(() => command.run(askBad.askArgs!, { code: 'bad-secret-code-123' }, ctx))
	expect(err.message).toContain('Claude login failed')
	expect(err.message).not.toContain('bad-secret-code-123')
	expect(existsSync(paths.claudeSdkDir(badId))).toBe(false)

	// Successful login creates 0700 folder, replaces legacy OAuth entry by email, and drops legacy tokens.
	let done = await runClaudeLogin('alice@example.com')
	expect(done.say).toContain('alice@example.com')
	expect(done.say).not.toContain('3x')
	expect(statSync(file()).mode & 0o777).toBe(0o600)
	expect(disk().anthropic).toMatchObject({ email: 'alice@example.com', plan: 'max' })
	expect(disk().anthropic.accessToken).toBeUndefined()
	let dir = paths.claudeSdkDir(disk().anthropic.claudeSdk)
	expect(statSync(dir).mode & 0o777).toBe(0o700)
	expect(await auth.anthropic()).toMatchObject({ type: 'sdk', value: dir, account: 'alice@example.com' })
})

test('re-logging into an existing email replaces its folder, keeps others, and clears broken/limit marks', async () => {
	await runClaudeLogin('first@example.com')
	await runClaudeLogin('second@example.com')
	expect(disk().anthropic).toHaveLength(2)
	let oldFirstDir = paths.claudeSdkDir(disk().anthropic[0].claudeSdk)

	auth.rejected('first@example.com', 'anthropic')
	expect((await auth.anthropic()).account).toBe('second@example.com')

	let later = Date.now() + 3600_000
	mkdirSync(`${home}/state`, { recursive: true })
	try {
		for (let who of ['first@example.com', 'second@example.com']) limits.set(limits.key('anthropic/m', who), later)
		expect((await error(() => auth.anthropic('m'))).message).toContain('rate limited')
		await runClaudeLogin('first@example.com')
		expect(disk().anthropic).toHaveLength(2)
		expect(existsSync(oldFirstDir)).toBe(false)
		expect(await auth.anthropic('m')).toMatchObject({ type: 'sdk', account: 'first@example.com' })
		expect(limits.until(limits.key('anthropic/m', 'second@example.com'))).toBe(later)
	} finally {
		limits.close()
	}

	let out = logoutCommand.run('a1', undefined, ctx)
	expect(out).toMatchObject({ say: expect.stringContaining('first@example.com') })
	expect(auth.all('anthropic').list.map((a) => a.name)).toEqual(['second@example.com'])
})

test('/login asks for a method; choosing one continues cleanly without losing other accounts', async () => {
	let first = await command.run('', undefined, ctx)
	expect(first.ask?.fields[0]).toMatchObject({
		type: 'choice',
		name: 'method',
		options: expect.arrayContaining([
			'Claude subscription (Agent SDK)',
			'ChatGPT subscription',
			'Claude API key',
			'ChatGPT API key',
			'OpenCode API key',
			'OpenRouter API key',
		]),
	})
	await runClaudeLogin('work@example.com')
	let picked = await command.run('', { method: 'Claude API key' }, ctx)
	expect(picked.ask?.fields[0]).toMatchObject({ type: 'secret', name: 'key' })
	expect(picked.askArgs).toBe('anthropic-key')
	await command.run(picked.askArgs!, { key: 'my-key' }, ctx)
	expect(disk().anthropic).toHaveLength(2)
	expect(disk().anthropic[1]).toEqual({ apiKey: 'my-key' })
	await command.run(picked.askArgs!, { key: 'new-key' }, ctx)
	expect(disk().anthropic).toHaveLength(2)
	expect(auth.all('anthropic').list.map((a) => a.entry.apiKey ?? a.entry.email)).toEqual([
		'work@example.com',
		'new-key',
	])

	let subscription = await command.run('', { method: 'Claude subscription (Agent SDK)' }, ctx)
	expect(subscription.askArgs).toMatch(/^claude [0-9a-f-]+$/)
	expect(subscription.ask?.fields[0]).toMatchObject({ type: 'secret', name: 'code' })
	let done = await command.run(subscription.askArgs!, { code: 'personal@example.com' }, ctx)
	expect(done.say).toContain('personal@example.com')

	// An unknown method says which ones exist.
	let unknown = await command.run('nope', undefined, ctx)
	expect(unknown.error).toContain('claude')
	expect(unknown.ask).toBeUndefined()
})

test('a chosen login method survives question answers; API key never enters history', async () => {
	let events: Event[] = []
	let conn = host.connect((event) => events.push(event))
	let until = async (check: () => unknown) => {
		for (let i = 0; i < 500 && !check(); i++) await Bun.sleep(2)
		if (!check()) throw Error('timed out')
	}
	conn.send({ type: 'create', cwd: '/tmp', model: 'fake/m' })
	let id = (events.find((e) => e.type === 'snapshot') as any).sessionId
	conn.send({ type: 'submit', sessionId: id, text: '/login' })
	await until(() => events.some((e) => e.type === 'question'))
	let first = events.findLast((e) => e.type === 'question') as any
	expect(first.form.fields[0].type).toBe('choice')
	conn.send({ type: 'answer', sessionId: id, question: first.id, answers: { method: 'OpenRouter API key' } })
	await until(() => events.filter((e) => e.type === 'question').length === 2)
	let second = events.findLast((e) => e.type === 'question') as any
	expect(second.form.fields[0].type).toBe('secret')
	conn.send({ type: 'answer', sessionId: id, question: second.id, answers: { key: 'very-private-key' } })
	await until(() => events.some((e) => e.type === 'output' && e.text.includes('openrouter')))
	expect(disk().openrouter.apiKey).toBe('very-private-key')
	expect(readFileSync(history.file(id), 'utf8')).not.toContain('very-private-key')
})

test('ANTHROPIC_API_KEY alone needs no file; a Claude SDK folder comes first and the key takes over if rejected', async () => {
	let e = await error(() => auth.anthropic())
	expect(e.message).toContain('/login claude')
	expect(e.message).toContain('ANTHROPIC_API_KEY')
	process.env.ANTHROPIC_API_KEY = 'env-key'
	expect(await auth.anthropic()).toMatchObject({ type: 'api-key', value: 'env-key' })
	expect(existsSync(file())).toBe(false)

	await runClaudeLogin('work@example.com')
	expect(await auth.anthropic()).toMatchObject({ type: 'sdk', account: 'work@example.com' })
	auth.rejected('work@example.com', 'anthropic')
	// The folder login is rejected: the API key takes over.
	expect(await auth.anthropic()).toMatchObject({ type: 'api-key', value: 'env-key' })
	// Re-running /login claude clears the rejected mark.
	await runClaudeLogin('work@example.com')
	expect(await auth.anthropic()).toMatchObject({ type: 'sdk', account: 'work@example.com' })
})

test('a blocked turn accepts bare /login and /login claude, then resumes after success', async () => {
	auth.pollMs = 5
	turns.stream = (): AsyncIterable<StreamEvent> =>
		(async function* (): AsyncGenerator<StreamEvent> {
			try {
				await auth.anthropic()
			} catch (e: any) {
				yield { type: 'error', message: e.message, failure: e.failure }
				return
			}
			yield { type: 'text', text: 'ok' }
			yield { type: 'done', reason: 'end' }
		})()
	let events: Event[] = []
	let conn = host.connect((e) => events.push(e))
	let until = async (check: () => unknown) => {
		for (let i = 0; i < 1000 && !check(); i++) await Bun.sleep(2)
		if (!check()) throw new Error('timed out')
	}
	conn.send({ type: 'create', cwd: '/tmp', model: 'fake/m' })
	let id = (events.find((e) => e.type === 'snapshot') as any).sessionId
	conn.send({ type: 'submit', sessionId: id, text: 'go' })
	await until(() => status.stateOf(id).type === 'blocked')
	expect((status.stateOf(id) as any).reason).toContain('/login claude')

	let open = () =>
		events.some(
			(e) => e.type === 'question' && !events.some((a) => a.type === 'answer' && (a as any).question === (e as any).id),
		)
	// Bad code fails and stays blocked; valid /login claude unblocks and finishes the turn without logging the code.
	for (let code of ['bad-secret', 'personal@example.com']) {
		conn.send({ type: 'submit', sessionId: id, text: code === 'bad-secret' ? '/login' : '/login claude' })
		if (code === 'bad-secret') {
			await until(open)
			let method = events.findLast((e) => e.type === 'question') as any
			conn.send({
				type: 'answer',
				sessionId: id,
				question: method.id,
				answers: { method: 'Claude subscription (Agent SDK)' },
			})
		}
		await until(() => open() && (events.findLast((e) => e.type === 'question') as any).form.fields[0].name === 'code')
		let q = events.findLast((e) => e.type === 'question') as any
		conn.send({ type: 'answer', sessionId: id, question: q.id, answers: { code } })
		await until(() => events.some((e) => e.type === 'answer' && (e as any).question === q.id))
		if (code === 'bad-secret')
			await until(() => status.stateOf(id).type === 'blocked' && (status.stateOf(id) as any).reason !== 'question')
	}
	await until(() => events.some((e) => e.type === 'turn-end'))
	expect(events.find((e) => e.type === 'turn-end')).toMatchObject({ status: 'completed' })
	expect(disk().anthropic).toMatchObject({ email: 'personal@example.com' })
	expect(readFileSync(history.file(id), 'utf8')).not.toContain('bad-secret')
})
