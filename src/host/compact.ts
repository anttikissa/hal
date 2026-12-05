// Context boundaries (tasks bc, vh, fgr): a compact record, whose
// model-written summary stands in for everything before it except the
// records it keeps verbatim, or a reset with none. Written between
// provider rounds only, never between a tool call and its result, and
// shown to followers as a divider.

import type { ErrorEvent, Message } from '../common/blocks.ts'
import { modelNotices } from '../common/model-notices.ts'
import { replay, type HistoryRecord } from '../common/replay.ts'
import { transcript } from '../common/transcript.ts'
import { blobs } from './blobs.ts'
import { clients } from './clients.ts'
import { history } from './history.ts'
import { host } from './host.ts'
import { models } from './models.ts'
import { pruning } from './pruning.ts'
import { roundStream } from './round-stream.ts'
import { sessions } from './sessions.ts'
import { slash } from './slash.ts'
import { stats } from './stats.ts'

export type RetryState = {
	pruned?: true
	fitBytes?: number
	fitTries?: number
	compacted?: true
}

// About 20k tokens each: the latest requests, and the latest work.
const KEEP_CHARS = 80_000

const INSTRUCTION = `CONTEXT CHECKPOINT COMPACTION. Write a handoff summary for another model that will resume this work. Do not call tools. Use these sections:

## Goal
## Constraints & Preferences
## Progress
### Done
### In progress
### Blocked
## Key Decisions
## Next Steps
## Critical Context

Include exact file paths, commands, errors, values and entry references the next model needs. The latest user messages and the latest work stay verbatim after the summary; cover everything else. Reconcile any earlier summary with newer evidence.`

// Whether the context holds any conversation since the latest boundary.
function anything(records: HistoryRecord[]): boolean {
	records = replay.current(records)
	let at = records.findLastIndex((r) => r.type === 'compact' || r.type === 'reset')
	return records.slice(at + 1).some((r) => r.type === 'user' || r.type === 'assistant')
}

function boundary(
	id: string,
	record:
		| { type: 'compact'; summary: string; prompts: number; keep?: number[]; transition?: string }
		| { type: 'reset'; transition?: string },
): HistoryRecord {
	let r = history.append(id, record)
	host.broadcast(id, {
		type: 'divider',
		sessionId: id,
		text: transcript.boundary(record),
		ts: r.ts,
		...(record.type === 'reset' && { clear: true as const }),
		...(r.n !== undefined && { n: r.n }),
	})
	// The status row's context figure measured the dropped context.
	stats.state.context.delete(id)
	host.broadcast(id, { type: 'turn-stats', sessionId: id, stats: stats.of(id, [r]) })
	return r
}

// The summary request: the normal request without its `drop` oldest
// messages, then the instruction as the last user text. A dropped call
// leaves its result orphaned and a dropped prompt leaves a reply first;
// providers refuse both.
function request(messages: Message[], instruction: string, drop: number): Message[] {
	if (drop && drop >= messages.length) throw new Error('the summary request is too long even without older messages')
	let rest = messages.slice(drop)
	let first = rest[0]
	if (drop && first?.role === 'user') {
		let blocks = first.blocks.filter((b) => b.type !== 'tool_result')
		rest = blocks.length ? [{ ...first, blocks }, ...rest.slice(1)] : rest.slice(1)
	}
	if (drop && rest[0]?.role !== 'user')
		rest.unshift({ role: 'user', blocks: [{ type: 'text', text: '[Older messages omitted.]' }] })
	let text = { type: 'text' as const, text: instruction }
	let last = rest.at(-1)
	if (last?.role === 'user') return [...rest.slice(0, -1), { ...last, blocks: [...last.blocks, text] }]
	return [...rest, { role: 'user', blocks: [text] }]
}

// Asks the session's model for the summary; a too-long request drops
// older messages and tries again. Throws on any other failure, and when
// the model stops for any reason but a finished answer.
async function summarize(id: string, focus: string | undefined, signal: AbortSignal): Promise<string> {
	let { model, effort } = sessions.open(id)
	let running = { effort: models.effort(model, effort) }
	let instruction = focus ? `${INSTRUCTION}\n\nFocus: ${focus}` : INSTRUCTION
	for (let drop = 0; ; drop = drop * 2 || 1) {
		let text = ''
		let failed: ErrorEvent | undefined
		let stop: string | undefined
		for await (let e of roundStream.stream(id, model, running, signal, (m) => compact.request(m, instruction, drop))) {
			if (e.type === 'text' && !e.naming) text += e.text
			if (e.type === 'error') failed = e
			if (e.type === 'done') stop ??= e.reason
			if (e.type === 'tool_call') stop = 'tool_use'
		}
		if (signal.aborted) throw new Error('compaction stopped')
		if (failed && compact.tooLong(failed)) continue
		if (failed) throw new Error(history.errorText(failed))
		if (stop !== 'end') throw new Error(`the model stopped (${stop ?? 'no reason'}) instead of finishing a summary`)
		if (!text.trim()) throw new Error('the model wrote no summary')
		return text.trim()
	}
}

