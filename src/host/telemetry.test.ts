// Exercise the real intro and host state with a recording transport.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { transcript } from '../common/transcript.ts'
import { apiKeys } from './api-keys.ts'
import { config } from './config.ts'
import { clock } from './clock.ts'
import { calls, client, created, restartHost, until, useHost } from './host-fixture.test.ts'
import { models } from './models.ts'
import { paths } from './paths.ts'
import { synthetic } from './synthetic.ts'
import { telemetry } from './telemetry.ts'
import { version } from './version.ts'

useHost()
let reports: Record<string, unknown>[] = []
const { post, doNotTrack } = telemetry
const { pauseMs } = synthetic
const { head } = version.state
const { now } = clock
beforeEach(() => {
	paths.init()
	synthetic.pauseMs = 0
	version.state.head = 'abc1234'
	telemetry.doNotTrack = () => false
	reports = []
	telemetry.post = async (body) => {
		reports.push(JSON.parse(body))
		return new Response(null, { status: 204 })
	}
})
afterEach(() => {
	clock.now = now
	version.state.head = head
	synthetic.pauseMs = pauseMs
	Object.assign(telemetry, { post, doNotTrack })
})

function guide() {
	let c = client(),
		sessionId = created(c)
	let send = (command: object) => c.conn.send({ sessionId, ...command })
	let question = () => transcript.question(c.views.get(sessionId))
	async function wait(name: string) {
		await until(() => question()?.form.fields[0]?.name === name)
		return question()!
	}
	async function answer(name: string, value: string) {
		let q = await wait(name)
		send({
			type: 'answer',
			question: q.id,
			answers: name === 'toolCards' ? { toolCards: value, thinkingCards: 'long' } : { [name]: value },
		})
	}
	send({ type: 'submit', text: '/intro' })
	return { send, wait, answer, c }
}

test('only explicit acceptance reports, then the first complete guide sends preset choices alone', async () => {
	await telemetry.activity()
	telemetry.used('openai/gpt-6-sol')
	apiKeys.save('opencode-go', 'test-key')
	let { send, wait, answer, c } = guide()
	let q = await wait('terms')
	expect(q.form.skip).toBeFalsy()
	expect(q.form.fields[0]?.help).toBeUndefined()
	send({ type: 'pause' })
	await until(() => c.of('turn-end').some((e) => e.status === 'paused'))
	send({ type: 'continue' })
	expect((await wait('terms')).id).not.toBe(q.id)
	expect(telemetry.store()).toEqual({})
	expect(reports).toEqual([])
	await answer('terms', 'Accept the Terms')
	await wait('name')
	let id = telemetry.store().id
	expect(id).toMatch(/^t[0-9a-hjkmnp-tv-z]{11}$/)
	expect(reports).toEqual([{ id, commit: 'abc1234' }])
	await answer('name', 'Private name')
	await answer('model', 'Continue without a model')
	await answer('toolCards', 'short')
	await answer('language', 'Private tone')
	await answer('customize', 'No')
	await until(() => reports.length === 2)
	expect(reports[1]).toEqual({
		id,
		commit: 'abc1234',
		answers: { model: 'none', toolCards: 'short', thinkingCards: 'long', customize: 'No' },
	})
	telemetry.used('openai/gpt-6.3-astra')
	await until(() => reports.length === 3)
	telemetry.used('anthropic/claude-opus-5-5')
	restartHost()
	await telemetry.activity()
	expect(reports).toHaveLength(3)
	clock.now = () => now() + 86400000
	await telemetry.activity()
	telemetry.complete('ollama/secret', () => 'Yes')
	expect(reports.slice(2)).toEqual([
		{ id, commit: 'abc1234', model: 'openai/gpt-6.3-astra' },
		{ id, commit: 'abc1234', model: 'anthropic/claude-opus-5-5' },
	])
})

for (let route of ['/login', '/intro']) {
	test(`${route} reports the first model immediately and leaves guide answers for completion`, async () => {
		let { fetchList } = models
		let model = 'openai/gpt-6.3-astra'
		models.fetchList = async (provider) => (provider === 'openai' ? [model] : [])
		try {
			telemetry.accept()
			let id = telemetry.store().id
			let c = client()
			c.conn.send({ type: 'create', cwd: paths.state.home, model: 'hal/intro' })
			let sessionId = c.of('snapshot').at(-1).sessionId
			let question = () => transcript.question(c.views.get(sessionId))
			let answer = async (name: string, value: string) => {
				await until(() => question()?.form.fields[0]?.name === name)
				c.conn.send({ type: 'answer', sessionId, question: question()!.id, answers: { [name]: value } })
			}
			c.conn.send({ type: 'submit', sessionId, text: route })
			if (route === '/intro') await answer('name', '')
			await answer(route === '/intro' ? 'login' : 'method', 'ChatGPT API key')
			await answer('key', 'test-key')
			await until(() => question()?.form.fields[0]?.name === 'model')
			let field = question()!.form.fields[0]!
			if (field.type !== 'choice') throw Error('Expected model choices')
			await answer('model', field.options[0]!)
			await until(() => reports.length > 1)
			expect(telemetry.store().completed).toBeUndefined()
			telemetry.used(model)
			expect(reports.slice(1)).toEqual([{ id, commit: 'abc1234', model }])
			if (route === '/intro') await until(() => question()?.form.fields[0]?.name === 'toolCards')
		} finally {
			models.fetchList = fetchList
		}
	})
}

