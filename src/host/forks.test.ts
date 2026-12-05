import { expect, test } from 'bun:test'
import { titles } from '../common/titles.ts'
import { transcript } from '../common/transcript.ts'
import { replay } from '../common/replay.ts'
import { subagents } from './subagents.ts'
import { forks } from './forks.ts'
import { history } from './history.ts'
import { useHost } from './host-fixture.test.ts'
import { sessions } from './sessions.ts'
import { rebases } from './rebases.ts'

useHost()

test('fork rebase restores the inherited starting state while retaining explicit fork overrides', () => {
	let source = sessions.create({ cwd: '/tmp', model: 'fake/m1' })
	history.submit(source.id, 'work')
	let change = history.append(source.id, { type: 'change', cwd: '/changed', previous: { cwd: source.cwd } })
	source.cwd = '/changed'
	history.append(source.id, { type: 'turn_end', status: 'completed', usage: {} })
	for (let cwd of ['/changed', '/override']) {
		let child = sessions.create({ cwd, model: source.model })
		subagents.fork(source.id, child.id)
		let base = history.readSync(child.id).at(-1)!.n!
		rebases.apply(child.id, { base, drop: [change.n!], edit: [] })
		expect(child.cwd).toBe(cwd === '/override' ? '/override' : '/tmp')
	}
})

test('nested forks retain message origins without changing provider replay or marking new messages', () => {
	let parent = sessions.create({ cwd: '/tmp', model: 'fake/m1' }).id
	history.submit(parent, 'first prompt')
	history.append(parent, { type: 'assistant', block: { type: 'text', text: 'first answer' } })
	history.append(parent, { type: 'command', text: '/help' })
	let child = sessions.create({ cwd: '/tmp', model: 'fake/m1' }).id
	subagents.fork(parent, child)
	history.submit(child, 'second prompt')
	history.append(child, { type: 'assistant', block: { type: 'text', text: 'second answer' } })
	let grandchild = sessions.create({ cwd: '/tmp', model: 'fake/m1' }).id
	subagents.fork(child, grandchild)
	let records = history.readSync(grandchild)
	let items = records.flatMap((r) => transcript.recordItems(r, 0))
	expect(
		items.filter((i) => i.type === 'prompt' || i.type === 'text' || i.type === 'command').map((i) => titles.who(i)),
	).toEqual([`You (in ${parent})`, `Hal (in ${parent})`, undefined, `You (in ${child})`, `Hal (in ${child})`])
	expect(items.find((i) => i.type === 'command')?.originSession).toBe(parent)
	expect(replay.toMessages(records)).toEqual(replay.toMessages(history.readSync(child)))
	history.submit(grandchild, 'new here')
	let fresh = transcript.recordItems(history.readSync(grandchild).at(-1)!, 0)[0]!
	expect(titles.who(fresh)).toBe('You')
	expect(fresh.originSession).toBeUndefined()
})

test('forked and spawned children inherit the parent session timezone before their first turn', () => {
	let parent = sessions.create({ cwd: '/tmp', model: 'fake/m1' })
	parent.timezone = 'Europe/Helsinki'
	history.append(parent.id, {
		type: 'user',
		blocks: [{ type: 'text', text: 'before fork' }],
		ts: '2026-12-05T22:05:00.000Z',
	})
	history.append(parent.id, { type: 'assistant', block: { type: 'text', text: 'ok' }, ts: '2026-12-05T22:06:00.000Z' })
	history.append(parent.id, { type: 'turn_end', status: 'completed', usage: {}, ts: '2026-12-05T22:06:01.000Z' })
	let forked = forks.create(parent.id)
	expect(sessions.open(forked).timezone).toBe('Europe/Helsinki')
	// Switching the fork's timezone keeps the shared prefix byte-identical to the parent.
	sessions.open(forked).timezone = 'America/New_York'
	history.append(forked, {
		type: 'user',
		blocks: [{ type: 'text', text: 'after fork' }],
		ts: '2026-12-05T22:30:00.000Z',
	})
	let parentMsgs = replay.toMessages(history.readSync(parent.id))
	let forkMsgs = replay.toMessages(history.readSync(forked))
	expect(forkMsgs.slice(0, parentMsgs.length)).toEqual(parentMsgs)
	expect(forkMsgs.at(-1)!.blocks).toEqual([{ type: 'text', text: '[2026-12-05 17:30 u5; you wrote a2]\nafter fork' }])
	let spawned = subagents.spawn(parent.id, { kind: 'interactive', fork: false, budget: 0, cwd: '/tmp', prompt: '' })
	expect(sessions.open(spawned).timezone).toBe('Europe/Helsinki')
})