// Record numbers replayed verbatim after the summary: user requests
// since the latest reset, newest first, and the latest work, cut at a
// round or prompt so every tool call keeps its result. Records after
// `seen` arrived while the summary was written and stay too. Sizes
// count pasted text, which replay expands.
function kept(id: string, records: HistoryRecord[], seen: number): number[] {
	let size = (r: HistoryRecord) => blobs.expand(id, JSON.stringify(r)).length
	let out = new Set<number>()
	let left = KEEP_CHARS
	let requests = records
		.slice(records.findLastIndex((r) => r.type === 'reset') + 1)
		.filter((r) => r.type === 'user' && r.blocks.some((b) => b.type === 'text' && b.generatingCommand !== 'compact'))
	for (let r of requests.reverse()) {
		if ((left -= size(r)) < 0) break
		if (r.n !== undefined) out.add(r.n)
	}
	let after = records.slice(records.findLastIndex((r) => r.type === 'compact' || r.type === 'reset') + 1)
	let cut = after.length
	left = KEEP_CHARS
	// The nearest later conversation record: an assistant one starts a
	// round when the record before it is not an assistant one.
	let next: { r: HistoryRecord; i: number } | undefined
	let i = after.length - 1
	for (; i >= 0; i--) {
		let r = after[i]!
		let talk = r.type === 'user' || r.type === 'assistant'
		if (talk && r.type !== 'assistant' && next?.r.type === 'assistant') cut = next.i
		let late = (r.n ?? 0) > seen
		if ((left -= size(r)) < 0 && !late) break
		if (late || replay.isPrompt(r)) cut = i
		if (talk) next = { r, i }
	}
	if (i < 0 && next?.r.type === 'assistant') cut = next.i
	for (let r of after.slice(cut)) if (r.n !== undefined) out.add(r.n)
	return [...out].sort((a, b) => a - b)
}

// Compacts earlier context with a summary the session's model writes
// from the context as it stands now. Throws, writing nothing, when the
// summary fails; undefined when there is nothing to compact.
async function run(id: string, transition?: string, focus?: string, signal?: AbortSignal): Promise<number | undefined> {
	if (!compact.anything(history.readSync(id))) return undefined
	let seen = history.readSync(id).reduce((max, r) => Math.max(max, r.n ?? 0), 0)
	let text = await compact.summarize(id, focus, signal ?? new AbortController().signal)
	if (signal?.aborted) return undefined
	let records = replay.current(history.readSync(id))
	let due = modelNotices.pending(records, records, clients.sessionTimezone(id)).filter((n) => !n.sectionUpdate)
	let keep = compact.kept(id, records, seen)
	let prompts = records.slice(records.findLastIndex((r) => r.type === 'reset') + 1).filter(replay.isPrompt).length
	let summary = `Context checkpoint: a model summarized the earlier conversation below. Earlier user messages and the latest work follow verbatim as context; the latest request may still be open. Continue from this state; do not repeat completed work.\n\n${text}\n\nFull history is unchanged. Use READ_ENTRY "${id}/<entry number>" to recover original evidence.`
	compact.boundary(id, {
		type: 'compact',
		summary,
		prompts,
		...(transition && { transition }),
		...(keep.length && { keep }),
	})
	if (due.length) history.append(id, { type: 'user', blocks: [], notices: due })
	return prompts
}

// Starts the session's context afresh; false when it is fresh already
// (a compact's summary is context: /clear after /compact drops it).
function reset(id: string): boolean {
	let records = replay.current(history.readSync(id))
	let last = records.findLast((r) => r.type === 'compact' || r.type === 'reset')
	if (last?.type !== 'compact' && !compact.anything(records)) return false
	compact.boundary(id, { type: 'reset' })
	return true
}

// Whether a failed round failed because its prompt or payload was too
// large: any HTTP 413 (even with an empty body), Anthropic's "prompt is
// too long", OpenAI's context_length_exceeded, or a 400 saying so.
function tooLong(e: ErrorEvent): boolean {
	if (e.status === 413) return true
	let text = `${e.message}\n${e.body ?? ''}`
	if (/prompt is too long|context_length_exceeded/i.test(text)) return true
	return e.status === 400 && /too long|too large|context (length|window)|maximum context|too many tokens/i.test(text)
}

// A round refused as too large (tooLong) is no temporary failure: on 413,
// first prune consumed heavy records losslessly, then compress remaining
// active images on the wire, then fall back to one-time compact-and-retry.
// On a token-limit refusal (400), compact once and retry.
async function retry(id: string, e: ErrorEvent, tried: RetryState & { controller: AbortController }): Promise<boolean> {
	let { signal } = tried.controller
	if (e.canceled || !compact.tooLong(e)) return false
	delete e.failure
	if (e.status === 413) {
		if (!tried.pruned) {
			tried.pruned = true
			if (pruning.pruneNow(id)) {
				slash.output(id, 'The provider said the request is too large: pruned old outputs and images, trying again')
				return true
			}
		}
		if ((tried.fitTries ?? 0) < 2 && pruning.hasActiveImages(id)) {
			let limit = pruning.maxBytes(sessions.open(id).model)
			tried.fitBytes = tried.fitTries
				? Math.max(2 * 1024 * 1024, Math.floor((tried.fitBytes ?? limit) / 2))
				: Math.min(limit, 12 * 1024 * 1024)
			tried.fitTries = (tried.fitTries ?? 0) + 1
			slash.output(id, 'The provider said the request is too large: compressed images for this request, trying again')
			return true
		}
	}
	if (tried.compacted) return false
	tried.compacted = true
	try {
		if ((await compact.run(id, undefined, undefined, signal)) === undefined) return false
	} catch (error: any) {
		if (!signal.aborted)
			slash.output(id, `Compaction failed; the context is unchanged: ${error?.message ?? error}`, true)
		return false
	}
	slash.output(id, 'The provider said the prompt is too long: compacted, trying again')
	return true
}

export const compact = { anything, boundary, request, summarize, kept, run, reset, tooLong, retry }
