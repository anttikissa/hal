// Durable conversation history: sessions/<id>/history.asonl, one record
// per line (src/common/replay.ts), appended as the conversation happens.
// Provider input for every turn is rebuilt from this file alone.
//
// Opening a session repairs its history: a partially written last record
// (the host died mid-write) is cut off. Any other malformed record is
// reported and the file is left untouched. A turn with no end record is
// unfinished, not broken: the host continues it (turns.recover).
import { appendFileSync, existsSync, statSync, truncateSync } from 'fs'
import { historyCheck } from './history-check.ts'
import { historyLines } from './history-lines.ts'
import { toolPresentation } from '../common/tool-presentation.ts'
import {
	blocks,
	type DoneEvent,
	type ErrorEvent,
	type StreamEvent,
	type ToolResultBlock,
	type Turn,
	type Usage,
	type UserBlock,
} from '../common/blocks.ts'
import { replay, type HistoryRecord } from '../common/replay.ts'
import { blobs } from './blobs.ts'
import { busy } from './busy.ts'
import { clients } from './clients.ts'
import { diag } from './diag.ts'
import { generations } from './generations.ts'
import { pages } from './pages.ts'
import { pruning } from './pruning.ts'
import { sessions, type SessionMeta } from './sessions.ts'
import { naming } from './naming.ts'

type NewRecord = HistoryRecord extends infer R ? (R extends HistoryRecord ? Omit<R, 'ts'> : never) : never

// One running turn: its current provider round (`turn`), how many of
// that round's blocks are on disk, and the usage of earlier rounds.
// `ended`: stop() has written its last record; nothing more is written.
// `ns`: each block's record number, given when it started streaming.
// `context`: what the latest earlier round with usage took in.
// `by`: the model and effort writing the turn; `starts`: when each
// block (by `ns` index) started, its record's ts (task hp).
// `recording`: true only while history.record() is actively draining a round.
type Running = {
	turn: Turn
	written: number
	prior: Usage
	ended?: boolean
	recording?: boolean
	ns: number[]
	starts: string[]
	by: By
	context?: number
	interrupted?: true
}
export type By = { model?: string; effort?: string }

function taken(u: Usage): number {
	return (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0)
}

function contextNotice(id: string, records: HistoryRecord[], usage: Usage, liveContext?: number): void {
	let context = liveContext ?? taken(usage)
	if (context < 150_000) return
	let last = replay
		.current(records)
		.findLast(
			(r) =>
				r.type === 'compact' ||
				r.type === 'reset' ||
				(liveContext !== undefined ? r.type === 'turn_end' && !!r.context : r.type === 'round' && taken(r.usage) > 0),
		)
	let previous = last?.type === 'turn_end' ? (last.context ?? 0) : last?.type === 'round' ? taken(last.usage) : 0
	let crossed = [150_000, 200_000, 250_000].filter((threshold) => previous < threshold && context >= threshold)
	if (crossed.length)
		history.append(id, {
			type: 'notice',
			text: `Context usage crossed ${crossed.map((n) => `${n / 1000}k`).join(', ')} tokens. Last provider round used ${context} input tokens, including cached input. If you have not compacted since this measurement: ${context >= 200_000 ? 'Call COMPACT before further substantial work.' : 'Call COMPACT at the next sensible stopping point.'} These are absolute thresholds, independent of the model registry's context window.`,
		})
}

// What the running turn's latest round with usage took in, if any.
function contextOf(r: Running): { context?: number } {
	let c = r.turn.context ?? (taken(r.turn.usage) || r.context)
	return c ? { context: c } : {}
}

function addUsage(a: Usage, b: Usage): Usage {
	let sum = { ...a }
	for (let [k, v] of Object.entries(b)) if (v !== undefined) sum[k as keyof Usage] = (sum[k as keyof Usage] ?? 0) + v
	return sum
}
function file(id: string): string {
	return generations.file(id)
}

