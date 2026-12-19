// The host's tabs (tabs.ts): one shared, ordered list of open sessions
// for every client, kept in state/tabs.ason.

import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { ason } from '../common/ason.ts'
import { agyAccounts } from './agy-accounts.ts'
import { auth } from './auth.ts'
import { command as accountCmd } from './commands/account.ts'
import { forks } from './forks.ts'
import { calls, client, restartHost, testHome, until, useHost } from './host-fixture.test.ts'
import { paths } from './paths.ts'
import { sessions } from './sessions.ts'
import { stats } from './stats.ts'
import { subagents } from './subagents.ts'
import { status } from './status.ts'
import { history } from './history.ts'
import { tabs } from './tabs.ts'
import { config } from './config.ts'
import { eventCheck } from '../common/event-check.ts'

useHost()

type C = ReturnType<typeof client>
let n = 0
const send = (c: C, command: any) => {
	let id = `t${++n}`
	c.conn.send({ ...command, id })
	return id
}
const tabsOf = (c: C) => c.of('tabs').at(-1)?.tabs as any[] | undefined
const ids = (c: C) => tabsOf(c)?.map((t) => t.id)
const ack = (c: C, id: string) => c.events.find((e: any) => e.type === 'ack' && e.id === id) as any
const rejected = (c: C, id: string) => c.events.find((e: any) => e.type === 'rejected' && e.id === id) as any
// Opens a new tab and returns its id, as named in the answer.
const newTab = (c: C, cwd = '/tmp/w', after?: string) =>
	ack(c, send(c, { type: 'tab-new', cwd, ...(after ? { after } : {}) })).tab as string

test('without a default model, new tabs run the intro, which starts by itself; once one is set, tabs use it', async () => {
	config.update({ model: 'hal/intro' })
	let c = client()
	let first = newTab(c)
	expect(sessions.open(first).model).toBe('hal/intro')
	// The intro starts by itself, welcomes and asks nothing.
	await until(() => history.readSync(first).some((r) => r.type === 'turn_end'))
	expect(history.readSync(first).some((r) => r.type === 'user')).toBe(false)
	expect(status.stateOf(first).type).toBe('idle')
	// A headless tab (hal -p) gets the intro model but no scripted start.
	let headless = ack(c, send(c, { type: 'tab-new', cwd: '/tmp/w', interactive: false })).tab as string
	expect(status.stateOf(headless).type).toBe('idle')
	config.update({ model: 'anthropic/claude-opus-5-5' })
	expect(sessions.open(newTab(c)).model).toBe('anthropic/claude-opus-5-5')
})

test('new tabs inherit the source tab model, effort and current cwd', () => {
	let c = client()
	let first = newTab(c)
	let source = newTab(c)
	let meta = sessions.open(source)
	meta.model = 'openai/gpt-6-sol'
	meta.effort = 'high'
	meta.cwd = '/tmp/changed'
	let child = newTab(c, '/tmp/stale', source)
	expect(sessions.open(child)).toMatchObject({ cwd: '/tmp/changed', model: 'openai/gpt-6-sol', effort: 'high' })
	expect(ids(c)).toEqual([first, source, child])
	let independent = newTab(c, '/tmp/separate')
	expect(sessions.open(independent).cwd).toBe('/tmp/separate')
	expect(sessions.open(independent).model).not.toBe('openai/gpt-6-sol')
})

