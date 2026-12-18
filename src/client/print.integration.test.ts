// Print-mode delivery against a real host with a controlled provider.
import { expect, test } from 'bun:test'
import { ason } from '../common/ason.ts'
import { sessions } from '../host/sessions.ts'
import { connection } from '../common/connection.ts'
import { calls, client, created, until, useHost } from '../host/host-fixture.test.ts'
import { host } from '../host/host.ts'
import { paths } from '../host/paths.ts'
import { server } from '../host/server.ts'
import { web } from '../host/web.ts'
import { webAuth } from '../host/web-auth.ts'
import { print } from './print.ts'
import { remote } from './remote.ts'

useHost()

test('print soft-steers a busy session and returns its actual final question', async () => {
	let user = client(),
		id = created(user)
	user.conn.send({ type: 'submit', sessionId: id, text: 'first' })
	await until(() => calls.length === 1)
	let out: string[] = []
	let run = print.run({ prompt: 'follow up', cwd: '/tmp', session: id }, { out: (s) => out.push(s), err: () => {} })
	let conn = host.connect(run.onEvent),
		send = connection.send
	connection.send = (c) => conn.send(c)
	try {
		run.begin()
		await until(() => user.views.get(id)!.inbox.length === 1)
		calls[0]!.push({ type: 'text', text: 'step finished' }, { type: 'done', reason: 'end' })
		await until(() => calls.length === 2)
		expect(out).toEqual([])
		calls[1]!.push({ type: 'text', text: '<question>Which one?</question>' }, { type: 'done', reason: 'end' })
		expect(await run.done).toBe(3)
		expect(out).toEqual(['Which one?\n'])
	} finally {
		connection.send = send
		conn.close()
	}
})

test('print queue waits for its own later turn, not the current final reply', async () => {
	let user = client(),
		id = created(user)
	user.conn.send({ type: 'submit', sessionId: id, text: 'first' })
	await until(() => calls.length === 1)
	let out: string[] = []
	let run = print.run(
		{ prompt: 'later', cwd: '/tmp', session: id, delivery: 'queue' },
		{ out: (s) => out.push(s), err: () => {} },
	)
	let conn = host.connect(run.onEvent),
		send = connection.send
	connection.send = (c) => conn.send(c)
	try {
		run.begin()
		await until(() => user.views.get(id)!.inbox.length === 1)
		calls[0]!.push({ type: 'text', text: 'unrelated answer' }, { type: 'done', reason: 'end' })
		await until(() => calls.length === 2)
		expect(out).toEqual([])
		calls[1]!.push({ type: 'text', text: 'own answer' }, { type: 'done', reason: 'end' })
		expect(await run.done).toBe(0)
		expect(out).toEqual(['own answer\n'])
	} finally {
		connection.send = send
		conn.close()
	}
})

test('unattended print reports its session, refuses approval and streams the answer', async () => {
	let events: any[] = []
	let run = print.run(
		{ prompt: 'task', cwd: '/tmp', noDir: true, events: true, maxTokens: 8192, model: 'fake/m1' },
		{ out: (s) => events.push(ason.parse(s)), err: () => {} },
	)
	let conn = host.connect(run.onEvent),
		send = connection.send
	connection.send = (c) => conn.send(c)
	try {
		run.begin()
		await until(() => calls.length === 1)
		let id = events[0].sessionId
		expect(id).toBe(calls[0]!.input.sessionId)
		expect(sessions.open(id).cwd).not.toBe('/tmp')
		expect(sessions.open(id).projectTrust).toBe(false)
		expect(calls[0]!.input.maxTokens).toBe(8192)
		calls[0]!.push(
			{
				type: 'tool_call',
				id: 't1',
				name: 'tool',
				input: { cmd: 'BASH /* Check approval */\n!!START\nrm -rf nonexistent-fixture\n!!END' },
			},
			{ type: 'done', reason: 'tool_use' },
		)
		await until(() => calls.length === 2)
		expect(calls[1]!.input.messages.at(-1).blocks[0].output).toContain('needs approval')
		calls[1]!.push({ type: 'text', text: 'done' }, { type: 'done', reason: 'end' })
		expect(await run.done).toBe(0)
		expect(events.at(-1)).toMatchObject({ type: 'turn-end', status: 'completed', text: 'done' })
	} finally {
		connection.send = send
		conn.close()
	}
})