// The session's next record number (HistoryRecord `n`), taken: past
// every record in the file, every number given out meanwhile (a block
// still streaming holds one) and every earlier generation's.
function number(id: string): number {
	let path = history.file(id)
	let n = Math.max(history.state.next.get(path) ?? 1, pages.marks(id).next ?? 1, generations.next(id))
	history.state.next.set(path, n + 1)
	return n
}

// Appends the record, numbered (`n`: a number taken before, for a
// streamed block), and returns it as written. Keeps the busy list
// (busy.ts) in step: joined before the record that may leave work, left
// after a turn end with an empty inbox.
// `ts`: when it happened, if not now (a streamed block's start).
function append(id: string, record: NewRecord & { ts?: string }): HistoryRecord {
	let { n, ts, ...rest } = record
	let full = { ...rest, n: n ?? history.number(id), ts: ts ?? new Date().toISOString() } as HistoryRecord
	clients.stamp(id, full)
	if (full.type === 'user') {
		let slot = 0
		// A bare entry ID reads every part, so name the part when there are several.
		let many =
			full.blocks.length > 1 || full.blocks.some((b) => b.type === 'tool_result' && blocks.resultImages(b).length)
		for (let b of full.blocks) {
			if (b.type === 'tool_result') {
				if (b.outputBlob) {
					let ref = `${id}/${full.n}${many ? `.${slot}` : ''}`
					let { output, presentation } = toolPresentation.replace(
						b.output,
						b.presentation,
						`whole output in blob ${b.outputBlob}. Page it with READ_ENTRY "${b.outputBlob}"`,
						`whole output in entry ${ref}. Page it with READ_ENTRY "${ref}"`,
					)
					b.output = output
					if (presentation) b.presentation = presentation
				}
				slot += blocks.resultImages(b).length
			}
			slot++
		}
	}
	let line = historyLines.encode(history.file(id), full)
	if (busy.starts(full)) busy.add(id)
	history.write(history.file(id), line)
	pages.note(id, line, full)
	naming.committed(id, full)
	if (full.type === 'turn_end' && !Object.keys(pages.marks(id).inbox).length && !pages.marks(id).transitions?.length)
		busy.drop(id)
	for (let listener of history.state.listeners) listener(id, full)
	return full
}

// Appends one whole line or nothing: a failed write (ENOSPC) is cut
// back to the old size before it rethrows, so a later append never
// joins a torn record mid-file (task ncy). Shrinking needs no space.
function write(path: string, line: string): void {
	let size = existsSync(path) ? statSync(path).size : 0
	try {
		appendFileSync(path, line)
	} catch (e) {
		try {
			truncateSync(path, size)
		} catch {}
		throw e
	}
}

// Calls `listener` after every durable append (find.ts indexes them);
// returns the unsubscribe. Listeners must stay cheap: appends are sync.
function onAppend(listener: (id: string, record: HistoryRecord) => void): () => void {
	history.state.listeners.add(listener)
	return () => history.state.listeners.delete(listener)
}

// `command`: the client's id for the submit, so a resend is recognized.
function submit(id: string, prompt: string | UserBlock[], command?: string): HistoryRecord {
	let content = typeof prompt === 'string' ? [{ type: 'text' as const, text: prompt }] : prompt
	let record = { type: 'user' as const, blocks: content, ...(command !== undefined && { command }) }
	naming.prepare(id, record as Extract<HistoryRecord, { type: 'user' }>)
	return history.append(id, record)
}

// Every record, for callers that must not yield, such as a snapshot taken
// in the same step as its live events. Appends are synchronous, so within
// this process only a crash leaves a partial line; it is skipped. An
// open session's records stay in memory (provider input is rebuilt from
// them every round): only what was appended since is read.
function readSync(id: string): HistoryRecord[] {
	return generations.list(id).at(-1)?.continues ? generations.read(id) : history.local(id)
}