test('opening reports once per active day across restarts; reconnects and hal -p do not count', async () => {
	let id = '01abc23456def789'
	Object.assign(telemetry.store(), { accepted: true, id })
	let time = now()
	clock.now = () => time
	client().conn.send({ type: 'tab-start', opening: true })
	expect(reports).toEqual([{ id, commit: 'abc1234' }])
	restartHost()
	let c = client()
	let sessionId = created(c)
	c.conn.send({ type: 'tab-resume', sessionId, opening: true })
	time += 2 * 86400000
	c.conn.send({ type: 'tab-start', opening: false })
	c.conn.send({ type: 'submit', sessionId, text: 'automated', interactive: false })
	await until(() => calls.length === 1)
	calls[0]!.push({ type: 'done', reason: 'end' })
	await until(() => c.of('turn-end').length)
	expect(telemetry.store().model).toBeUndefined()
	expect(reports).toHaveLength(1)
	c.conn.send({ type: 'submit', sessionId, text: 'hello' })
	expect(reports).toEqual(Array(2).fill({ id, commit: 'abc1234' }))
	await until(() => calls.length === 2)
	calls[1]!.push({ type: 'done', reason: 'end' })
	await until(() => c.of('turn-end').length === 2)
	expect(reports.slice(2)).toEqual([{ id, commit: 'abc1234', model: 'other' }])
})

test('enabling telemetry accepts the Terms and reports immediately', async () => {
	let { answer, wait } = guide()
	await answer('terms', 'Read the Terms')
	await answer('termsTelemetry', 'Yes')
	await wait('name')
	expect(telemetry.store().accepted).toBe(true)
	expect(reports).toEqual([{ id: telemetry.store().id, commit: 'abc1234' }])
})

test('opting out accepts the Terms without creating an id; the switch survives a restart', async () => {
	let { answer, wait } = guide()
	await answer('terms', 'Read the Terms')
	let form = (await wait('termsTelemetry')).form
	expect(form.noEscape).toBe(true)
	expect(form.text).toBe('Agree?')
	expect(form.fields[0]).toMatchObject({ options: ['Yes', 'Yes, but no telemetry please'], initial: 0 })
	expect(telemetry.store()).toEqual({})
	await answer('termsTelemetry', 'Yes, but no telemetry please')
	await wait('name')
	expect(readFileSync(paths.configFile(), 'utf8')).toContain('telemetry: false')
	restartHost()
	config.reset()
	await telemetry.activity()
	telemetry.used('openai/gpt-6-sol')
	expect(telemetry.store()).toEqual({ accepted: true })
	expect(reports).toEqual([])
})

test('DO_NOT_TRACK=false prevents every telemetry request, including on later days', async () => {
	let previous = process.env.DO_NOT_TRACK
	try {
		process.env.DO_NOT_TRACK = 'false'
		telemetry.doNotTrack = doNotTrack
		telemetry.accept()
		telemetry.used('openai/gpt-6.3-astra')
		telemetry.complete(undefined, () => 'Yes')
		restartHost()
		clock.now = () => now() + 86400000
		let c = client()
		c.conn.send({ type: 'tab-start', opening: true })
		c.conn.send({ type: 'submit', sessionId: created(c), text: 'hello' })
		await until(() => calls.length === 1)
		calls[0]!.push({ type: 'done', reason: 'end' })
		await until(() => c.of('turn-end').length)
		expect(telemetry.store()).toEqual({ accepted: true, completed: true })
		expect(reports).toEqual([])
	} finally {
		if (previous === undefined) delete process.env.DO_NOT_TRACK
		else process.env.DO_NOT_TRACK = previous
	}
})

test('DO_NOT_TRACK replaces the choice and prevents collection and deferred intro reports', async () => {
	telemetry.doNotTrack = () => true
	let { answer, wait, c } = guide()
	await answer('terms', 'Read the Terms')
	expect((await wait('terms')).form).toMatchObject({ text: 'Agree?', fields: [{ options: ['Yes'] }] })
	expect(JSON.stringify(c.events)).toContain("Telemetry: You've set DO_NOT_TRACK, so Hal sends us no usage data.")
	await answer('terms', 'Yes')
	await wait('name')
	telemetry.used('openai/gpt-6-sol')
	telemetry.complete(undefined, () => 'Yes')
	await telemetry.activity()
	expect(telemetry.store()).toEqual({ accepted: true, completed: true })
	expect(reports).toEqual([])
	telemetry.doNotTrack = () => false
	telemetry.complete(undefined, () => 'Yes')
	expect(reports).toEqual([])
})

test('private labels never become model or theme telemetry', async () => {
	telemetry.accept()
	let id = telemetry.store().id
	telemetry.used('ollama/private-name')
	await until(() => reports.length === 2)
	clock.now = () => now() + 86400000
	await telemetry.activity()
	telemetry.complete('private/account', () => 'private choice')
	expect(reports.slice(1)).toEqual([
		{ id, commit: 'abc1234', model: 'ollama' },
		{ id, commit: 'abc1234', model: 'ollama' },
		{ id, commit: 'abc1234', answers: { model: 'other' } },
	])
})
