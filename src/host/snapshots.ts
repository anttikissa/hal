// What a client opening a session gets (protocol Snapshot): the tail
// of its history (pages.snapshot, or one read in slices and caught up
// with pages.since) and its live state now.

import { settings } from '../common/settings.ts'
import { rebaseDisplay } from '../common/rebase-display.ts'
import { replay } from '../common/replay.ts'
import type { Snapshot } from '../common/snapshot.ts'
import { blobs } from './blobs.ts'
import { diag } from './diag.ts'
import { drafts } from './drafts.ts'
import { history } from './history.ts'
import { pages, type Tail } from './pages.ts'
import { sessions } from './sessions.ts'
import { stats } from './stats.ts'
import { status } from './status.ts'
import { toolOutput } from './tool-output.ts'
import { queueEdits } from './queue-edits.ts'
import { turns } from './turns.ts'

function build(id: string, tail: Tail = pages.snapshot(id)): Snapshot {
	let records = [...tail.earlier, ...tail.history]
	let snap: Snapshot = {
		meta: { ...sessions.open(id), slots: sessions.open(id).slots ?? settings.subagentSlots() },
		history: blobs.sized(id, tail.history),
		state: status.stateOf(id, records),
		inbox: status.inboxOf(id, records),
		stats: stats.of(id, records),
	}
	let m = pages.marks(id)
	if (m.rebase === undefined && m.dropped?.length) snap.dropped = [...m.dropped]
	if (m.rebase !== undefined) {
		let c = pages.rebased(id)
		c.display ??= {
			rewrites: rebaseDisplay.dividers(c.records),
			dropped: replay
				.current(c.records.filter((r) => r.type !== 'rebase'))
				.flatMap((r) => (r.n !== undefined && !c.shown.has(r.n) ? [r.n] : [])),
		}
		if (c.display.rewrites?.length) snap.rewrites = c.display.rewrites
		if (c.display.dropped.length) snap.dropped = c.display.dropped
	}
	let hold = queueEdits.state.get(id)
	if (hold) snap.queueHold = hold.message
	let outputs = toolOutput.of(id)
	if (outputs.length) snap.toolOutput = outputs.map((p) => ({ ...p }))
	if (tail.older !== undefined) Object.assign(snap, { older: tail.older, earlier: blobs.sized(id, tail.earlier) })
	try {
		let draft = drafts.get(id)
		if (draft.rev) snap.draft = draft
	} catch (e: any) {
		// A malformed draft.ason stays on disk untouched; the session opens.
		diag.log(`draft ${id}: ${e?.message ?? e}`)
	}
	let running = turns.state.running.get(id)
	if (running) {
		let live = history.live(id)
		snap.turn = {
			provider: running.provider,
			blocks: live?.blocks ?? [],
			usage: live?.usage ?? {},
			ns: live?.ns ?? [],
			ts: live?.ts ?? [],
		}
		if (running.model !== undefined) snap.turn.model = running.model
		if (running.effort !== undefined) snap.turn.effort = running.effort
	}
	return snap
}

export const snapshots = { build }
