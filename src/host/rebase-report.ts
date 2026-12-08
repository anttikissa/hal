// What an applied rebase changed, shown in the transcript (tasks qb1, 18n):
// dropped rows as ranges and each edit as a line diff, complete.
import { rebase, type RebasePlan } from '../common/rebase.ts'
import { rebaseRows, type RebaseRows } from '../common/rebase-rows.ts'
import { textDiff } from './text-diff.ts'
import { diff } from '../common/diff.ts'

function text(snapshot: RebaseRows, plan: RebasePlan, paused = false, continuation?: 'prompt' | 'unfinished'): string {
	let groups = rebase.groups(snapshot.records)
	let drops = new Set(plan.drop.flatMap((n) => [...(groups.get(n) ?? [n])]))
	let ids = snapshot.rows
		.filter((row) => row.ns.some((n) => drops.has(n)))
		.map((row) => row.n)
		.sort((a, b) => a - b)
	// Compress only strictly consecutive numeric IDs, never across a gap.
	let runs: number[][] = []
	for (let n of ids) {
		if (runs.length && n === runs.at(-1)!.at(-1)! + 1) runs.at(-1)!.push(n)
		else runs.push([n])
	}
	let count = ids.length,
		entries = (k: number) => `${k} ${k === 1 ? 'entry' : 'entries'}`
	let id = (n: number) => rebaseRows.cardOf(snapshot.rows, n)
	let ranges = runs.map((run) => (run.length === 1 ? id(run[0]!) : `${run[0]}-${run.at(-1)} (${entries(run.length)})`))
	let summary = `Rebase applied (dropped ${entries(count)}, edited ${plan.edit.length}${continuation ? `; continuing ${continuation === 'prompt' ? 'after user prompt' : 'unfinished turn'}` : ''})`
	let lines = [
		summary,
		...(count ? [`Dropped ${entries(count)}: ${ranges.join(', ')}`] : []),
		...(paused ? ['--paused'] : []),
	]
	for (let e of plan.edit) {
		let row = snapshot.rows.find((r) => r.editN === e.n) ?? snapshot.rows.find((r) => r.n === e.n)
		let changes = textDiff
			.text(row?.text ?? '', e.text)
			.split('\n')
			.filter((line) => line !== '\\ No newline at end of file')
			.join('\n')
		lines.push(`Edited ${row ? `${rebaseRows.id(row)} (${row.kind})` : e.n}:`, diff.fence(changes))
	}
	return lines.join('\n')
}

export const rebaseReport = { text }
