// The /find search index: a SQLite copy of session histories that can
// always be rebuilt. Used only in the find worker, because parsing a
// giant ASON line or a SQLite call must never hold up the host's event
// loop.
import { Database } from 'bun:sqlite'
import { createReadStream, existsSync, statSync } from 'fs'
import { ason } from '../common/ason.ts'
import { attachments } from '../common/attachments.ts'
import type { FindKind } from '../common/find.ts'
import { replay, type HistoryRecord } from '../common/replay.ts'
import { blobs } from './blobs.ts'
import { history } from './history.ts'
import { historyLines } from './history-lines.ts'
import { liveFiles } from './live-file.ts'
import { paths } from './paths.ts'
import { sessions, type SessionMeta } from './sessions.ts'

// `at`: the byte offset of the history line holding the row's record.
export type FindRow = {
	sessionId: string
	blockId: string
	card: string
	kind: FindKind
	ts: number
	text: string
	at: number
}
type Mark = { offset: number; size: number; mtime: number }
const version = 7

function locked(e: unknown): boolean {
	return e instanceof Error && 'code' in e && /^SQLITE_(BUSY|LOCKED)/.test(String(e.code))
}

function reader(): Database | undefined {
	let db: Database | undefined
	try {
		let path = `${paths.stateDir()}/find.sqlite`
		if (!existsSync(path)) return
		db = new Database(path, { readonly: true })
		db.exec('BEGIN')
		if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version === version) return db
	} catch (e) {
		db?.close()
		if (!findIndex.locked(e)) throw e
		return
	}
	db.close()
}

function close(): void {
	findIndex.state.db?.close()
	findIndex.state.db = undefined
}

function init(): void {
	paths.init()
	let db = new Database(`${paths.stateDir()}/find.sqlite`, { create: true })
	findIndex.state.db = db
	// The projection is disposable; version changes reindex immutable history.
	db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL')
	let rebuild = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== version
	if (rebuild)
		db.exec(
			'DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS words; DROP TABLE IF EXISTS grams; DROP TABLE IF EXISTS marks;',
		)
	db.exec(`
		CREATE TABLE IF NOT EXISTS marks (sessionId TEXT PRIMARY KEY, offset INTEGER, size INTEGER, mtime REAL);
		CREATE TABLE IF NOT EXISTS docs (id INTEGER PRIMARY KEY, sessionId TEXT, blockId TEXT, card TEXT, kind TEXT, ts REAL, text TEXT, at INTEGER, UNIQUE(sessionId,blockId,kind));
		CREATE INDEX IF NOT EXISTS doc_kind ON docs(kind);
		CREATE INDEX IF NOT EXISTS doc_activity ON docs(sessionId, ts) WHERE kind != 'other';
		CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(text, content='docs', content_rowid='id', tokenize='unicode61');
		CREATE VIRTUAL TABLE IF NOT EXISTS grams USING fts5(text, content='docs', content_rowid='id', tokenize='trigram');
		CREATE TRIGGER IF NOT EXISTS doc_insert AFTER INSERT ON docs BEGIN
			INSERT INTO words(rowid,text) VALUES(new.id,new.text); INSERT INTO grams(rowid,text) VALUES(new.id,new.text); END;
		CREATE TRIGGER IF NOT EXISTS doc_delete AFTER DELETE ON docs BEGIN
			INSERT INTO words(words,rowid,text) VALUES('delete',old.id,old.text); INSERT INTO grams(grams,rowid,text) VALUES('delete',old.id,old.text); END;`)
	if (rebuild) db.exec(`PRAGMA user_version=${version}`)
}

// Session meta (cwd, name) changes with its history: reload it after each
// catch-up, so /cd shows in Find.
function load(id: string): void {
	let meta = sessions.load(id, false)
	findIndex.state.meta.set(id, { ...meta })
	liveFiles.close(meta)
}

async function catalog(): Promise<void> {
	let start = performance.now()
	for (let id of sessions.ids()) {
		findIndex.load(id)
		if (performance.now() - start > 4) {
			await Bun.sleep(0)
			start = performance.now()
		}
	}
}