// The active file alone once a compaction or clear carries all current
// context here; a compaction that keeps records of a parent file needs them.
function context(id: string): HistoryRecord[] {
	let local = history.local(id)
	let last = local.findLast((r) => r.inactive === undefined && (r.type === 'compact' || r.type === 'reset'))
	let first = local[0]?.n ?? 0
	return last && !(last.type === 'compact' && last.keep?.some((n) => n < first)) ? local : history.readSync(id)
}

function local(id: string): HistoryRecord[] {
	let path = history.file(id)
	for (let key of history.state.cache.keys()) if (!sessions.state.open.has(key)) history.state.cache.delete(key)
	if (!existsSync(path)) return []
	let size = statSync(path).size
	let cached = history.state.cache.get(id)
	if (!cached || cached.size > size) cached = { size: 0, records: [] }
	let buf = pages.readBytes(path, cached.size, size)
	let end = buf.lastIndexOf(10) + 1
	let records = [...cached.records, ...pages.lines(path, buf.subarray(0, end), cached.size).map((l) => l.record)]
	if (sessions.state.open.has(id)) history.state.cache.set(id, { size: cached.size + end, records })
	let last = buf.toString('utf8', end)
	let tail = last.trim() && historyLines.tail(path, last, cached.size + end)
	return tail ? [...records, tail] : records.slice()
}

// The record number of the session's tool call `callId`, shown as t<n>.
function callNumber(id: string, callId: string): number | undefined {
	return history
		.readSync(id)
		.findLast(
			(r) =>
				r.type === 'assistant' &&
				(r.block.type === 'tool_call' || r.block.type === 'hosted_tool') &&
				r.block.id === callId,
		)?.n
}

// True if the last turn has no end record. Reads the marks (pages.ts),
// not the history, so it costs the same however long the session is.
function unfinished(id: string): boolean {
	let at = pages.marks(id).turn
	return at !== undefined && pages.lineAt(history.file(id), at).record.type !== 'turn_end'
}

// Opens the session and repairs its history so appends land cleanly:
// only its end is read. A malformed record further back is reported
// when it is read, and the file left untouched.
async function open(id: string): Promise<SessionMeta> {
	let meta = sessions.open(id)
	let path = history.file(id)
	let size = existsSync(path) ? statSync(path).size : 0
	if (!size || pages.readBytes(path, size - 1, size)[0] === 10) return meta
	let from = size
	let buf = Buffer.alloc(0)
	while (from > 0 && buf.indexOf(10) < 0) {
		let n = Math.min(from, Math.max(65536, buf.length))
		buf = Buffer.concat([pages.readBytes(path, from - n, from), buf])
		from -= n
	}
	let nl = buf.lastIndexOf(10)
	let last = buf.toString('utf8', nl + 1)
	if (!historyLines.tail(path, last, from + nl + 1)) {
		truncateSync(path, from + nl + 1)
		history.state.cache.delete(id)
		diag.log(`history ${id}: dropped partial last record (~${Buffer.byteLength(last)} bytes)`)
		return meta
	}
	appendFileSync(path, '\n')
	return meta
}

