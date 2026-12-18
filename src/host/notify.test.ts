import { expect, test } from 'bun:test'
import { calls, client, created, until, useHost } from './host-fixture.test.ts'
import { push } from './push.ts'
import { sessions } from './sessions.ts'

useHost()

// Runs one turn in `id` that replies `text`, counting pushes meanwhile.
async function turn(c: ReturnType<typeof client>, id: string, text: string, interactive = true): Promise<number> {
	let pushed = 0
	let original = push.notify
	push.notify = async () => void pushed++
	try {
		let ends = c.of('turn-end').length
		c.conn.send({ type: 'submit', sessionId: id, text: 'go', interactive })
		await until(() => calls.length)
		calls.shift()!.push({ type: 'text', text }, { type: 'done', reason: 'end' })
		await until(() => c.of('turn-end').length > ends)
		await Bun.sleep(5)
	} finally {
		push.notify = original
	}
	return pushed
}

test('a turn end reaches the user once: nothing if watched, a notice if another tab is, else a push', async () => {
	let a = client(),
		b = client()
	let one = created(a),
		two = created(a)
	b.conn.send({ type: 'open', sessionId: one })

	// b watches the session itself: no notice anywhere, no push.
	b.conn.send({ type: 'visibility', sessionId: one, visible: true })
	a.conn.send({ type: 'visibility', sessionId: two, visible: true })
	expect(await turn(a, one, 'first')).toBe(0)
	expect(a.of('notice')).toEqual([])

	// Only another tab is watched: a notice there, with the reply's summary, and no push.
	b.conn.send({ type: 'visibility', sessionId: one, visible: false })
	expect(await turn(a, one, 'working on it\n\n<summary>tests pass, pushed to main</summary>\n')).toBe(0)
	expect(a.of('notice')).toMatchObject([{ session: one, kind: 'done', line: 'tests pass, pushed to main' }])
	expect(b.of('notice')).toEqual([])

	// Nobody watches: a push, no notice.
	a.conn.send({ type: 'visibility', sessionId: two, visible: false })
	expect(await turn(a, one, '<summary>third</summary>')).toBe(1)
	expect(a.of('notice')).toHaveLength(1)

	// History keeps both the notice and the push, newest first, for a client that saw neither.
	let c = client()
	c.conn.send({ type: 'notice-history' })
	await until(() => c.of('notice-history').length)
	let entries = c.of('notice-history')[0]!.entries
	expect(entries).toMatchObject([
		{ session: one, kind: 'done', line: 'third' },
		{ session: one, kind: 'done', line: 'tests pass, pushed to main' },
	])
	expect(entries[0].block).toMatch(/^\d+$/)
})

test('a scripted session never notifies, until a human prompt takes it over', async () => {
	let a = client()
	let id = created(a)
	sessions.open(id).interactive = false
	expect(await turn(a, id, '[\n  {id: 1}\n]', false)).toBe(0)
	expect(await turn(a, id, '<summary>mine now</summary>')).toBe(1)
})

test('unknown visibility reports are rejected', () => {
	let c = client()
	c.conn.send({ type: 'visibility', sessionId: '../missing', visible: true })
	expect(c.of('rejected').at(-1).reason).toContain('visibility:')
})