// Only session-owned text blobs. Do not resolve staged markers (that may
// copy files); search is read-only with respect to conversation truth.
async function text(sessionId: string, value: string): Promise<string> {
	let parts = [value]
	let ids = new Set<string>()
	for (let m of attachments.markers(value)) {
		if (m.kind === 'image') continue
		let path = m.file ? `${blobs.dir(sessionId)}/${m.file}` : blobs.find(sessionId, m.blob)?.path
		if (path && existsSync(path)) parts.push(await Bun.file(path).slice(0, 65536).text())
		ids.add(m.blob)
	}
	for (let m of value.matchAll(/whole output in blob ([a-f0-9]{12})/g)) {
		if (ids.has(m[1]!)) continue
		let found = blobs.find(sessionId, m[1]!)
		if (found) parts.push(await Bun.file(found.path).slice(0, 65536).text())
	}
	return Buffer.from(parts.join('\n')).subarray(0, 65536).toString('utf8')
}

async function rows(sessionId: string, r: HistoryRecord, at = 0, calls = findIndex.state.calls): Promise<FindRow[]> {
	let out: FindRow[] = [],
		ts = Date.parse(r.ts)
	// The card id's letter, as titles.letter gives it in the transcript.
	let letters: Partial<Record<FindKind, string>> = {
		user: 'u',
		assistant: 'a',
		thinking: 'r',
		'tool-call': 't',
		'tool-output': 't',
	}
	let letter = (kind: FindKind) =>
		r.type === 'command' || r.type === 'inbox'
			? r.from !== undefined
				? r.type === 'inbox' && r.label?.startsWith('bash ')
					? 's'
					: 'm'
				: r.origin === 'model'
					? 's'
					: 'u'
			: r.type === 'question' || r.type === 'answer'
				? 'q'
				: (letters[kind] ?? 's')
	let add = async (kind: FindKind, value: string, i = 0, card?: string) => {
		out.push({
			sessionId,
			blockId: card ?? (i ? `${r.n}.${i}` : `${r.n}`),
			card: letter(kind),
			kind,
			ts,
			text: await findIndex.text(sessionId, value),
			at,
		})
	}
	if (r.type === 'user' || r.type === 'assistant') {
		let blocks = r.type === 'user' ? r.blocks : [r.block]
		for (let [i, b] of blocks.entries()) {
			if (b.type === 'text') await add(r.type, b.text, i)
			else if (b.type === 'thinking') await add('thinking', b.text, i)
			else if (b.type === 'tool_call') {
				calls.set(b.id, `${r.n}`)
				await add('tool-call', `${b.name} ${ason.stringify(b.input, 'short')}`, i)
			} else if (b.type === 'tool_result') {
				await add('tool-output', b.output, i, calls.get(b.id))
				calls.delete(b.id)
			}
		}
	} else if (r.type === 'output' && r.commit) {
		// "Commit <hash> (<subject>): <tags>", then the file lines.
		let c = r.commit
		let tags = c.tags?.length ? `: ${c.tags.join(', ')}` : ''
		let rest = r.text.slice(r.text.indexOf('\n') + 1 || r.text.length)
		await add('commit', `${c.amend ? 'Amended commit' : 'Commit'} ${c.short} (${c.subject})${tags}\n${rest}`)
	} else if (r.type === 'command' || r.type === 'output') {
		// Older successful rename replies lack the command name. Keep them
		// discoverable without changing history or maintaining a title store.
		let legacyRename = r.type === 'output' && !r.error && r.text.startsWith('Session renamed: ')
		await add('other', legacyRename ? `/rename ${r.text}` : r.text)
	} else if (r.type === 'notice' || r.type === 'inbox' || r.type === 'rate_limit') await add('other', r.text)
	else if (r.type === 'question') await add('other', [r.form.text, r.form.quote?.text].filter(Boolean).join('\n'))
	else if (r.type === 'answer' && !r.canceled)
		await add(
			'other',
			Object.values(r.answers)
				.map((v) => (typeof v === 'string' ? v : ason.stringify(v, 'short')))
				.join('\n'),
		)
	else if (r.type === 'compact') await add('other', r.summary)
	// Plumbing (rounds, turn ends, file changes, resets, rebases, cwd or
	// model changes) has no text a person searches for.
	return out
}

async function* records(
	sessionId: string,
	offset: number,
): AsyncGenerator<{ record: HistoryRecord; start: number; end: number }> {
	let path = history.file(sessionId)
	if (!existsSync(path)) return
	let pending = Buffer.alloc(0),
		at = offset,
		started = performance.now()
	for await (let chunk of createReadStream(path, { start: offset, highWaterMark: 16384 })) {
		pending = Buffer.concat([pending, chunk as Buffer])
		let from = 0,
			end: number
		while ((end = pending.indexOf(10, from)) >= 0) {
			let line = pending.subarray(from, end).toString('utf8')
			if (line.trim()) {
				try {
					let record = historyLines.decode(path, ason.parse(line))
					record.n ??= at + from + 1
					yield { record, start: at + from, end: at + end + 1 }
				} catch (e: any) {
					throw new Error(`${path}:${at + from}: ${e?.message ?? e}`)
				}
			}
			from = end + 1
			if (performance.now() - started > 4) {
				await Bun.sleep(0)
				started = performance.now()
			}
		}
		at += from
		pending = pending.subarray(from)
	}
	// A torn final line stays untouched and is not projected.
}

