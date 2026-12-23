// Failures the host fixes by itself (tasks/j1/states.md, Failures):
// retrying and blocked, with a scripted provider and an injected clock.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import type { StreamEvent } from '../common/blocks.ts'
import type { Event } from '../common/protocol.ts'
import { auth } from './auth.ts'
import { clock } from './clock.ts'
import { history } from './history.ts'
import { host } from './host.ts'
import { provider } from './provider.ts'
import { status } from './status.ts'
import { turns } from './turns.ts'
import { liveFiles } from './live-file.ts'
import { login } from './login.ts'
import { sessions } from './sessions.ts'
import { slash } from './slash.ts'
import { paths } from './paths.ts'

const savedHome = paths.state.home
const orig = {
	stream: turns.stream,
	now: clock.now,
	sleep: clock.sleep,
	changed: auth.changed,
	onError: liveFiles.onError,
}
let home = ''
let now = 0
// Every wait the host asked the clock for, in ms.
let slept: number[] = []
// While set, sleeping blocks until aborted (a long wait the user ends).
let hold = false

// Each call answers with the next scripted list of events.
let script: StreamEvent[][] = []
let calls: { model: string; input: any }[] = []

function fakeStream(model: string, input: any): AsyncIterable<StreamEvent> {
	calls.push({ model, input })
	let events = script.shift() ?? [{ type: 'done', reason: 'end' }]
	return (async function* () {
		yield* events
	})()
}

beforeEach(() => {
	home = mkdtempSync(`${tmpdir()}/hal-retry-`)
	paths.state.home = home
	liveFiles.onError = () => {}
	turns.stream = fakeStream
	now = 1_800_000_000_000
	slept = []
	hold = false
	calls = []
	script = []
	clock.now = () => now
	clock.sleep = async (ms, signal) => {
		slept.push(ms)
		if (hold) return new Promise<void>((r) => signal?.addEventListener('abort', () => r()))
		now += ms
		await Bun.sleep(0)
	}
})

afterEach(() => {
	host.reset()
	sessions.closeAll()
	history.state.running.clear()
	Object.assign(host, { stream: orig.stream })
	Object.assign(clock, { now: orig.now, sleep: orig.sleep })
	auth.changed = orig.changed
	liveFiles.onError = orig.onError
	if (savedHome === undefined) paths.state.home = undefined
	else paths.state.home = savedHome
	rmSync(home, { recursive: true, force: true })
})

function client() {
	let events: Event[] = []
	let conn = host.connect((e) => events.push(e))
	let states = () => events.filter((e) => e.type === 'state').map((e: any) => e.state)
	return { conn, events, states, ends: () => events.filter((e) => e.type === 'turn-end') as any[] }
}

async function until(check: () => unknown): Promise<void> {
	for (let i = 0; i < 500; i++) {
		if (check()) return
		await Bun.sleep(1)
	}
	throw new Error('timed out')
}

function start(c: ReturnType<typeof client>): string {
	c.conn.send({ type: 'create', cwd: '/tmp/w', model: 'fake/m1' })
	let id = (c.events.filter((e) => e.type === 'snapshot').at(-1) as any).sessionId
	c.conn.send({ type: 'submit', sessionId: id, text: 'go' })
	return id
}

const done: StreamEvent[] = [
	{ type: 'text', text: 'ok' },
	{ type: 'done', reason: 'end' },
]

test('a rate limit waits for the time the provider gave, visible in snapshots; Escape pauses it', async () => {
	let a = client()
	let at = now + 3 * 3600_000
	script = [[{ type: 'error', message: 'HTTP 429 from fake: quota', status: 429, failure: 'limited', retryAt: at }]]
	hold = true
	let id = start(a)
	await until(() => status.stateOf(id).type === 'retrying')
	expect(status.stateOf(id)).toEqual({
		type: 'retrying',
		at: new Date(at).toISOString(),
		reason: 'HTTP 429 from fake: quota',
	})
	let b = client()
	b.conn.send({ type: 'open', sessionId: id })
	expect((b.events.find((e) => e.type === 'snapshot') as any).snapshot.state).toMatchObject({
		type: 'retrying',
		at: new Date(at).toISOString(),
	})
	a.conn.send({ type: 'pause', sessionId: id })
	await until(() => a.ends().length)
	expect(a.ends()[0]).toMatchObject({ status: 'paused' })
	expect(status.stateOf(id)).toEqual({ type: 'paused' })
	expect(calls).toHaveLength(1)
})

