// The /sync review tab on the host (tasks b81, 79m): each /sync
// replaces the client home's review tab with a fresh session on the
// invoking tab's model, SYNC calls reach that terminal and its step
// answers them, and a tab without a terminal says so.
import { expect, test } from 'bun:test'
import { mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { calls, client, created, testHome, until, useHost } from './host-fixture.test.ts'
import { history } from './history.ts'
import { paths } from './paths.ts'
import { pluginHistory } from './plugin-history.ts'
import { pluginSyncSession } from './plugin-sync-session.ts'
import { sessions } from './sessions.ts'
import { status } from './status.ts'
import { tabs } from './tabs.ts'
import { syncTool } from './tools/sync.ts'

useHost()

const home = 'f'.repeat(16)
const syncCall = (id: string, cmd: string) => ({ type: 'tool_call' as const, id, name: 'tool', input: { cmd } })
const result = (n: number) => JSON.stringify(calls[n]!.input.messages.at(-1))
const reviews = (a: ReturnType<typeof client>) => a.of('sync').filter((e: any) => e.review)
const outputs = (id: string) => history.readSync(id).flatMap((r) => (r.type === 'output' ? [r.text] : []))

test('/sync lists the differing files, then the model reviews over SYNC on the invoking model', async () => {
	mkdirSync(join(testHome(), 'plugins'))
	pluginHistory.init(join(testHome(), 'plugins'))
	let a = client()
	let first = created(a)
	let local = client()
	let other = created(local)
	local.conn.send({ type: 'submit', sessionId: other, text: '/sync' })
	await until(() => local.of('output').some((e: any) => e.text?.includes('hal -r')))

	// /sync compares before any model call; the plain list comes first.
	a.conn.send({ type: 'sync', op: 'inventory', home, names: [], id: 'inv' })
	a.conn.send({ type: 'submit', sessionId: first, text: '/sync' })
	await until(() => reviews(a).length === 1)
	let old = a.of('go').at(-1).tab
	expect(a.of('go').at(-1)).toMatchObject({ sessionId: first })
	expect(sessions.open(old)).toMatchObject({ model: 'fake/m1', name: `Sync ${home.slice(0, 6)}` })
	expect(reviews(a).at(-1)).toMatchObject({ review: old, ask: { op: 'compare' } })
	expect(calls.length).toBe(0)
	let files = [
		{
			file: 'USER.md',
			base: 'Ask first.\nAsk two.\n',
			client: 'Ask later.\nAsk only for approval.\n',
			server: 'Ask before edits.\nAsk two.\n',
		},
		{ file: 'notes.ts', base: 'a\nb\n', client: 'a\nb\nmine\n', server: 'theirs\na\nb\n' },
	]
	a.conn.send({ type: 'sync', op: 'step', session: old, say: '', files, me: 'air', host: 'h.example.com', id: 's1' })
	await until(() => calls.length === 1)
	expect(outputs(old).at(-1)).toMatch(new RegExp(`notes\\.ts.*merges cleanly[^]*/file/sync-${old}/$`))
	expect(calls[0]!.input.system).toContain('SYNC compare')

	// The model's first compare reuses that comparison.
	calls[0]!.push(syncCall('t1', 'SYNC compare'), { type: 'done', reason: 'tool_use' })
	await until(() => calls.length === 2)
	expect(reviews(a).length).toBe(1)
	expect(result(1)).toContain('Merges cleanly')
	let page = readFileSync(`${paths.fileDir()}/sync-${old}/index.html`, 'utf8')
	expect(page).toContain('"server":"theirs\\na\\nb\\n"')

	// Apply needs a proposal; then it sends exactly the proposed merge.
	calls[1]!.push(syncCall('t2', "SYNC apply 'USER.md'"), { type: 'done', reason: 'tool_use' })
	await until(() => calls.length === 3)
	expect(result(2)).toContain('Nothing proposed')
	calls[2]!.push(syncCall('t3', "SYNC propose 'USER.md' { use: 'merge', pick: ['server'] }"), {
		type: 'done',
		reason: 'tool_use',
	})
	await until(() => calls.length === 4)
	calls[3]!.push(syncCall('t4', "SYNC apply 'USER.md'"), { type: 'done', reason: 'tool_use' })
	await until(() => reviews(a).length === 2)
	expect(reviews(a).at(-1).ask).toEqual({
		op: 'apply',
		file: 'USER.md',
		text: 'Ask before edits.\nAsk only for approval.\n',
	})
	a.conn.send({ type: 'sync', op: 'step', session: old, say: 'USER.md is now the same.', id: 's2' })
	await until(() => calls.length === 5)
	calls[4]!.push({ type: 'text', text: 'Done.' }, { type: 'done', reason: 'end' })
	await until(() => status.stateOf(old).type === 'idle')

	// A repeat replaces the tab. /sync typed in the review tab itself
	// follows to its replacement: the go arrives while that tab is still
	// open, or the terminal would leave it first and ignore it.
	let open = tabs.file().open.length
	pluginSyncSession.checkMs = 20
	a.conn.send({ type: 'open', sessionId: old })
	a.conn.send({ type: 'submit', sessionId: old, text: '/sync' })
	await until(() => reviews(a).length === 3)
	let go = a.of('go').at(-1)
	expect(go.sessionId).toBe(old)
	expect(go.tab).not.toBe(old)
	let before = a.events.slice(0, a.events.indexOf(go)).filter((e) => e.type === 'tabs')
	expect(before.at(-1)!.tabs.map((t) => t.id)).toContain(old)
	expect(tabs.file().open.length).toBe(open)
	expect(tabs.file().open).not.toContain(old)

	// A terminal that leaves ends the wait with the reason.
	a.conn.close()
	await until(() =>
		history.readSync(go.tab).some((r) => r.type === 'output' && r.error && r.text.includes('not connected')),
	)
	pluginSyncSession.checkMs = 5000
	expect(calls.length).toBe(5)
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

test('SYNC resolves each merge conflict as picked', () => {
	let text = 'a\n<<<<<<< local\nx\n=======\ny\n>>>>>>> server\nb\n<<<<<<< local\np\n=======\nq\n>>>>>>> server\n'
	expect(syncTool.resolve(text, ['server', 'both'])).toBe('a\ny\nb\np\nq\n')
	expect(() => syncTool.resolve(text, ['local'])).toThrow('2 conflicts')
})