test('new tabs, forks and spawns inherit agy accounts and explicit /account picks', () => {
	mkdirSync(`${testHome()}/secrets`, { recursive: true })
	writeFileSync(
		paths.authFile(),
		ason.stringify({
			agy: [
				{ email: 'one@example.com', keychain: true },
				{ email: 'two@example.com', geminiDir: 'two' },
				{ email: 'three@example.com', geminiDir: 'three' },
			],
			anthropic: [
				{ claudeSdk: 'a', email: 'a@example.com' },
				{ claudeSdk: 'b', email: 'b@example.com' },
			],
		}) + '\n',
		{ mode: 0o600 },
	)
	try {
		let c = client()
		let source = newTab(c)
		sessions.open(source).model = 'agy/gemini-4-neon'
		accountCmd.run('y3', undefined, {
			sessionId: source,
			cwd: '/tmp/w',
			model: 'agy/gemini-4-neon',
			setCwd: () => {},
			setModel: () => {},
			say: () => {},
		})

		// Ctrl-T / tab-new inherits y3 immediately and persists it across restarts.
		let child = newTab(c, '/tmp/w', source)
		expect(stats.plan(child, 'agy/gemini-4-neon')).toMatchObject({ account: 'y3' })
		expect(agyAccounts.selected(child)).toBe('three@example.com')

		// /fork and SPAWN also inherit y3.
		let forked = forks.create(source)
		expect(agyAccounts.selected(forked)).toBe('three@example.com')
		let spawned = subagents.spawn(source, {
			kind: 'interactive',
			prompt: '',
			fork: false,
			cwd: '/tmp/w',
			budget: 0,
		})
		expect(agyAccounts.selected(spawned)).toBe('three@example.com')

		// After a restart (empty in-memory maps), child keeps y3 and new tabs from it still inherit y3.
		agyAccounts.state.picked.clear()
		agyAccounts.state.chosen.clear()
		expect(agyAccounts.selected(child)).toBe('three@example.com')
		let grandChild = newTab(c, '/tmp/w', child)
		expect(agyAccounts.selected(grandChild)).toBe('three@example.com')

		// A new tab without a source tab does not inherit another tab's account.
		let independent = newTab(c, '/tmp/w')
		sessions.open(independent).model = 'agy/gemini-4-neon'
		expect(agyAccounts.selected(independent)).toBe('one@example.com')

		// Rotating auth providers inherit explicit /account picks, but not automatic chosen affinity.
		let claude = newTab(c)
		sessions.open(claude).model = 'anthropic/claude-opus-5-5'
		auth.state.chosen.set(`anthropic ${claude}`, 'b@example.com')
		let autoChild = newTab(c, '/tmp/w', claude)
		expect(auth.state.picked.get(`anthropic ${autoChild}`)).toBeUndefined()
		expect(auth.state.chosen.get(`anthropic ${autoChild}`)).toBeUndefined()

		auth.state.picked.set(`anthropic ${claude}`, 'b@example.com')
		let pickedChild = newTab(c, '/tmp/w', claude)
		expect(auth.state.picked.get(`anthropic ${pickedChild}`)).toBe('b@example.com')
	} finally {
		agyAccounts.state.picked.clear()
		agyAccounts.state.chosen.clear()
		auth.close()
	}
})

test('two clients see the same order after new, move, close and resume', () => {
	let a = client()
	let b = client()
	let x = newTab(a)
	let y = newTab(b)
	let z = newTab(a, '/tmp/w', x)
	expect(ids(a)).toEqual([x, z, y])
	send(b, { type: 'tab-move', sessionId: y, index: 0 })
	expect(ids(a)).toEqual([y, x, z])
	send(a, { type: 'tab-close', sessionId: x })
	expect(ids(b)).toEqual([y, z])
	let r = send(b, { type: 'tab-resume' })
	expect(ack(b, r).tab).toBe(x)
	expect(ids(a)).toEqual([y, x, z])
	expect(ids(b)).toEqual(ids(a))
	expect(tabsOf(a)![0]).toMatchObject({ id: y, name: `Session ${y}`, cwd: '/tmp/w' })
})

test('resume puts each closed tab back where it was, most recent first', () => {
	let a = client()
	let [p, q, r, s] = [newTab(a), newTab(a), newTab(a), newTab(a)]
	send(a, { type: 'tab-close', sessionId: q })
	send(a, { type: 'tab-close', sessionId: s })
	expect(ids(a)).toEqual([p, r])
	send(a, { type: 'tab-resume' })
	expect(ids(a)).toEqual([p, r, s])
	send(a, { type: 'tab-resume', sessionId: q })
	expect(ids(a)).toEqual([p, q, r, s])
	expect(rejected(a, send(a, { type: 'tab-resume' }))).toBeDefined()
})

test('closing a tab aborts its running turn and it cannot continue unseen', async () => {
	let a = client()
	let x = newTab(a)
	expect(rejected(a, send(a, { type: 'tab-close', sessionId: x }))).toBeDefined()
	let y = newTab(a)
	a.conn.send({ type: 'open', sessionId: y })
	send(a, { type: 'submit', sessionId: y, text: 'go' })
	await until(() => calls.length === 1)
	send(a, { type: 'tab-close', sessionId: y })
	expect(ids(a)).toEqual([x])
	await until(() => a.of('turn-end').length)
	expect(a.of('turn-end')[0].status).toBe('paused')
	calls[0]!.push({ type: 'text', text: 'should not appear' }, { type: 'done', reason: 'end' })
	await Bun.sleep(20)
	expect(a.views.get(y)!.items.some((i: any) => i.text === 'should not appear')).toBe(false)
	expect(ack(a, send(a, { type: 'tab-resume' })).tab).toBe(y)
	expect(tabsOf(a)?.find((t) => t.id === y)?.state.type).toBe('paused')
})

