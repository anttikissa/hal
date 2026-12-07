import { expect, test } from 'bun:test'
import { calls, client, created, fresh, records, until, useHost } from '../host-fixture.test.ts'
import { history } from '../history.ts'
import { prompts } from '../prompts.ts'

useHost()

test('/queue lists in order, next steers a running turn, clear drops only queued messages', async () => {
	let a = client()
	let id = created(a)
	let b = client()
	b.conn.send({ type: 'open', sessionId: id })
	await until(() => b.views.has(id))
	let send = (text: string) => a.conn.send({ type: 'submit', sessionId: id, text })
	send('working')
	await until(() => calls.length === 1)
	send('/queue first')
	send('/queue second')
	await until(() => b.views.get(id)?.inbox.length === 2)
	send('/queue')
	await until(() => a.of('output').some((e) => e.text.includes('1. first\n2. second')))
	send('/queue next')
	await until(() => b.views.get(id)?.inbox.some((m) => m.text === 'first' && m.delivery !== 'after-turn'))
	expect(b.views.get(id)?.inbox.map((m) => [m.text, m.delivery === 'after-turn'])).toEqual([
		['first', false],
		['second', true],
	])
	send('/queue clear')
	await until(() => b.views.get(id)?.inbox.length === 1)
	await until(() => a.of('output').some((e) => e.notice && e.text === 'Queue item #1 was dropped: second'))
	expect((await fresh(id)).inbox.map((m) => m.text)).toEqual(['first'])
	calls[0]!.push({ type: 'done', reason: 'end' })
	await until(() => calls.length === 2)
	expect(calls[1]!.input.messages.at(-1).blocks[0].text).toContain('first')
})

test('/queue next starts the oldest as a new turn when no turn is running', async () => {
	let a = client()
	let id = created(a)
	let send = (text: string) => a.conn.send({ type: 'submit', sessionId: id, text })
	send('working')
	await until(() => calls.length === 1)
	send('/queue later')
	await until(() => a.views.get(id)?.inbox.length === 1)
	a.conn.send({ type: 'pause', sessionId: id })
	await until(() => a.views.get(id)?.state.type === 'paused')
	send('/queue next')
	await until(() => calls.length === 2)
	expect(a.views.get(id)?.inbox).toEqual([])
	expect(calls[1]!.input.messages.at(-1).blocks[0].text).toContain('later')
})

test('/queue drop takes a number or drops the newest; web drops target IDs and refuse stale clicks', async () => {
	let a = client()
	let id = created(a)
	let send = (text: string) => a.conn.send({ type: 'submit', sessionId: id, text })
	send('working')
	await until(() => calls.length === 1)
	a.conn.send({ type: 'submit', sessionId: id, text: 'keep it', queue: true, id: 'it' })
	a.conn.send({ type: 'submit', sessionId: id, text: 'numeric id', queue: true, id: '2' })
	a.conn.send({ type: 'submit', sessionId: id, text: 'oops', queue: true, id: 'oops' })
	send('/queue drop it')
	send('/queue help')
	await until(() => a.of('output').some((e) => e.text.includes('/queue drop [n]')))
	expect((await fresh(id)).inbox.map((m) => m.text)).toEqual(['keep it', 'numeric id', 'oops', 'drop it'])
	send('/queue drop')
	await until(() => a.views.get(id)?.inbox.length === 3)
	expect((await fresh(id)).inbox.map((m) => m.text)).toEqual(['keep it', 'numeric id', 'oops'])
	expect((await records(id)).filter((r) => r.type === 'command').map((r) => r.text)).toEqual([
		'/queue drop it',
		'/queue help',
		'/queue drop 4',
	])
	send('/queue drop 1')
	await until(() => a.views.get(id)?.inbox.length === 2)
	send('/queue drop --id 2')
	await until(() => a.views.get(id)?.inbox.length === 1)
	expect((await fresh(id)).inbox.map((m) => m.text)).toEqual(['oops'])
	send('/queue drop --id 2')
	await until(() => a.of('output').some((e) => e.text.includes('already delivered or dropped')))
	expect((await fresh(id)).inbox.map((m) => m.text)).toEqual(['oops'])
})

test('/queue lists and drops pending next-round messages so the turn never reads them', async () => {
	let a = client()
	let id = created(a)
	let send = (text: string) => a.conn.send({ type: 'submit', sessionId: id, text })
	send('working')
	await until(() => calls.length === 1)
	prompts.submit(id, 'bad first', 'nr1', 'soft-steer', { from: '2-peer', label: '2-peer (tab 2)', advisory: true })
	prompts.submit(id, 'bad second', 'nr2', 'soft-steer', { from: '2-peer', label: '2-peer (tab 2)', advisory: true })
	await until(() => a.views.get(id)?.inbox.length === 2)
	send('/queue')
	await until(() =>
		a.of('output').some((e) => e.text.includes('1. (next round) bad first\n2. (next round) bad second')),
	)
	send('/queue drop --id nr1')
	await until(() => a.views.get(id)?.inbox.length === 1)
	send('/queue drop 1')
	await until(() => a.views.get(id)?.inbox.length === 0)
	expect((await fresh(id)).inbox).toEqual([])
	calls[0]!.push({ type: 'done', reason: 'end' })
	await until(() => a.views.get(id)?.state.type === 'idle')
	expect(calls.length).toBe(1)
	expect(history.readSync(id).some((r) => r.type === 'user' && JSON.stringify(r).includes('bad'))).toBe(false)
})
