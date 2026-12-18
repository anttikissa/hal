// The remote terminal's side of a /sync review (tasks b81, 79m) between
// two homes in one process, as in plugin-sync.test.ts: the indicator and
// notices follow the comparison without moving focus, a comparison
// returns each file's texts and the excluded files, an agreed text
// reaches both homes, a stale apply writes nothing, and ignore and
// unignore change what syncs.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { SyncRequest } from '../common/plugin-sync.ts'
import type { Event } from '../common/protocol.ts'
import { pluginHistory } from './plugin-history.ts'
import { pluginReports } from './plugin-reports.ts'
import { pluginSync } from './plugin-sync.ts'
import { pluginSyncClient } from './plugin-sync-client.ts'
import { pluginSyncReview } from './plugin-sync-review.ts'
import { plugins, type Loaded } from './plugins.ts'
import { paths } from './paths.ts'

type Side = { home: string; dir: string; hist: typeof pluginHistory.state; files: Map<string, Loaded> }

const saved = {
	hist: pluginHistory.state,
	files: plugins.state.files,
	home: paths.state.home,
	send: pluginSyncClient.send,
	report: plugins.report,
	deliver: pluginReports.deliver,
	onChange: pluginSyncClient.onChange,
	onReview: pluginSyncClient.onReview,
	show: pluginSyncReview.show,
}
let root = '',
	client: Side,
	server: Side
let sent: any[] = [],
	steps: any[] = [],
	notices: any[] = [],
	shown: (string | undefined)[] = []

function makeSide(name: string): Side {
	let home = join(root, name),
		dir = join(home, 'plugins')
	mkdirSync(dir, { recursive: true })
	let s: Side = {
		home,
		dir,
		hist: {
			dir: undefined,
			personal: undefined,
			home: new Map(),
			watchers: [],
			error: undefined,
			versions: new Map(),
			heads: new Map(),
		},
		files: new Map(),
	}
	use(s)
	pluginHistory.init(dir)
	return s
}

function use(s: Side): void {
	pluginHistory.state = s.hist
	plugins.state.files = s.files
	paths.state.home = s.home
}

function on<T>(s: Side, fn: () => T): T {
	use(s)
	try {
		return fn()
	} finally {
		use(client)
	}
}

function put(s: Side, file: string, text: string): void {
	on(s, () => {
		let path = join(s.dir, file)
		writeFileSync(path, text)
		pluginHistory.seen(path)
		s.files.set(path, { path, hash: '', hooks: [], portable: true })
	})
}

const read = (s: Side, file: string) =>
	existsSync(join(s.dir, file)) ? readFileSync(join(s.dir, file), 'utf8') : undefined

// The host answers as host.ts would; review steps are collected.
function answer(c: any): void {
	if (c.op === 'step') return void steps.push(c)
	let events: Event[] = [
		on(server, () => pluginSync.command({ deliver: () => {} }, c)).reply,
		{ type: 'ack', id: c.id },
	]
	queueMicrotask(() => events.forEach((e) => pluginSyncClient.event(e)))
}

// One review step in session `s`, as the host's SYNC tool would ask for it.
async function step(ask: SyncRequest = { op: 'compare' }) {
	let before = steps.length
	pluginSyncClient.event({ type: 'sync', review: 's', ask })
	while (steps.length === before) await Bun.sleep(1)
	return steps.at(-1)
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'hal-plugin-review-'))
	plugins.report = () => {}
	server = makeSide('server')
	client = makeSide('client')
	sent = []
	steps = []
	notices = []
	shown = []
	pluginReports.deliver = (e) => void notices.push(e)
	pluginSyncReview.state = { compared: new Map(), announced: new Set() }
	pluginSyncReview.start('example.com', (text) => void shown.push(text))
	pluginSyncClient.state.connected = true
	pluginSyncClient.send = (c) => (sent.push(c), answer(c))
})

afterEach(() => {
	clearTimeout(pluginSyncClient.state.timer)
	pluginSyncClient.state = { ...pluginSyncClient.state, active: false }
	pluginSync.onLocal = () => {}
	rmSync(root, { recursive: true, force: true })
})