test('closing a parent stops owned subagent turns, but leaves an interactive child working', async () => {
	let a = client()
	newTab(a)
	let parent = newTab(a)
	sessions.open(parent).model = 'fake/m1'
	let owned = subagents.spawn(parent, { kind: 'subagent', prompt: 'work', fork: false, cwd: '/tmp/w', budget: 0 })
	let interactive = subagents.spawn(parent, {
		kind: 'interactive',
		prompt: 'independent',
		fork: false,
		cwd: '/tmp/w',
		budget: 0,
	})
	await until(() => calls.length === 2)
	send(a, { type: 'tab-close', sessionId: parent })
	await until(() => history.readSync(owned).some((r) => r.type === 'turn_end'))
	expect(history.readSync(owned).findLast((r) => r.type === 'turn_end')).toMatchObject({ status: 'paused' })
	expect(status.stateOf(interactive).type).toBe('running')
	calls[1]!.push({ type: 'done', reason: 'end' })
	await until(() => status.stateOf(interactive).type === 'idle')
})

test('a child stopped by closing an idle parent cannot restart its closed tab', async () => {
	let a = client()
	newTab(a)
	let parent = newTab(a)
	let child = subagents.spawn(parent, {
		kind: 'subagent',
		prompt: 'work',
		fork: false,
		cwd: '/tmp/w',
		model: 'fake/m1',
		budget: 0,
	})
	await until(() => calls.length === 1)
	send(a, { type: 'tab-close', sessionId: parent })
	await until(() => history.readSync(child).some((r) => r.type === 'turn_end'))
	await Bun.sleep(20)
	expect(status.stateOf(parent).type).toBe('idle')
	expect(calls.length).toBe(1)
})

test('closing a tab blocked on a question cancels it instead of restarting the turn', async () => {
	let a = client()
	newTab(a)
	let id = newTab(a)
	sessions.open(id).model = 'fake/m1'
	a.conn.send({ type: 'open', sessionId: id })
	send(a, { type: 'submit', sessionId: id, text: 'ask' })
	await until(() => calls.length === 1)
	calls[0]!.push(
		{ type: 'tool_call', id: 'b1', name: 'bash', input: { command: 'git reset --hard', description: 'Reset work' } },
		{ type: 'done', reason: 'tool_use' },
	)
	await until(() => a.of('question').length)
	expect(tabsOf(a)!.find((t) => t.id === id)!.question).toBe('approval')
	send(a, { type: 'tab-close', sessionId: id })
	expect(status.stateOf(id).type).toBe('paused')
	expect(history.readSync(id).some((r) => r.type === 'answer' && r.canceled)).toBe(true)
	expect(history.readSync(id).at(-1)).toMatchObject({ type: 'turn_end', status: 'paused' })
	expect(calls.length).toBe(1)
})

test('tab-start prefers last if open in cwd, then the first tab in cwd, then a new one', () => {
	let a = client()
	let p1 = newTab(a, '/tmp/p')
	let q = newTab(a, '/tmp/q')
	let p2 = newTab(a, '/tmp/p')
	let start = (cwd: string, last?: string) => ack(a, send(a, { type: 'tab-start', cwd, ...(last ? { last } : {}) })).tab
	expect(start('/tmp/p', p2)).toBe(p2)
	expect(start('/tmp/p', q)).toBe(p1)
	expect(start('/tmp/p')).toBe(p1)
	send(a, { type: 'tab-close', sessionId: p2 })
	expect(start('/tmp/p', p2)).toBe(p1)
	let r = start('/tmp/r', q)
	expect([p1, q, p2]).not.toContain(r)
	expect(ids(a)).toEqual([p1, q, r])
	// Picking an existing tab changes nothing: only the starter hears.
	let other = client()
	let t = send(other, { type: 'tab-start', cwd: '/tmp/q' })
	expect(ack(other, t).tab).toBe(q)
	expect(ids(other)).toEqual([p1, q, r])
	let before = other.events.length
	start('/tmp/q')
	expect(other.events.length).toBe(before)
})