// One provider round of a turn. Passes stream events through,
// appending each assistant block as soon as it is complete (and the
// rest when the consumer stops early). A stream that throws ends as an
// error, yielded like any other error event. The turn stays running,
// through tool calls and later rounds, until end().
async function* record(
	id: string,
	providerName: string,
	events: AsyncIterable<StreamEvent>,
	by: By = {},
	signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
	let before = history.state.running.get(id)
	let inputRecords = history.readSync(id)
	let prior = before ? addUsage(before.prior, before.turn.usage) : {}
	let running: Running = {
		turn: blocks.newTurn(providerName),
		written: 0,
		prior,
		recording: true,
		ns: [],
		starts: [],
		by,
		...(before && contextOf(before)),
	}
	let { turn } = running
	let flush = (upTo: number) => {
		if (running.ended) return
		for (; running.written < upTo; running.written++)
			history.append(id, history.blockRecord(id, running, running.written))
	}
	history.state.running.set(id, running)
	try {
		for await (let event of events) {
			if (signal?.aborted) break
			blocks.apply(turn, event)
			let added: [string, number][] = []
			while (running.ns.length < turn.blocks.length) {
				let i = running.ns.length
				let n = history.number(id)
				running.ns.push(n)
				running.starts.push(event.type === 'hosted_tool' && event.ts ? event.ts : new Date().toISOString())
				let b = turn.blocks[i]
				if (b && (b.type === 'tool_call' || b.type === 'hosted_tool')) added.push([b.id, n])
			}
			// hosted_tool arrives complete; flush it before notifying listeners so
			// follow-up records (file_changes, commit cards) stay after it in history.
			flush(turn.blocks.at(-1)?.type === 'hosted_tool' ? turn.blocks.length : turn.blocks.length - 1)
			for (let [callId, n] of added) for (let fn of history.state.blockListeners) fn(id, callId, n)
			if (turn.end) break
			yield event.type === 'hosted_tool' && event.ts ? turn.blocks.at(-1)! : event
		}
	} catch (e: any) {
		turn.end = { type: 'error', message: String(e?.message ?? e) }
	} finally {
		running.recording = false
		for (let fn of history.state.blockListeners) fn(id, '', undefined)
		if (signal?.aborted && turn.end?.type !== 'done' && turn.blocks.at(-1)?.type === 'text') running.interrupted = true
		flush(turn.blocks.length)
		if (!running.ended && Object.keys(turn.usage).length) {
			history.append(id, {
				type: 'round',
				usage: { ...turn.usage },
				...(by.model !== undefined && { model: by.model }),
				...(turn.account && { account: turn.account }),
				...(running.ns[0] !== undefined && { block: running.ns[0] }),
			})
			contextNotice(id, inputRecords, turn.usage, turn.context)
		}
		if (turn.end?.type === 'done') pruning.consumed(id, inputRecords)
	}
	if (turn.end && !running.ended) yield turn.end
}

// The record of the running turn's block `i`: started when it did, by
// the turn's model and effort. A thinking signature goes to a blob.
function blockRecord(id: string, running: Running, i: number): NewRecord & { ts?: string } {
	let block = running.turn.blocks[i]!
	if ((block.type === 'thinking' || block.type === 'hosted_tool') && block.signature) {
		let { signature, ...rest } = block
		block = { ...rest, signatureBlob: blobs.storeOutput(id, signature).blob }
	}
	let r: NewRecord & { type: 'assistant'; ts?: string } = { type: 'assistant', block, n: running.ns[i]! }
	if (running.interrupted && i === running.turn.blocks.length - 1) r.interrupted = true
	if (running.by.model !== undefined) r.model = running.by.model
	if (running.by.effort !== undefined) r.effort = running.by.effort
	if (running.starts[i] !== undefined) r.ts = running.starts[i]
	return r
}

// Only the current round can report interruption (task 6eq). The full
// record also reconciles a final delta the host did not broadcast.
function interrupted(id: string): Extract<HistoryRecord, { type: 'assistant' }> | undefined {
	let r = history.state.running.get(id)
	if (!r?.interrupted) return
	return history.blockRecord(id, r, r.turn.blocks.length - 1) as Extract<HistoryRecord, { type: 'assistant' }>
}

// Records the results of a round's tool calls, unless the turn has
// already ended (stop()).
function results(id: string, list: ToolResultBlock[]): HistoryRecord | undefined {
	if (history.state.running.has(id)) return history.append(id, { type: 'user', blocks: list })
}

// A failed turn's error as stored and shown: the message, then the provider's
// body (malformed input, HTTP reply) unless the message holds it. Never truncated.
const errorText = (e: ErrorEvent): string =>
	e.body?.trim() && !e.message.includes(e.body.trim()) ? `${e.message}\n${e.body.trim()}` : e.message

