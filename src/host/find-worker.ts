// Entry point of the find worker, which keeps search off the host's
// thread. Importing this module in the host does no work. A query answers
// "which tab did this?": hits fold into one row per tab before the result
// limit (task yhm).
import { isMainThread } from 'worker_threads'
import { statSync } from 'fs'
import { homedir } from 'os'
import {
	findQuery,
	type FindBatch,
	type FindFilter,
	type FindKind,
	type FindPreview,
	type FindQuery,
	type FindResult,
} from '../common/find.ts'
import { history } from './history.ts'
import { paths } from './paths.ts'
import { pages } from './pages.ts'
import { findIndex, type FindRow } from './find-index.ts'
import { generations } from './generations.ts'
import type { Database } from 'bun:sqlite'
import type { SessionMeta } from './sessions.ts'
// `here`: the tab Find opened from; `tabs`: the open tabs in order, from
// the host (in:).
type Search = {
	channel: string
	request: string
	query: string
	kinds?: FindFilter[]
	here?: string
	tabs?: string[]
	limit?: number
	meta?: SessionMeta[]
}
type Reply = { channel: string; batch: FindBatch }
// What every hit in one search shares: the query, its sessions, and
// whether rows fold into tabs.
type Context = { q: FindQuery; now: number; ids?: Set<string>; tabs: boolean }
type Tab = { best: FindResult; count: number }

