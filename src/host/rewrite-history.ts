// Resolves a rewrite once; readers consume its result instead of replaying its plan.
import { basename } from 'path'
import type { Usage } from '../common/blocks.ts'
import { rebase, type RebasePlan } from '../common/rebase.ts'
import { replay, type HistoryRecord } from '../common/replay.ts'
import { generations } from './generations.ts'
import { history } from './history.ts'
import { pages } from './pages.ts'

type Rewrite = Extract<HistoryRecord, { type: 'rebase' }>

const hasUsage = (u: Usage | undefined) =>
	!!u && ((u.input ?? 0) > 0 || (u.output ?? 0) > 0 || (u.cacheRead ?? 0) > 0 || (u.cacheWrite ?? 0) > 0)

// Keep /cost totals intact when a rewrite drops a turn_end (or model context)
// carrying legacy usage without a round record, or separating a round from a
// later legacy turn_end.
function preserveUsage(id: string, before: HistoryRecord[], after: HistoryRecord[]): HistoryRecord[] {
	let kept = new Set(after.map((r) => r.n))
	let insertBefore = new Map<number, HistoryRecord[]>()
	let trailing: HistoryRecord[] = []
	let model: string | undefined
	let hadRound = false
	let droppedEndSinceRound = false
	let modelChangedSinceKept = false
	for (let i = 0; i < before.length; i++) {
		let r = before[i]!
		if ((r.type === 'change' || r.type === 'assistant') && r.model) {
			model = r.model
			modelChangedSinceKept = !kept.has(r.n)
		} else if (r.type === 'round') {
			hadRound = true
			droppedEndSinceRound = false
		} else if (r.type === 'turn_end') {
			let dropped = !kept.has(r.n)
			let emitted = false
			if (!hadRound && hasUsage(r.usage) && (dropped || droppedEndSinceRound || modelChangedSinceKept)) {
				let round: HistoryRecord = {
					type: 'round',
					usage: r.usage,
					...(model && { model }),
					ts: r.ts,
					n: history.number(id),
				}
				let anchor = before.slice(i).find((x) => kept.has(x.n))?.n
				if (anchor !== undefined) {
					let list = insertBefore.get(anchor) ?? []
					list.push(round)
					insertBefore.set(anchor, list)
				} else trailing.push(round)
				emitted = true
			}
			if (dropped) {
				if (hadRound || emitted) droppedEndSinceRound = true
			} else droppedEndSinceRound = false
			hadRound = false
		}
	}
	if (!insertBefore.size && !trailing.length) return after
	let out: HistoryRecord[] = []
	for (let r of after) {
		let pre = r.n !== undefined ? insertBefore.get(r.n) : undefined
		if (pre) out.push(...pre)
		out.push(r)
	}
	out.push(...trailing)
	return out
}

function latest(raw: HistoryRecord[]): Rewrite | undefined {
	let undone = new Set(raw.flatMap((r) => (r.type === 'rebase' && r.undo ? [r.undo] : [])))
	return raw.findLast(
		(r): r is Rewrite =>
			r.type === 'rebase' &&
			r.inactive === undefined &&
			!r.undo &&
			!undone.has(r.n!) &&
			!!(r.drop.length || r.edit.length),
	)
}

function project(id: string, raw: HistoryRecord[], plan: RebasePlan): { records: HistoryRecord[]; undo?: number } {
	if (!plan.drop.length && !plan.edit.length) {
		let last = rewriteHistory.latest(raw)
		if (last?.applied && last.replacesFile && last.base === plan.base) {
			let before = generations.read(id, last.replacesFile)
			// A migrated legacy marker was already present in its source file.
			if (before.some((r) => r.n === last.n && r.type === 'rebase'))
				before.push({ type: 'rebase', ...plan, ts: new Date().toISOString() })
			let restored = generations.resolved(before)
			let after = raw.slice(raw.findIndex((r) => r.n === last.n) + 1)
			return { records: [...restored, last, ...after], undo: last.n }
		}
	}
	return { records: rebase.apply(generations.resolved(raw), plan) }
}

function commit(id: string, raw: HistoryRecord[], records: HistoryRecord[], record: Rewrite): Rewrite {
	let old = basename(history.file(id)),
		size = pages.marks(id).size
	let active = new Set(replay.current(records).map((r) => r.n))
	let removed = new Set(pages.marks(id).dropped ?? [])
	for (let r of replay.current(raw)) if (!active.has(r.n)) removed.add(r.n!)
	for (let n of active) removed.delete(n!)
	if (!record.undo) records = preserveUsage(id, generations.resolved(raw), records)
	let marker: Rewrite = { ...record, n: history.number(id), applied: true, replacesFile: old, removed: [...removed] }
	generations.start(id, [...records, marker], { reason: marker.undo ? 'undo' : 'rebase', replaces: old }, size)
	for (let listener of history.state.listeners) listener(id, marker)
	return marker
}

// Writes a history whose old rebases or edits readers still replay as a
// resolved generation (scripts/migrate-histories). The latest rewrite
// keeps its source file, so /rebase undo still reverses it. False when
// nothing needs resolving.
function migrate(id: string): boolean {
	let raw = history.readSync(id)
	if (!raw.some((r) => (r.type === 'rebase' && !r.applied) || (r.type === 'user' && r.replaces))) return false
	let old = basename(history.file(id))
	let records = generations.resolved(raw)
	let last = rewriteHistory.latest(records)
	if (last && !last.replacesFile) last.replacesFile = old
	generations.start(id, records, { reason: 'migrate', replaces: old }, pages.marks(id).size)
	return true
}

export const rewriteHistory = { latest, project, commit, migrate }