afterAll(() => {
	Object.assign(pluginSyncClient, { send: saved.send, onChange: saved.onChange, onReview: saved.onReview })
	Object.assign(pluginReports, { deliver: saved.deliver })
	pluginSyncReview.show = saved.show
	pluginHistory.state = saved.hist
	plugins.state.files = saved.files
	if (saved.home === undefined) paths.state.home = undefined
	else paths.state.home = saved.home
	plugins.report = saved.report
})

test('startup shows a count and one notice, never focus; ignore drops a file until unignored', async () => {
	put(client, 'theme.ts', 'export const portable = true // dark')
	put(server, 'theme.ts', 'export const portable = true // light')
	put(client, 'keys.ts', 'export const portable = true // mine')
	await pluginSyncClient.compare()
	expect(shown.at(-1)).toBe('Files differ (2) — /sync')
	expect(notices).toHaveLength(1)
	expect(notices[0]).toMatchObject({ type: 'notice', key: 'sync', line: 'keys.ts, theme.ts — /sync' })
	expect(sent.every((c) => c.type === 'sync' && c.op !== 'step')).toBe(true)
	await pluginSyncClient.compare()
	expect(notices).toHaveLength(1)

	let first = await step()
	expect(first).toMatchObject({ host: 'example.com' })
	expect(first.files).toEqual([
		{ file: 'keys.ts', client: 'export const portable = true // mine' },
		{
			file: 'theme.ts',
			client: 'export const portable = true // dark',
			server: 'export const portable = true // light',
		},
	])
	let off = await step({ op: 'ignore', file: 'keys.ts' })
	expect(off.say).toContain('no longer syncs keys.ts')
	expect(readFileSync(join(client.dir, '.syncignore'), 'utf8')).toBe('keys.ts\n')
	expect(shown.at(-1)).toBe('Files differ (1) — /sync')
	let next = await step()
	expect(next.files.map((f: any) => f.file)).toEqual(['theme.ts'])
	expect(next.say).toContain("SYNC unignore '<file>'")
	expect(next.say).toContain('keys.ts')
	await step({ op: 'unignore', file: 'keys.ts' })
	expect(readFileSync(join(client.dir, '.syncignore'), 'utf8')).toBe('')
})

test('an agreed text reaches both homes; a stale apply writes nothing', async () => {
	put(client, 'notes.ts', 'a\nb\nc\n')
	put(server, 'notes.ts', 'a\nb\nC\n')
	await step()
	let done = await step({ op: 'apply', file: 'notes.ts', text: 'A\nb\nC\n' })
	expect(done.failed).toBeUndefined()
	expect(read(client, 'notes.ts')).toBe('A\nb\nC\n')
	expect(read(server, 'notes.ts')).toBe('A\nb\nC\n')
	expect(existsSync(join(client.dir, 'notes.ts.server'))).toBe(false)

	put(client, 'notes.ts', 'mine\nb\nC\n')
	put(server, 'notes.ts', 'theirs\nb\nC\n')
	let both = await step()
	expect(both.files).toEqual([
		{ file: 'notes.ts', base: 'A\nb\nC\n', client: 'mine\nb\nC\n', server: 'theirs\nb\nC\n' },
	])
	put(server, 'notes.ts', 'later\nb\nC\n')
	let stale = await step({ op: 'apply', file: 'notes.ts', text: 'both\nb\nC\n' })
	expect(stale.failed).toBe(true)
	expect(stale.say).toContain('nothing was written')
	expect(read(client, 'notes.ts')).toBe('mine\nb\nC\n')
	expect(read(server, 'notes.ts')).toBe('later\nb\nC\n')
})

test('an agreed deletion removes the file on both homes', async () => {
	put(client, 'old.ts', 'x\n')
	put(server, 'old.ts', 'y\n')
	await step()
	let done = await step({ op: 'apply', file: 'old.ts' })
	expect(done.failed).toBeUndefined()
	expect(read(client, 'old.ts')).toBeUndefined()
	expect(read(server, 'old.ts')).toBeUndefined()
	expect((await step()).files).toEqual([])
})
