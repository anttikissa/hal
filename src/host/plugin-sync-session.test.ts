// The /sync review tab on the host (tasks b81, 79m): each /sync
// replaces the client home's review tab with a fresh session on the
// invoking tab's model, SYNC calls reach that terminal and its step
// answers them, and a tab without a terminal says so.
import { expect, test } from 'bun:test'
import { mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { calls, client, created, testHome, until, useHost } from './host-fixture.test.ts'
import { paths } from './paths.ts'
import { pluginHistory } from './plugin-history.ts'
import { pluginSyncSession } from './plugin-sync-session.ts'
import { sessions } from './sessions.ts'
import { status } from './status.ts'
import { tabs } from './tabs.ts'

useHost()

const home = 'f'.repeat(16)
const syncCall = (id: string, cmd: string) => ({ type: 'tool_call' as const, id, name: 'tool', input: { cmd } })
const result = (n: number) => JSON.stringify(calls[n]!.input.messages.at(-1))

test('/sync opens a review tab on the invoking model and relays SYNC to its terminal', async () => {
	mkdirSync(join(testHome(), 'plugins'))
	pluginHistory.init(join(testHome(), 'plugins'))
	let a = client()
	let first = created(a)
	let local = client()
	let other = created(local)
	local.conn.send({ type: 'submit', sessionId: other, text: '/sync' })
	await until(() => local.of('output').some((e: any) => e.text?.includes('hal -r')))

	a.conn.send({ type: 'sync', op: 'inventory', home, names: [], id: 'inv' })
	a.conn.send({ type: 'submit', sessionId: first, text: '/sync' })
	await until(() => calls.length === 1)
	let old = a.of('go').at(-1).tab
	expect(a.of('go').at(-1)).toMatchObject({ sessionId: first })
	expect(sessions.open(old)).toMatchObject({ model: 'fake/m1', name: `Sync ${home.slice(0, 6)}` })
	expect(calls[0]!.input.system).toContain('SYNC compare')

	// SYNC compare reaches the terminal; its step returns the diffs and the page.
	calls[0]!.push(syncCall('t1', 'SYNC compare'), { type: 'done', reason: 'tool_use' })
	await until(() => a.of('sync').some((e: any) => e.review))
	expect(a.of('sync').at(-1)).toMatchObject({ review: old, ask: { op: 'compare' } })
	let files = [{ file: 'USER.md', base: 'a\nb\n', client: 'a\nb\nmine\n', server: 'theirs\na\nb\n' }]
	a.conn.send({ type: 'sync', op: 'step', session: old, say: '', files, me: 'air', host: 'h.example.com', id: 's1' })
	await until(() => calls.length === 2)
	expect(result(1)).toContain(`/file/sync-${old}/`)
	expect(result(1)).toContain('Clean merge')
	let page = readFileSync(`${paths.fileDir()}/sync-${old}/index.html`, 'utf8')
	expect(page).toContain('"server":"theirs\\na\\nb\\n"')

	// Apply needs a proposal; then it sends exactly the proposed text.
	calls[1]!.push(syncCall('t2', "SYNC apply 'USER.md'"), { type: 'done', reason: 'tool_use' })
	await until(() => calls.length === 3)
	expect(result(2)).toContain('Nothing proposed')
	calls[2]!.push(syncCall('t3', "SYNC propose 'USER.md'\n!!START\ntheirs\na\nb\nmine\n!!END"), {
		type: 'done',
		reason: 'tool_use',
	})
	await until(() => calls.length === 4)
	calls[3]!.push(syncCall('t4', "SYNC apply 'USER.md'"), { type: 'done', reason: 'tool_use' })
	await until(() => a.of('sync').filter((e: any) => e.review).length === 2)
	expect(a.of('sync').at(-1).ask).toEqual({ op: 'apply', file: 'USER.md', text: 'theirs\na\nb\nmine\n' })
	a.conn.send({ type: 'sync', op: 'step', session: old, say: 'USER.md is now the same.', id: 's2' })
	await until(() => calls.length === 5)
	calls[4]!.push({ type: 'text', text: 'Done.' }, { type: 'done', reason: 'end' })
	await until(() => status.stateOf(old).type === 'idle')

	// A repeat replaces the tab. /sync typed in the review tab itself
	// follows to its replacement: the go arrives while that tab is still
	// open, or the terminal would leave it first and ignore it.
	let open = tabs.file().open.length
	a.conn.send({ type: 'open', sessionId: old })
	a.conn.send({ type: 'submit', sessionId: old, text: '/sync' })
	await until(() => calls.length === 6)
	let go = a.of('go').at(-1)
	expect(go.sessionId).toBe(old)
	expect(go.tab).not.toBe(old)
	let before = a.events.slice(0, a.events.indexOf(go)).filter((e) => e.type === 'tabs')
	expect(before.at(-1)!.tabs.map((t) => t.id)).toContain(old)
	expect(tabs.file().open.length).toBe(open)
	expect(tabs.file().open).not.toContain(old)

	// A terminal that leaves ends the wait with the reason.
	pluginSyncSession.checkMs = 20
	calls[5]!.push(syncCall('t5', 'SYNC compare'), { type: 'done', reason: 'tool_use' })
	await until(() => a.of('sync').filter((e: any) => e.review).length === 3)
	a.conn.close()
	await until(() => calls.length === 7)
	pluginSyncSession.checkMs = 5000
	expect(result(6)).toContain('not connected')
	calls[6]!.push({ type: 'done', reason: 'end' })
	pluginHistory.state = {
		dir: undefined,
		personal: undefined,
		home: new Map(),
		watchers: [],
		error: undefined,
		versions: new Map(),
		heads: new Map(),
	}
})