test('repeated rate limits on one model record one wait', async () => {
	let a = client()
	let limited = (s: number): StreamEvent[] => [
		{ type: 'error', message: 'all accounts limited', failure: 'limited', retryAt: now + s * 1000 },
	]
	script = [limited(60), limited(120), limited(180), done]
	let id = start(a)
	await until(() => a.ends().length)
	expect(calls).toHaveLength(4)
	expect(history.readSync(id).filter((r) => r.type === 'rate_limit')).toHaveLength(1)
})

test('a login in another tab resumes all quota waits without resuming paused or idle tabs', async () => {
	let a = client()
	let at = now + 3 * 3600_000
	let limited: StreamEvent = { type: 'error', message: 'all accounts limited', failure: 'limited', retryAt: at }
	// Keep wall time fixed: the deadline cannot be what resumes the turns.
	clock.sleep = (ms, signal) =>
		ms === auth.pollMs ? orig.sleep(1, signal) : new Promise<void>((r) => signal?.addEventListener('abort', () => r()))
	let ids: string[] = []
	for (let i = 0; i < 3; i++) {
		script = [[limited]]
		let id = start(a)
		ids.push(id)
		await until(() => status.stateOf(id).type === 'retrying')
	}
	a.conn.send({ type: 'pause', sessionId: ids[2]! })
	await until(() => status.stateOf(ids[2]!).type === 'paused')
	a.conn.send({ type: 'create', cwd: '/tmp/w', model: 'fake/m1' })
	let idle = (a.events.filter((e) => e.type === 'snapshot').at(-1) as any).sessionId
	expect(calls).toHaveLength(3)
	await Bun.sleep(10)
	expect(calls).toHaveLength(3) // No repeated requests without a change.
	login.save({ accessToken: 'test-token', accountId: 'test-account' }, 'openai')
	auth.state.logins++
	script = [done, done]
	await until(() => ids.slice(0, 2).every((id) => status.stateOf(id).type === 'idle'))
	expect(calls).toHaveLength(5)
	expect(now).toBeLessThan(at)
	expect(status.stateOf(ids[2]!).type).toBe('paused')
	expect(status.stateOf(idle).type).toBe('idle')
	expect(a.ends().filter((e) => e.status === 'completed')).toHaveLength(2)
})

test("a rotation to another account retries at once and keeps the provider's reply once", async () => {
	let a = client()
	let refused: StreamEvent = {
		type: 'error',
		message: 'HTTP 400 from fake (a@x)',
		status: 400,
		body: '{"detail":"model not supported"}',
		failure: 'auth',
		retryAt: now,
	}
	script = [[refused], [refused], done]
	let id = start(a)
	await until(() => a.ends().length)
	expect(calls).toHaveLength(3)
	expect(slept).toEqual([])
	let kept = history.readSync(id).filter((r) => r.type === 'output' && r.error)
	expect(kept.map((r: any) => r.text)).toEqual(['fake/m1: HTTP 400 from fake (a@x)\n{"detail":"model not supported"}'])
})

test('a rate-limited account leaves one short notice, no error, and the full reply in history', async () => {
	let a = client()
	let limited: StreamEvent = {
		type: 'error',
		message: "You've hit your 5-hour limit (a@x, pro)",
		status: 429,
		body: '{"type":"result","is_error":true}',
		failure: 'limited',
		retryAt: now,
		limited: { account: 'a@x', until: now + 2 * 3600_000 },
	}
	let all: StreamEvent = { type: 'error', message: 'all accounts limited', failure: 'limited', retryAt: now + 3600_000 }
	script = [[limited], [all], [limited], done]
	let id = start(a)
	await until(() => a.ends().length)
	let records = history.readSync(id)
	expect(records.some((r) => r.type === 'output' && r.error)).toBe(false)
	let notes = records.filter((r) => r.type === 'rate_limit') as any[]
	expect(notes.map((r) => r.text)).toEqual([
		'Rate limited for 2h 0m: fake/m1 on a@x. Trying another account.',
		'Rate limited for 1h 0m: fake/m1\nall accounts limited',
	])
	expect(notes[0].body).toContain('{"type":"result","is_error":true}')
})

