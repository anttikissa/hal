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
	let forked = forks.create(parent.id)
	expect(sessions.open(forked).timezone).toBe('Europe/Helsinki')
	let spawned = subagents.spawn(parent.id, { kind: 'interactive', fork: false, budget: 0, cwd: '/tmp', prompt: '' })
	expect(sessions.open(spawned).timezone).toBe('Europe/Helsinki')
})