// The label naming why a row matched.
const why: Record<FindKind, string> = {
	metadata: 'title',
	commit: 'commit',
	user: 'request',
	assistant: 'reply',
	thinking: 'reasoning',
	'tool-call': 'tool',
	'tool-output': 'tool',
	other: 'other',
}
// A tool call is labeled by its command verb: tool { cmd: 'READ "a.ts"' } → READ.
function label(kind: FindKind, text: string): string {
	return (kind === 'tool-call' && /^(?:\w+ \{ cmd: ['"`])?([A-Z][A-Z_]+)\b/.exec(text)?.[1]) || why[kind]
}

function hit(row: FindRow, c: Context): FindResult | undefined {
	let meta = findIndex.state.meta.get(row.sessionId)
	if (!meta || (c.ids && !c.ids.has(row.sessionId))) return
	let q = c.q,
		age = Math.max(0, c.now - row.ts)
	if (q.since !== undefined && age > q.since) return
	// A fork's history before its creation belongs to its origin.
	if (c.tabs && meta.forkedFrom && findIndex.state.meta.has(meta.forkedFrom) && row.ts < Date.parse(meta.createdAt))
		return
	if (q.exclude.length) {
		let haystack = `${row.sessionId} ${meta.name ?? ''} ${row.text}`.toLocaleLowerCase()
		if (q.exclude.some((w) => haystack.includes(w))) return
	}
	let match = findQuery.match(row.text, q.words, q.phrases)
	if (!match) return
	// A slash command, such as /rename, is the action itself (task yhm).
	let label =
		row.blockId === 'cwd' ? 'cwd' : row.kind === 'other' && row.text.startsWith('/') ? 'command' : why[row.kind]
	// A commit shows its title line, which names the hash and subject.
	if (row.kind === 'commit') match.snippet = row.text.split('\n')[0]!
	// A title or cwd match links to the tab itself.
	let block = row.kind === 'metadata' ? '' : row.blockId
	return {
		sessionId: row.sessionId,
		name: meta.name ?? '',
		cwd: findWorker.home(meta.cwd),
		blockId: block,
		card: row.card + block,
		kind: row.kind,
		why: label === why[row.kind] ? findWorker.label(row.kind, row.text) : label,
		count: 0,
		age,
		snippet: match.snippet,
		score: findQuery.weights[label]! * match.quality * findQuery.recency(age),
		href: `/${row.sessionId}${block ? '#' + block : ''}`,
	}
}

function home(dir: string): string {
	let h = homedir()
	return dir === h || dir.startsWith(h + '/') ? '~' + dir.slice(h.length) : dir
}

// The sessions an in: scope names, or undefined for every session.
function scope(q: FindQuery, here: string | undefined, tabs: string[]): Set<string> | undefined {
	if (!q.scope.length) return undefined
	let meta = findIndex.state.meta,
		ids = new Set<string>()
	let current = () => {
		if (!here || !meta.has(here)) throw new Error('in:here and in:. need the tab Find was opened from')
		return here
	}
	for (let v of q.scope) {
		let range = /^(\d+)(?:-(\d+))?$/.exec(v)
		if (v.toLowerCase() === 'here') ids.add(current())
		else if (/^\d+-[a-z]{3}$/i.test(v)) {
			if (!meta.has(v.toLowerCase())) throw new Error(`in: no session ${v}`)
			ids.add(v.toLowerCase())
		} else if (range) {
			let from = Number(range[1]),
				to = Number(range[2] ?? range[1])
			let found = tabs.slice(Math.min(from, to) - 1, Math.max(from, to))
			if (!found.length) throw new Error(`in: no tab ${v}`)
			for (let id of found) ids.add(id)
		} else {
			let dir = v === '.' ? meta.get(current())!.cwd : v.replace(/^~(?=\/|$)/, homedir())
			dir = dir.replace(/\/+$/, '') || '/'
			for (let m of meta.values()) if (m.cwd === dir || m.cwd.startsWith(dir === '/' ? '/' : dir + '/')) ids.add(m.id)
		}
	}
	return ids
}

// Score order: relevance boosted by recency; age breaks remaining ties.
function order(a: FindResult, b: FindResult): number {
	return Math.round(b.score) - Math.round(a.score) || a.age - b.age || a.href.localeCompare(b.href)
}

// One row per tab: its best evidence (the newest among equals) and the
// number of matching cards. Ranks and breaks ties by evidence age, then
// dates returned tab rows by tab activity when `ageOf` is supplied.
function group(ageOf?: (sessionId: string) => number) {
	let tabs = new Map<string, Tab>()
	return {
		size: () => tabs.size,
		add(h: FindResult) {
			let t = tabs.get(h.sessionId)
			if (!t) tabs.set(h.sessionId, (t = { best: h, count: 0 }))
			t.count++
			if (h.score > t.best.score || (h.score === t.best.score && h.age < t.best.age)) t.best = h
		},
		top(n: number) {
			return [...tabs.values()]
				.map((t) => ({ ...t.best, count: t.count }))
				.sort(findWorker.order)
				.slice(0, n)
				.map((r) => (ageOf ? { ...r, age: ageOf(r.sessionId) } : r))
		},
	}
}

function trigrams(q: FindQuery): string[] {
	return [...q.words, ...q.phrases.flatMap((p) => p.split(' '))].filter((w) => [...w].length >= 3)
}

// Each call prepares its own statement. db.query() caches one statement per
// SQL text, and search() pauses mid-iteration; a newer search reusing that
// statement then failed with SQLITE_MISUSE ("bad parameter or other API
// misuse") while the older cursor was still open.
function* candidates(db: Database, q: FindQuery, ids?: Set<string>): Generator<{ id: number; kind: FindKind }> {
	let terms = findWorker.trigrams(q)
	let args = [JSON.stringify(q.kinds)]
	let sql = `SELECT id,kind FROM docs ${ids ? '' : 'INDEXED BY doc_kind'} WHERE kind IN (SELECT value FROM json_each(?))`
	if (ids) {
		sql += ' AND sessionId IN (SELECT value FROM json_each(?))'
		args.push(JSON.stringify([...ids]))
	}
	if (terms.length) {
		sql += ' AND id IN (SELECT rowid FROM grams WHERE grams MATCH ?)'
		args.push(terms.map((w) => '"' + w.replaceAll('"', '""') + '"').join(' AND '))
	}
	let stmt = db.prepare(sql)
	try {
		yield* stmt.iterate(...args) as Iterable<{ id: number; kind: FindKind }>
	} finally {
		stmt.finalize()
	}
}

async function search(c: Search): Promise<void> {
	findWorker.state.active.set(c.channel, c.request)
	let current = () => findWorker.state.active.get(c.channel) === c.request
	let tier: FindKind = 'metadata'
	let matches: number | undefined
	let send = (results: FindResult[], done = false, scanning = 0, error?: string, etaSeconds?: number) => {
		if (current())
			postMessage({
				channel: c.channel,
				batch: {
					type: 'find-results',
					request: c.request,
					tier,
					results,
					done,
					scanning,
					matches,
					etaSeconds,
					...(error ? { error } : {}),
				},
			} satisfies Reply)
	}
	let limit = c.limit ?? 50
	let kept = findWorker.state.kept.get(c.channel)
	if (kept?.request === c.request) {
		matches = kept.size()
		send(kept.top(limit))
		send([], true)
		return
	}
	findWorker.state.kept.delete(c.channel)
	let db: Database | undefined
	try {
		await findWorker.state.ready
		if (!current()) return
		for (let m of c.meta ?? []) findIndex.state.meta.set(m.id, m)
		let q = findQuery.parse(c.query, c.kinds),
			now = Date.now()
		let ids = findWorker.scope(q, c.here, c.tabs ?? [])
		db = findIndex.reader()
		let activity = new Map<string, number>()
		let active = (m: SessionMeta) => {
			let at = activity.get(m.id)
			if (at === undefined) {
				at = findIndex.active(m, db)
				activity.set(m.id, at)
			}
			return at
		}
		let tabAge = (id: string) => {
			let m = findIndex.state.meta.get(id)
			return m ? Math.max(0, now - active(m)) : 0
		}
		// No query: the tabs active last (task 6m), without scripted runs
		// (hal -p): one batch job would push every real tab off the list.
		if (!c.query.trim()) {
			let recent = [...findIndex.state.meta.values()]
				.filter((m) => !(m.interactive === false && m.autoclose))
				.map((m) => ({ m, at: active(m) }))
			recent.sort((a, b) => b.at - a.at)
			send(
				recent.slice(0, limit).map(({ m, at }) => ({
					sessionId: m.id,
					name: m.name ?? '',
					cwd: findWorker.home(m.cwd),
					blockId: '',
					card: '',
					kind: 'metadata',
					why: '',
					count: 0,
					age: Math.max(0, now - at),
					snippet: '',
					score: at,
					href: `/${m.id}`,
				})),
			)
			send([], true)
			return
		}
		// One scoped tab lists its cards; otherwise one row per tab.
		let ctx: Context = { q, now, ids, tabs: ids?.size !== 1 }
		let tabs = findWorker.group(tabAge),
			cards = new Map<string, FindResult>()
		let take = (row: FindRow) => {
			let h = findWorker.hit(row, ctx)
			if (!h) return
			if (ctx.tabs) {
				tabAge(h.sessionId)
				return tabs.add(h)
			}
			let key = `${h.sessionId}#${h.blockId}#${h.kind}`
			if (!cards.has(key) || h.score > cards.get(key)!.score) cards.set(key, h)
		}
		let ranked = (n: number) => (ctx.tabs ? tabs.top(n) : [...cards.values()].sort(findWorker.order).slice(0, n))
		let top = () => ranked(limit)
		let size = () => (ctx.tabs ? tabs.size() : cards.size)
		let started = performance.now()
		let pause = async () => {
			await Bun.sleep(0)
			started = performance.now()
			return current()
		}
		if (q.kinds.includes('metadata')) {
			for (let m of findIndex.state.meta.values()) {
				if (ids && !ids.has(m.id)) continue
				let row = { sessionId: m.id, card: '', kind: tier, ts: active(m), at: 0 }
				take({ ...row, blockId: '', text: `${m.id} ${m.name ?? ''}` })
				take({ ...row, blockId: 'cwd', text: m.cwd })
				if (performance.now() - started > 4 && !(await pause())) return
			}
			send(top())
			if (!(await pause())) return
		}
		let pending: { meta: SessionMeta; offset: number; bytes: number }[] = []
		let rebuilding = new Set<string>()
		for (let m of findIndex.state.meta.values()) {
			if (ids && !ids.has(m.id)) continue
			let stat = statSync(generations.file(m.id, m.generations ?? []), { throwIfNoEntry: false })
			let mark = db && findIndex.mark(m.id, db)
			let offset = findIndex.start(mark, stat)
			if (!offset && mark) rebuilding.add(m.id)
			if (stat && stat.size > offset) pending.push({ meta: m, offset, bytes: stat.size - offset })
			if (performance.now() - started > 4 && !(await pause())) return
		}
		pending.sort((a, b) => Date.parse(b.meta.createdAt) - Date.parse(a.meta.createdAt))
		let last = performance.now()
		let progress = (start: number, done: number, total: number, scanning = 0) => {
			let time = performance.now()
			if (time - last < 200) return
			last = time
			let eta = done && time - start >= 200 ? Math.ceil(((time - start) * (total - done)) / done / 1000) : 0
			send(top(), false, scanning, undefined, eta || undefined)
		}
		if (pending.length) {
			send(top(), false, pending.length)
			let bytes = pending.reduce((n, p) => n + p.bytes, 0),
				read = 0,
				start = performance.now()
			for (let [i, p] of pending.entries()) {
				let update = await findIndex.updates(p.meta.id, p.offset, current)
				if (!update || !current()) return
				if (!update.offset) rebuilding.add(p.meta.id)
				let calls = new Map<string, string>()
				for (let item of update.items) {
					for (let row of await findIndex.rows(p.meta.id, item.record, item.start, calls))
						if (q.kinds.includes(row.kind)) take(row)
					if (performance.now() - started > 4 && !(await pause())) return
				}
				read += p.bytes
				progress(start, read, bytes, pending.length - i - 1)
			}
			send(top())
		}
		if (db && q.kinds.length) {
			let byKind = new Map(q.kinds.map((kind) => [kind, [] as number[]]))
			let short = !ids && !findWorker.trigrams(q).length
			let total = 0
			if (short) {
				let count = db.query('SELECT COUNT(*) AS n FROM docs WHERE kind IN (SELECT value FROM json_each(?))')
				total = (count.get(JSON.stringify(q.kinds)) as { n: number }).n
			} else {
				for (let row of findWorker.candidates(db, q, ids)) {
					byKind.get(row.kind)!.push(row.id)
					total++
					if (performance.now() - started > 4 && !(await pause())) return
				}
			}
			let lookup = db.query('SELECT * FROM docs WHERE id=?'),
				scan = db.query('SELECT * FROM docs WHERE kind=? ORDER BY id DESC'),
				done = 0,
				start = performance.now()
			for (tier of q.kinds) {
				if (tier === 'metadata') continue
				let rows = short ? (scan.iterate(tier) as Iterable<FindRow>) : byKind.get(tier)!.reverse()
				for (let value of rows) {
					let row = typeof value === 'number' ? (lookup.get(value) as FindRow) : value
					if (!rebuilding.has(row.sessionId)) take(row)
					done++
					if (performance.now() - started > 4) {
						progress(start, done, total)
						if (!(await pause())) return
					}
				}
				send(top())
			}
		}
		matches = size()
		if (current()) findWorker.state.kept.set(c.channel, { request: c.request, top: ranked, size })
		send([], true)
	} catch (e: any) {
		send([], true, 0, String(e?.message ?? e))
	} finally {
		db?.close()
	}
}

// The records of the card `c` names and its neighbors, or of the tab's
// last cards when it names none, for clients to draw as their
// transcripts do (task w17). Each is read at its offset: a preview costs
// its records, not the history.
async function preview(c: Omit<FindPreview, 'type' | 'records' | 'error'> & { channel: string }): Promise<void> {
	let reply: FindPreview = {
		type: 'find-preview',
		sessionId: c.sessionId,
		blockId: c.blockId,
		kind: c.kind,
		query: c.query,
		records: [],
	}
	let reader: Database | undefined
	try {
		await findWorker.state.ready
		reader = findIndex.reader()
		let db = reader
		let hit =
			db && c.blockId
				? (db
						.query('SELECT id FROM docs WHERE sessionId=? AND blockId=? AND kind=?')
						.get(c.sessionId, c.blockId, c.kind) as { id: number } | null)
				: null
		if (!db || (c.blockId && !hit)) {
			let update = await findIndex.updates(c.sessionId, 0, () => findWorker.state.active.has(c.channel))
			if (!update) return
			let i = update.items.findIndex((item) => item.record.n === Number(c.blockId.split('.')[0]))
			let items = i < 0 ? update.items.slice(-6) : update.items.slice(Math.max(0, i - 3), i + 4)
			reply.records = items.map((item) => item.record)
		} else {
			let near = (op: string, order: string, n: number) =>
				db
					.query(`SELECT at FROM docs WHERE sessionId=? AND id${op}? ORDER BY id ${order} LIMIT ${n}`)
					.all(c.sessionId, hit?.id ?? Number.MAX_SAFE_INTEGER) as { at: number }[]
			let rows = hit ? [...near('<', 'DESC', 3), ...near('>=', '', 4)] : near('<', 'DESC', 6)
			let path = history.file(c.sessionId)
			reply.records = [...new Set(rows.map((r) => r.at))]
				.sort((a, b) => a - b)
				.map((at) => pages.lineAt(path, at).record)
		}
	} catch (e: any) {
		reply.error = String(e?.message ?? e)
	} finally {
		reader?.close()
	}
	postMessage({ channel: c.channel, preview: reply })
}

async function drain(): Promise<void> {
	if (findWorker.state.indexing) return
	findWorker.state.indexing = true
	try {
		while (!findIndex.state.db) {
			try {
				findIndex.init()
			} catch (e) {
				findIndex.close()
				if (!findIndex.locked(e)) throw e
				await Bun.sleep(250)
			}
		}
		for (let id of findWorker.state.dirty) {
			findWorker.state.dirty.delete(id)
			try {
				await findIndex.catchup(id)
				findIndex.load(id)
			} catch (e: any) {
				if (!findIndex.locked(e)) {
					postMessage({ indexError: `${id}: ${e?.message ?? e}` })
					continue
				}
				findWorker.state.dirty.add(id)
				await Bun.sleep(250)
			}
			await Bun.sleep(0)
		}
		postMessage({ indexed: true })
	} catch (e: any) {
		postMessage({ indexError: String(e?.message ?? e) })
	} finally {
		findWorker.state.indexing = false
	}
}

async function init(home: string): Promise<void> {
	paths.home = () => home
	await findIndex.catalog()
	for (let id of findIndex.state.meta.keys()) findWorker.state.dirty.add(id)
	postMessage({ catalog: findIndex.state.meta.size })
	void findWorker.drain()
}

export const findWorker = {
	home,
	label,
	state: {
		ready: Promise.resolve(),
		active: new Map<string, string>(),
		// Each channel's last ranking, for load more.
		kept: new Map<string, { request: string; top(n: number): FindResult[]; size(): number }>(),
		dirty: new Set<string>(),
		indexing: false,
	},
	hit,
	scope,
	order,
	group,
	trigrams,
	candidates,
	search,
	preview,
	drain,
	init,
}

if (!isMainThread) {
	globalThis.onmessage = (event: MessageEvent) => {
		let c = event.data
		if (c.type === 'init') {
			findWorker.state.ready = findWorker.init(c.home)
			void findWorker.state.ready.catch((e) => postMessage({ error: String(e?.message ?? e) }))
		} else if (c.type === 'search') void findWorker.search(c)
		else if (c.type === 'preview') void findWorker.preview(c)
		else if (c.type === 'cancel') {
			findWorker.state.active.delete(c.channel)
			findWorker.state.kept.delete(c.channel)
		} else if (c.type === 'dirty') {
			if (c.meta) findIndex.state.meta.set(c.meta.id, c.meta)
			findWorker.state.dirty.add(c.sessionId)
			void findWorker.state.ready.then(() => findWorker.drain())
		}
	}
}
