// /login claude [name] (Agent SDK login folders) and API keys from the
// environment. Uses a temp home; never touches the real credentials file.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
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
import { turns } from './turns.ts'

const savedHome = paths.state.home
const saved = { HOME: process.env.HOME, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY }
const orig = {
	pollMs: auth.pollMs,
	stream: turns.stream,
	onError: liveFiles.onError,
}
let home = ''

beforeEach(() => {
	home = mkdtempSync(`${tmpdir()}/hal-login-`)
	mkdirSync(`${home}/secrets`)
	paths.state.home = home
	process.env.HOME = `${home}/user`
	delete process.env.ANTHROPIC_API_KEY
	liveFiles.onError = () => {}
})

afterEach(() => {
	host.reset()
	sessions.closeAll()
	history.state.running.clear()
	auth.close()
	Object.assign(auth, { pollMs: orig.pollMs })
	Object.assign(turns, { stream: orig.stream })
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

async function error(run: () => Promise<unknown>): Promise<Error> {
	try {
		await run()
	} catch (e) {
		return e as Error
	}
	throw new Error('expected a failure')
}

test('/login claude <name> creates an owner-only folder, records it in auth.ason, and rejects bad names', async () => {
	expect(() => login.setup('../escape')).toThrow(/invalid Claude account name/)
	expect(() => login.setup('a/b')).toThrow(/invalid Claude account name/)
	expect(() => login.setup('')).toThrow(/invalid Claude account name/)

	let reply = await command.run('claude personal', undefined, ctx)
	expect(reply.say).toContain('CLAUDE_CONFIG_DIR=')
	expect(reply.say).toContain('auth login')
	expect(reply.say).toContain('3x')
	let dir = paths.claudeSdkDir('personal')
	expect(statSync(dir).mode & 0o777).toBe(0o700)
	expect(statSync(file()).mode & 0o777).toBe(0o600)
	expect(disk().anthropic).toEqual({ claudeSdk: 'personal' })
	expect(await auth.anthropic()).toMatchObject({ type: 'sdk', value: dir, account: 'personal' })
})

test('re-running /login claude for an existing name keeps other accounts and clears broken/limit marks', async () => {
	login.setup('first')
	login.setup('second')
	expect(disk().anthropic).toEqual([{ claudeSdk: 'first' }, { claudeSdk: 'second' }])

	auth.rejected('first', 'anthropic')
	expect((await auth.anthropic()).account).toBe('second')

	let later = Date.now() + 3600_000
	mkdirSync(`${home}/state`, { recursive: true })
	try {
		for (let who of ['first', 'second']) limits.set(limits.key('anthropic/m', who), later)
		expect((await error(() => auth.anthropic('m'))).message).toContain('rate limited')
		await command.run('claude first', undefined, ctx)
		expect(disk().anthropic).toEqual([{ claudeSdk: 'first' }, { claudeSdk: 'second' }])
		expect(await auth.anthropic('m')).toMatchObject({ type: 'sdk', account: 'first' })
		expect(limits.until(limits.key('anthropic/m', 'second'))).toBe(later)
	} finally {
		limits.close()
	}

	let out = logoutCommand.run('a1', undefined, ctx)
	expect(out).toMatchObject({ say: expect.stringContaining('first') })
	expect(auth.all('anthropic').list.map((a) => a.name)).toEqual(['second'])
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
	login.setup('work')
	let picked = await command.run('', { method: 'Claude API key' }, ctx)
	expect(picked.ask?.fields[0]).toMatchObject({ type: 'secret', name: 'key' })
	expect(picked.askArgs).toBe('anthropic-key')
	await command.run(picked.askArgs!, { key: 'my-key' }, ctx)
	expect(disk().anthropic).toEqual([{ claudeSdk: 'work' }, { apiKey: 'my-key' }])
	await command.run(picked.askArgs!, { key: 'new-key' }, ctx)
	expect(disk().anthropic).toHaveLength(2)
	expect(auth.all('anthropic').list.map((a) => a.entry)).toEqual([{ claudeSdk: 'work' }, { apiKey: 'new-key' }])

	let subscription = await command.run('', { method: 'Claude subscription (Agent SDK)' }, ctx)
	expect(subscription.askArgs).toBe('claude')
	expect(subscription.ask?.fields[0]).toMatchObject({ type: 'text', name: 'name' })
	let done = await command.run(subscription.askArgs!, { name: 'personal' }, ctx)
	expect(done.say).toContain('personal')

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

	login.setup('work')
	expect(await auth.anthropic()).toMatchObject({ type: 'sdk', account: 'work' })
	auth.rejected('work', 'anthropic')
	// The folder login is rejected: the API key takes over.
	expect(await auth.anthropic()).toMatchObject({ type: 'api-key', value: 'env-key' })
	// Re-running /login claude clears the rejected mark.
	login.setup('work')
	expect(await auth.anthropic()).toMatchObject({ type: 'sdk', account: 'work' })
})

test('a blocked turn accepts bare /login and /login claude, then resumes after success', async () => {
	auth.pollMs = 5
	// A provider that needs a working anthropic login, as the real one does.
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
	// Invalid name fails and stays blocked; valid /login claude unblocks and finishes the turn.
	for (let name of ['../bad', 'personal']) {
		conn.send({ type: 'submit', sessionId: id, text: name === '../bad' ? '/login' : '/login claude' })
		if (name === '../bad') {
			await until(open)
			expect((status.stateOf(id) as any).reason).toContain('/login claude')
			let method = events.findLast((e) => e.type === 'question') as any
			conn.send({
				type: 'answer',
				sessionId: id,
				question: method.id,
				answers: { method: 'Claude subscription (Agent SDK)' },
			})
		}
		await until(() => open() && (events.findLast((e) => e.type === 'question') as any).form.fields[0].name === 'name')
		expect((status.stateOf(id) as any).reason).toContain('/login claude')
		let q = events.findLast((e) => e.type === 'question') as any
		conn.send({ type: 'answer', sessionId: id, question: q.id, answers: { name } })
		await until(() => events.some((e) => e.type === 'answer' && (e as any).question === q.id))
		if (name === '../bad')
			await until(() => status.stateOf(id).type === 'blocked' && (status.stateOf(id) as any).reason !== 'question')
	}
	await until(() => events.some((e) => e.type === 'turn-end'))
	expect(events.find((e) => e.type === 'turn-end')).toMatchObject({ status: 'completed' })
	expect(disk().anthropic).toEqual({ claudeSdk: 'personal' })
})