test('a non-rotating provider leaves one rate-limit card and keeps the raw 429 reply in history', async () => {
	let a = client()
	provider.state.providers.fake = {
		rotateAccounts: false,
		request: () => ({ url: '', headers: {}, body: null }),
		parse: async function* () {},
	}
	try {
		let hit: StreamEvent = {
			type: 'error',
			message: 'Individual quota reached. Resets in 1h. (a@x)',
			status: 429,
			failure: 'limited',
			retryAt: now,
			limited: { account: 'a@x', until: now + 3600_000 },
		}
		let wait: StreamEvent = {
			type: 'error',
			message: 'fake is out of quota for m1: y1 a@x until 13:00\n\n/account switches to y2 b@x',
			failure: 'limited',
			retryAt: now + 3600_000,
		}
		script = [[hit], [wait], done]
		let id = start(a)
		await until(() => a.ends().length)
		let notes = history.readSync(id).filter((r) => r.type === 'rate_limit') as any[]
		expect(notes.map((r) => r.text)).toEqual([
			'Rate limited for 1h 0m: fake/m1\nfake is out of quota for m1: y1 a@x until 13:00\n\n/account switches to y2 b@x',
		])
		expect(notes[0].body).toBe('Individual quota reached. Resets in 1h. (a@x)')
	} finally {
		delete provider.state.providers.fake
	}
})

test('switching model while blocked on a login tries the new model at once', async () => {
	let a = client()
	auth.changed = (signal) => new Promise<void>((r) => signal?.addEventListener('abort', () => r()))
	script = [[{ type: 'error', message: 'anthropic token refresh failed', failure: 'auth' }], done]
	let id = start(a)
	await until(() => status.stateOf(id).type === 'blocked')
	slash.change(id, { model: 'other/m2' })
	await until(() => a.ends().length)
	expect(calls.map((c) => c.model)).toEqual(['fake/m1', 'other/m2'])
	expect(a.ends()[0]).toMatchObject({ status: 'completed' })
})

test('a rejected token (auth with a retry time) retries instead of blocking', async () => {
	let a = client()
	script = [[{ type: 'error', message: 'HTTP 401', status: 401, failure: 'auth', retryAt: now }], done]
	let id = start(a)
	await until(() => a.ends().length)
	expect(a.states().some((s) => s.type === 'blocked')).toBe(false)
	expect(status.stateOf(id).type).toBe('idle')
})

test('Escape while blocked pauses', async () => {
	let a = client()
	auth.changed = (signal) => new Promise<void>((r) => signal?.addEventListener('abort', () => r()))
	script = [[{ type: 'error', message: 'no credentials', failure: 'auth' }]]
	let id = start(a)
	await until(() => status.stateOf(id).type === 'blocked')
	a.conn.send({ type: 'pause', sessionId: id })
	await until(() => a.ends().length)
	expect(status.stateOf(id)).toEqual({ type: 'paused' })
})

test('a rate-limited turn survives six host recoveries without being paused', async () => {
	let at = now + 3 * 3600_000
	let limited: StreamEvent = { type: 'error', message: 'all accounts limited', failure: 'limited', retryAt: at }
	hold = true
	script = [[limited]]
	let a = client()
	let id = start(a)
	await until(() => status.stateOf(id).type === 'retrying')
	for (let restart = 0; restart < 6; restart++) {
		let settling = turns.state.running.get(id)?.done
		host.reset()
		await settling
		sessions.closeAll()
		history.state.running.clear()
		script = [[limited]]
		await turns.recover()
		await until(() => status.stateOf(id).type === 'retrying')
		expect(status.stateOf(id)).toMatchObject({ type: 'retrying', at: new Date(at).toISOString() })
	}
	let records = history.readSync(id)
	expect(records.filter((r) => r.type === 'rate_limit')).toHaveLength(7)
	expect(records.some((r) => r.type === 'turn_end')).toBe(false)
	let b = client()
	b.conn.send({ type: 'open', sessionId: id })
	let snapshot = (b.events.find((e) => e.type === 'snapshot') as any).snapshot
	let wait = snapshot.history.find((r: any) => r.type === 'rate_limit')
	expect(wait).toMatchObject({ provider: 'fake', model: 'fake/m1', until: new Date(at).toISOString() })
	expect(wait.text).toContain('all accounts limited')
})
