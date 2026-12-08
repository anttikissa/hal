// A session's settings (cwd, model, autoclose) as its history says, so a
// rebase that drops or edits a setting change also changes the setting.
// project() replays changes over the starting state (or derives them from
// surviving/prior changes and current metadata when startingState is absent);
// recover() fixes the metadata after such a rebase.
import { replay, type HistoryRecord } from '../common/replay.ts'
import type { SessionMeta } from '../common/session.ts'
import { models } from './models.ts'
import { basename } from 'path'
import { generations } from './generations.ts'
import { history } from './history.ts'
import { pages } from './pages.ts'

export type SessionSettings = { cwd: string; model: string; autoclose: boolean; previousCwd?: string }

function project(meta: SessionMeta, records: HistoryRecord[], before?: HistoryRecord[]): SessionSettings {
	let after = replay.current(records).filter((r) => r.type === 'change')
	if (meta.startingState) {
		let state: SessionSettings = { ...meta.startingState }
		for (let r of after) {
			if (r.cwd !== undefined) {
				state.previousCwd = state.cwd
				state.cwd = r.cwd
			}
			if (r.model !== undefined) state.model = r.model
			if (r.autoclose !== undefined) state.autoclose = r.autoclose
		}
		models.selection(state.model)
		return state
	}
	let prior = before ? replay.current(before).filter((r) => r.type === 'change') : []
	let afterCwds = after.filter((r) => r.cwd !== undefined)
	let beforeCwds = prior.filter((r) => r.cwd !== undefined)
	let afterModels = after.filter((r) => r.model !== undefined)
	let beforeModels = prior.filter((r) => r.model !== undefined)
	let afterAutoclose = after.filter((r) => r.autoclose !== undefined)
	let beforeAutoclose = prior.filter((r) => r.autoclose !== undefined)

	let cwd: string
	let previousCwd: string | undefined
	if (afterCwds.length >= 2) {
		cwd = afterCwds.at(-1)!.cwd!
		previousCwd = afterCwds.at(-2)!.cwd!
	} else if (afterCwds.length === 1) {
		cwd = afterCwds[0]!.cwd!
		previousCwd =
			beforeCwds[0]?.previous?.cwd ??
			afterCwds[0]!.previous?.cwd ??
			(beforeCwds.length === 1 && beforeCwds[0]!.n === afterCwds[0]!.n ? meta.previousCwd : undefined)
	} else if (beforeCwds[0]?.previous?.cwd !== undefined) {
		cwd = beforeCwds[0].previous.cwd
	} else if (beforeCwds.length === 1 && beforeCwds[0]!.cwd === meta.cwd && meta.previousCwd !== undefined) {
		cwd = meta.previousCwd
	} else {
		cwd = meta.cwd
		previousCwd = meta.previousCwd
	}

	let model = afterModels.at(-1)?.model ?? beforeModels[0]?.previous?.model ?? models.qualified(meta.model, meta.effort)
	let autoclose = afterAutoclose.at(-1)?.autoclose ?? beforeAutoclose[0]?.previous?.autoclose ?? meta.autoclose ?? false

	let state: SessionSettings = { cwd, model, autoclose, ...(previousCwd !== undefined && { previousCwd }) }
	models.selection(state.model)
	return state
}

function assign(meta: SessionMeta, settings: SessionSettings): void {
	let selection = models.selection(settings.model)
	meta.cwd = settings.cwd
	meta.model = selection.id
	meta.autoclose = settings.autoclose
	if (settings.previousCwd === undefined) delete meta.previousCwd
	else meta.previousCwd = settings.previousCwd
	if (selection.effort === undefined) delete meta.effort
	else meta.effort = selection.effort
}

// Reads the whole history only once per rebase: meta.settledRebase
// keeps the marks' rebase offset whose settings the metadata holds.
function recover(meta: SessionMeta): boolean {
	let at = pages.marks(meta.id).latestRebase ?? pages.marks(meta.id).rebase
	let file = basename(history.file(meta.id))
	if (at === undefined || (meta.settledRebase === at && (meta.settledRebaseFile ?? 'history.asonl') === file))
		return false
	meta.settledRebaseFile = file
	meta.settledRebase = at
	let last = pages.lineAt(history.file(meta.id), at).record
	if (last.type !== 'rebase' || !last.contextChanged) return true
	let raw = history.readSync(meta.id)
	let before: HistoryRecord[] | undefined
	if (!meta.startingState) {
		if (last.replacesFile) before = generations.read(meta.id, last.replacesFile)
		else {
			let idx = raw.findLastIndex((r) => r.n === last.n && r.type === 'rebase')
			if (idx >= 0) before = raw.slice(0, idx)
		}
	}
	let settings = sessionSettings.project(meta, raw, before)
	let changed =
		meta.cwd !== settings.cwd ||
		models.qualified(meta.model, meta.effort) !== settings.model ||
		(meta.autoclose ?? false) !== settings.autoclose ||
		meta.previousCwd !== settings.previousCwd
	if (changed) sessionSettings.assign(meta, settings)
	return true
}

export const sessionSettings = { project, assign, recover }