test('an unreadable session stays a tab, failed with the error, and opening it is refused with it', async () => {
	let a = client()
	newTab(a, '/tmp/p')
	let broken = newTab(a, '/tmp/p')
	writeFileSync(`${paths.sessionDir(broken)}/history.asonl`, '{ type: @@ }\n')
	let tab = tabsOf(client())?.find((t) => t.id === broken)
	expect(tab?.state).toEqual({
		type: 'error',
		message: expect.stringContaining(`${broken}/history.asonl: malformed history`),
	})
	let open = send(a, { type: 'open', sessionId: broken })
	await until(() => rejected(a, open))
	expect(rejected(a, open).reason).toContain('malformed history')
})

test('a session with unreadable metadata fails its own tab, not the tab list', () => {
	let a = client()
	let good = newTab(a, '/tmp/p')
	let broken = newTab(a, '/tmp/p')
	sessions.close(broken)
	writeFileSync(
		`${paths.sessionDir(broken)}/session.ason`,
		`{ id: '${broken}', cwd: '/tmp/p', model: 'fake/m', createdAt: '2026-01-01', blocks: 'huge' }`,
	)
	let b = client()
	expect(tabsOf(b)?.find((t) => t.id === good)?.state.type).not.toBe('error')
	expect(tabsOf(b)?.find((t) => t.id === broken)?.state).toEqual({
		type: 'error',
		message: expect.stringContaining('invalid blocks'),
	})
	expect(ack(a, send(a, { type: 'tab-start', cwd: '/tmp/p', last: broken })).tab).toBe(good)
})

test('a tab wants attention when its turn ends until a client has seen it', async () => {
	let a = client()
	let b = client()
	newTab(a) // the first tab is the offline introduction, not a provider turn
	let x = newTab(a)
	a.conn.send({ type: 'open', sessionId: x })
	send(a, { type: 'submit', sessionId: x, text: 'go' })
	await until(() => calls.length === 1)
	let tab = () => tabsOf(b)!.find((t) => t.id === x)!
	await until(() => tab().state.type === 'running')
	expect(tab().attention).toBeUndefined()
	calls[0]!.push({ type: 'done', reason: 'end' })
	await until(() => tab().attention)
	expect(tab().state.type).toBe('idle')
	expect(typeof tab().attentionAt).toBe('number')
	let recordedAt = tab().attentionAt!
	restartHost()
	let c = client()
	expect(tabsOf(c)!.find((t) => t.id === x)!.attentionAt).toBe(recordedAt)
	send(c, { type: 'tab-seen', sessionId: x })
	expect(tabsOf(c)!.find((t) => t.id === x)!.attention).toBeUndefined()
	expect(tabsOf(c)!.find((t) => t.id === x)!.attentionAt).toBeUndefined()
})

test('tab question and attentionAt metadata accept valid values and reject invalid wire values', () => {
	let tab = { id: 'x', name: 'x', cwd: '/' }
	for (let question of [undefined, 'ordinary', 'approval'])
		expect(eventCheck.invalidEvent({ type: 'tabs', tabs: [{ ...tab, question }] })).toBeUndefined()
	for (let question of [true, 'danger', {}])
		expect(eventCheck.invalidEvent({ type: 'tabs', tabs: [{ ...tab, question }] })).toBe('tabs: invalid question kind')
	for (let attentionAt of [undefined, 0, Date.now()])
		expect(eventCheck.invalidEvent({ type: 'tabs', tabs: [{ ...tab, attentionAt }] })).toBeUndefined()
	for (let attentionAt of [-1, Number.NaN, 'now', true])
		expect(eventCheck.invalidEvent({ type: 'tabs', tabs: [{ ...tab, attentionAt }] })).toBe('tabs: invalid attentionAt')
})