test('print restrictions reach the provider and deny unsolicited calls', async () => {
	for (let tools of [[], ['bash', 'eval'], ['typo']]) {
		let errors: string[] = []
		let run = print.run(
			{ prompt: '/go task', cwd: '/tmp', model: 'fake/m1', tools },
			{ out: () => {}, err: (s) => errors.push(s) },
		)
		let conn = host.connect(run.onEvent),
			send = connection.send,
			before = calls.length
		connection.send = (c) => conn.send(c)
		try {
			run.begin()
			if (tools.includes('typo')) {
				expect(await run.done).toBe(1)
				expect(errors.join('')).toContain('unknown tools TYPO')
				expect(calls.length).toBe(before)
				continue
			}
			await until(() => calls.length === before + 1)
			let first = calls[before]!
			expect(first.input.tools.map((t: { name: string }) => t.name)).toEqual(tools.length ? ['tool'] : [])
			expect(JSON.stringify(first.input.messages)).toContain('/go task')
			expect(first.input.allowHostedTools).toBe(false)
			first.push(
				{ type: 'tool_call', id: 't1', name: 'tool', input: { cmd: 'READ "notes.txt"' } },
				{ type: 'done', reason: 'tool_use' },
			)
			await until(() => calls.length === before + 2)
			let second = calls[before + 1]!
			expect(second.input.messages.at(-1).blocks[0].output).toContain(
				tools.length ? 'available: BASH, EVAL, HELP' : 'available: none',
			)
			second.push({ type: 'text', text: 'done' }, { type: 'done', reason: 'end' })
			expect(await run.done).toBe(0)
		} finally {
			connection.send = send
			conn.close()
		}
	}
})

test('print new tab autocloses after its first prompt, while --keep stays open', async () => {
	let user = client()
	user.conn.send({ type: 'tab-new', cwd: '/tmp' })
	for (let keep of [undefined, true] as const) {
		let run = print.run(
			{ prompt: 'task', cwd: '/tmp', systemPrompt: 'Classify one item.', ...(keep && { keep }) },
			{ out: () => {}, err: () => {} },
		)
		let conn = host.connect(run.onEvent),
			send = connection.send
		let before = calls.length
		connection.send = (c) => conn.send(c)
		try {
			run.begin()
			await until(() => calls.length === before + 1)
			expect(calls[before]!.input.system).toBe('Classify one item.')
			let tab = user.of('tabs').at(-1)!.tabs.at(-1)!.id
			calls[before]!.push({ type: 'text', text: 'done' }, { type: 'done', reason: 'end' })
			expect(await run.done).toBe(0)
			expect(
				user
					.of('tabs')
					.at(-1)!
					.tabs.some((t: { id: string }) => t.id === tab),
			).toBe(!!keep)
		} finally {
			connection.send = send
			conn.close()
		}
	}
})

test('print.runRemote runs one prompt over WebSocket and logs out if revoked', async () => {
	let origPort = web.port
	web.port = () => 0
	paths.init()
	await server.serve()
	web.start()
	let at = `http://127.0.0.1:${web.state.server!.port}`
	try {
		let { token } = await remote.signIn(
			at,
			{ last: '', tokens: {} },
			() => webAuth.issue(),
			() => {},
		)
		let out: string[] = []
		let err: string[] = []
		let done = print.runRemote(
			{ prompt: 'remote hello', dir: '/tmp' },
			{ origin: at, token, onLogout: () => {} },
			{ out: (s) => out.push(s), err: (s) => err.push(s) },
		)
		await until(() => calls.length === 1)
		calls[0]!.push({ type: 'text', text: 'remote reply' }, { type: 'done', reason: 'end' })
		expect(await done).toBe(0)
		expect(out).toEqual(['remote reply\n'])
		expect(err).toEqual([])

		// Revoking mid-turn exits 1 and runs onLogout.
		let loggedOut = 0
		let err2: string[] = []
		let done2 = print.runRemote(
			{ prompt: 'second', dir: '/tmp' },
			{ origin: at, token, onLogout: () => loggedOut++ },
			{ out: () => {}, err: (s) => err2.push(s) },
		)
		await until(() => calls.length === 2)
		web.revoke()
		expect(await done2).toBe(1)
		expect(loggedOut).toBe(1)
		expect(err2.join('')).toContain('logged this client out')
	} finally {
		connection.stop()
		await server.stop()
		web.port = origPort
	}
})