// Ends the running turn, with the usage of all its rounds: `last` is
// how its last round ended (none, or canceled: the user paused it).
// Does nothing for a turn not running here, or already ended.
// `pauseReason`: why Hal, not the user, paused a turn that ended paused.
function end(id: string, last: DoneEvent | ErrorEvent | undefined, pauseReason?: string): void {
	let running = history.state.running.get(id)
	if (!running) return
	history.state.running.delete(id)
	let usage = addUsage(running.prior, running.turn.usage)
	let context = contextOf(running)
	if (last?.type === 'done')
		history.append(id, { type: 'turn_end', status: 'completed', reason: last.reason, usage, ...context })
	else if (last?.type === 'error' && !last.canceled)
		history.append(id, { type: 'turn_end', status: 'error', error: errorText(last), usage, ...context })
	else
		history.append(id, {
			type: 'turn_end',
			status: 'paused',
			usage,
			...context,
			...(pauseReason !== undefined && { pauseReason }),
		})
}

// Stops recording the running turn without ending it: it asked a
// question and waits, unfinished, with nothing in memory. The answer
// runs it again. Returns the usage of its rounds so far, which the
// caller keeps in history for the turn to go on from (carry).
function park(id: string): Usage {
	let running = history.state.running.get(id)
	history.state.running.delete(id)
	return running ? addUsage(running.prior, running.turn.usage) : {}
}

// Starts recording a turn that already used `usage` (the rounds before
// it was parked), so its end counts them. A turn carried but ended
// before any round (held tool calls, then a pause) still gets its end.
function carry(id: string, providerName: string, usage: Usage): void {
	history.state.running.set(id, {
		turn: blocks.newTurn(providerName),
		written: 0,
		prior: { ...usage },
		ns: [],
		starts: [],
		by: {},
	})
}

// For a host about to exit: writes every running turn's output so far
// and stops recording it. With `pause` (Ctrl-C of the last Hal process)
// each turn is ended as paused; otherwise it is left unfinished, for the
// next host to continue. Synchronous, so it can run in a process 'exit'
// handler, before the host lock is released to a successor.
function stop(pause: boolean): void {
	for (let [id, running] of history.state.running) {
		try {
			for (; running.written < running.turn.blocks.length; running.written++)
				history.append(id, history.blockRecord(id, running, running.written))
			if (pause) history.end(id, undefined)
		} catch (e: any) {
			diag.log(`history ${id}: could not record the stopped turn: ${e?.message ?? e}`)
		}
		running.ended = true
		history.state.running.delete(id)
	}
}

// The running turn's output not yet in history: the current round's
// last, unfinished block (if any), its number and that round's usage
// so far.
function live(id: string): (Turn & { ns: number[]; ts: string[] }) | undefined {
	let running = history.state.running.get(id)
	if (!running) return undefined
	let { turn, written } = running
	return {
		provider: turn.provider,
		blocks: turn.blocks.slice(written),
		usage: { ...turn.usage },
		ns: running.ns.slice(written),
		ts: running.starts.slice(written),
	}
}

function streaming(id: string): number | undefined {
	return history.state.running.get(id)?.ns.at(-1)
}

// When the block streaming now started, as its record will say.
function started(id: string): string | undefined {
	return history.state.running.get(id)?.starts.at(-1)
}

export const history = {
	// Sessions with a turn running in this host, and its current round.
	// `cache`: each open session's complete records and the bytes they
	// fill, kept while it is open. `next`: by history file, the next
	// record number not given out yet. `listeners`: see onAppend.
	state: {
		running: new Map<string, Running>(),
		cache: new Map<string, { size: number; records: HistoryRecord[] }>(),
		next: new Map<string, number>(),
		listeners: new Set<(id: string, record: HistoryRecord) => void>(),
		blockListeners: new Set<(id: string, callId: string, n?: number) => void>(),
	},
	check: (value: unknown) => historyCheck.check(value),
	blockRecord,
	started,
	number,
	file,
	append,
	write,
	onAppend,
	submit,
	readSync,
	callNumber,
	local,
	context,
	unfinished,
	open,
	record,
	interrupted,
	results,
	end,
	errorText,
	park,
	carry,
	stop,
	live,
	streaming,
}