test('final questions stay distinct from unread completions through viewing and restart, until answered', async () => {
	let a = client()
	let id = newTab(a)
	sessions.open(id).model = 'fake/m1'
	a.conn.send({ type: 'open', sessionId: id })
	send(a, { type: 'submit', sessionId: id, text: 'go' })
	await until(() => calls.length === 1)
	calls[0]!.push(
		{ type: 'text', text: '<question>Proceed?</question>\n<summary>Waiting.</summary>' },
		{ type: 'done', reason: 'end' },
	)
	await until(() => a.of('turn-end').length)
	expect(tabsOf(a)!.find((t) => t.id === id)!.state.type).toBe('idle')
	expect(tabsOf(a)!.find((t) => t.id === id)!.question).toBe('ordinary')
	send(a, { type: 'tab-seen', sessionId: id })
	expect(tabsOf(a)!.find((t) => t.id === id)!.question).toBe('ordinary')
	restartHost()
	let b = client()
	expect(tabsOf(b)!.find((t) => t.id === id)!.question).toBe('ordinary')
	b.conn.send({ type: 'open', sessionId: id })
	await until(() => b.of('snapshot').length)
	send(b, { type: 'submit', sessionId: id, text: 'yes' })
	await until(() => tabsOf(b)!.find((t) => t.id === id)!.state.type === 'running')
	expect(tabsOf(b)!.find((t) => t.id === id)!.question).toBeUndefined()
})

test('a tab marked unread while shown keeps its mark until its client shows another', () => {
	let a = client()
	let [x, y] = [newTab(a), newTab(a)]
	let marked = () => tabsOf(a)!.find((t) => t.id === x)!.attention
	send(a, { type: 'visibility', sessionId: x, visible: true })
	tabs.unread([x], x)
	send(a, { type: 'tab-seen', sessionId: x })
	expect(marked()).toBe(true)
	send(a, { type: 'visibility', sessionId: y, visible: true })
	send(a, { type: 'visibility', sessionId: x, visible: true })
	send(a, { type: 'tab-seen', sessionId: x })
	expect(marked()).toBeUndefined()
})

test('tabs, their closed positions and attention survive a host restart', () => {
	let a = client()
	let [x, y, z] = [newTab(a), newTab(a), newTab(a)]
	send(a, { type: 'tab-move', sessionId: z, index: 0 })
	send(a, { type: 'tab-close', sessionId: x })
	expect(existsSync(`${testHome()}/state/tabs.ason`)).toBe(true)
	restartHost()
	let b = client()
	expect(ack(b, send(b, { type: 'tab-start', cwd: '/tmp/w' })).tab).toBe(z)
	expect(ids(b)).toEqual([z, y])
	send(b, { type: 'tab-resume' })
	expect(ids(b)).toEqual([z, x, y])
})

test('a repeated tab command is not carried out again', () => {
	let a = client()
	newTab(a)
	a.conn.send({ type: 'tab-new', cwd: '/tmp/w', id: 'same' })
	a.conn.send({ type: 'tab-new', cwd: '/tmp/w', id: 'same' })
	expect(ids(a)!.length).toBe(2)
	expect(a.events.filter((e: any) => e.id === 'same').map((e: any) => e.tab)).toEqual([ids(a)![1], ids(a)![1]])
})

test('bad tab commands are refused', () => {
	let a = client()
	let x = newTab(a)
	expect(rejected(a, send(a, { type: 'tab-move', sessionId: x, index: 'first' }))).toBeDefined()
	expect(rejected(a, send(a, { type: 'tab-close', sessionId: 'nope' }))).toBeDefined()
	expect(rejected(a, send(a, { type: 'tab-resume', sessionId: 'nope' }))).toBeDefined()
	expect(rejected(a, send(a, { type: 'tab-new' }))).toBeDefined()
	expect(ids(a)).toEqual([x])
})

test('a malformed tabs.ason is refused and left untouched', () => {
	newTab(client())
	restartHost()
	writeFileSync(`${testHome()}/state/tabs.ason`, '{ open: [')
	let b = client()
	expect(rejected(b, send(b, { type: 'tab-start', cwd: '/tmp/w' }))).toBeDefined()
	expect(readFileSync(`${testHome()}/state/tabs.ason`, 'utf8')).toBe('{ open: [')
})

test('tab-start without a cwd (the browser) takes last if open, else the first tab, else a new one in the host cwd', () => {
	let a = client()
	let first = ack(a, send(a, { type: 'tab-start' })).tab as string
	expect(sessions.open(first).cwd).toBe(process.cwd())
	let p = newTab(a, '/tmp/p')
	expect(ack(a, send(a, { type: 'tab-start', last: p })).tab).toBe(p)
	send(a, { type: 'tab-close', sessionId: p })
	expect(ack(a, send(a, { type: 'tab-start', last: p })).tab).toBe(first)
	expect(ids(a)).toEqual([first])
})