function mark(sessionId: string, db = findIndex.state.db!): Mark | undefined {
	return db.query('SELECT offset,size,mtime FROM marks WHERE sessionId=?').get(sessionId) as Mark | undefined
}

// When the tab last did something: its newest prompt, reply, tool or
// commit. Hal's own records (prompt file changes, restart notices) land
// in hundreds of tabs at once, so they do not count; a tab without
// activity dates from its creation.
function active(meta: SessionMeta, db: Database | undefined): number {
	let latest = "SELECT MAX(ts) ts FROM docs WHERE sessionId=? AND kind != 'other'"
	let row = db?.query(latest).get(meta.id) as { ts: number | null } | undefined
	return row?.ts ?? Date.parse(meta.createdAt)
}

function start(m: Mark | undefined, stat: { size: number; mtimeMs: number } | undefined): number {
	if (!m || !stat) return 0
	return stat.size < m.offset || (stat.size === m.size && stat.mtimeMs !== m.mtime) ? 0 : m.offset
}

type Update = { items: { record: HistoryRecord; start: number; end: number }[]; offset: number; end: number }
async function updates(sessionId: string, offset: number, current = () => true): Promise<Update | undefined> {
	let items = [],
		stale = false
	try {
		for await (let item of findIndex.records(sessionId, offset)) {
			if (!current()) return
			items.push(item)
		}
	} catch (e) {
		if (!offset) throw e
		stale = true
	}
	if (stale || items.some((i) => i.record.type === 'rebase' || (i.record.type === 'user' && i.record.replaces))) {
		if (offset) return findIndex.updates(sessionId, 0, current)
		let end = items.at(-1)?.end ?? 0
		let starts = new Map(items.map((i) => [i.record.n, i.start]))
		items = replay
			.current(items.map((i) => i.record))
			.map((record) => ({ record, start: starts.get(record.n) ?? 0, end: 0 }))
		return { items, offset, end }
	}
	return { items, offset, end: items.at(-1)?.end ?? offset }
}

async function catchup(sessionId: string): Promise<void> {
	let db = findIndex.state.db!,
		mark = findIndex.mark(sessionId),
		stat = statSync(history.file(sessionId), { throwIfNoEntry: false }),
		offset = findIndex.start(mark, stat)
	if (mark && mark.offset === (stat?.size ?? 0) && mark.mtime === (stat?.mtimeMs ?? 0)) return
	let update = (await findIndex.updates(sessionId, offset))!
	let replace = !update.offset
	let batch: FindRow[] = [],
		end = update.offset
	let flush = () =>
		db.transaction(() => {
			if (replace) db.query('DELETE FROM docs WHERE sessionId=?').run(sessionId)
			replace = false
			for (let row of batch)
				db.query('INSERT OR IGNORE INTO docs(sessionId,blockId,card,kind,ts,text,at) VALUES(?,?,?,?,?,?,?)').run(
					row.sessionId,
					row.blockId,
					row.card,
					row.kind,
					row.ts,
					row.text,
					row.at,
				)
			let stat = statSync(history.file(sessionId), { throwIfNoEntry: false })
			db.query('INSERT OR REPLACE INTO marks VALUES(?,?,?,?)').run(sessionId, end, stat?.size ?? 0, stat?.mtimeMs ?? 0)
			batch = []
		})()
	for (let item of update.items) {
		batch.push(...(await findIndex.rows(sessionId, item.record, item.start)))
		end = item.end
		if (batch.length >= 16) {
			flush()
			await Bun.sleep(0)
		}
	}
	end = update.end
	flush()
}

export const findIndex = {
	state: {
		db: undefined as Database | undefined,
		meta: new Map<string, SessionMeta>(),
		calls: new Map<string, string>(),
	},
	init,
	close,
	locked,
	reader,
	load,
	catalog,
	text,
	rows,
	records,
	mark,
	active,
	start,
	updates,
	catchup,
}
