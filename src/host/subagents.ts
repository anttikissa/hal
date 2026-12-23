// Sessions spawned by sessions (task t0): the spawn and wait tools
// (src/host/tools/) and what the host does for them. A spawned session
// sits in the tab after its parent's and gets its task as a message from
// its parent (task rj). Reports go back to the parent (task mt);
// autoclose owns tab closure and human promotion (task p87).

import { cpSync, existsSync, writeFileSync } from 'fs'
import { settings } from '../common/settings.ts'
import { liveFiles } from './live-file.ts'
import { promptCache } from './prompt-cache.ts'
import { historyLines } from './history-lines.ts'
import type { ToolResultBlock } from '../common/blocks.ts'
import type { HistoryRecord } from '../common/replay.ts'
import type { SessionMeta, SpawnKind } from '../common/session.ts'
import { replay } from '../common/replay.ts'
import { states } from '../common/states.ts'
import { summary } from '../common/summary.ts'
import { usageWindows } from '../common/usage-windows.ts'
import { work } from './work.ts'
import { accountSelect } from './account-select.ts'
import { agyApproval } from './agy-approval.ts'
import { blobs } from './blobs.ts'
import { clients } from './clients.ts'
import { clock } from './clock.ts'
import { diag } from './diag.ts'
import { host } from './host.ts'
import { history } from './history.ts'
import { limits } from './limits.ts'
import { greetings } from './greetings.ts'
import { prompts } from './prompts.ts'
import { scheduler } from './scheduler.ts'
import { sessions } from './sessions.ts'
import { status } from './status.ts'
import { tabs } from './tabs.ts'
import { models } from './models.ts'
import { tools } from './tools.ts'

export type Spawn = {
	kind: SpawnKind
	prompt: string
	fork: boolean
	cwd: string
	model?: string
	name?: string
	budget: number
	callId?: string
	tools?: string[]
	systemPrompt?: string
}

// A child gets at most its parent's tools (task 0rc); unknown names fail
// so a typo never silently drops a tool.
function allowedTools(parent: SessionMeta, asked: string[] | undefined): string[] | undefined {
	let mine = tools.allowed(parent.id).map((t) => t.name)
	if (!asked) return parent.tools
	let names = tools.normalize(asked)
	let wider = names.filter((n) => !mine.includes(n))
	if (wider.length)
		throw new Error(`this session cannot give tools it lacks: ${wider.map((n) => n.toUpperCase()).join(', ')}`)
	return names
}

// Opens the child and starts its first turn; returns its id. Throws,
// spending nothing, when a parent ancestor has too few slots left or the
// child's model is rate limited on every account (it would only wait).
// Every kind costs a slot; spawn_budget counts spawns, not subagents.
function spawn(parent: string, s: Spawn): string {
	let meta = sessions.open(parent)
	let zone = scheduler.owned(parent)?.timezone ?? clients.timezone(parent)
	let selected = models.selection(s.model ?? models.qualified(meta.model, meta.effort))
	let limited = limits.modelUntil(selected.id)
	if (limited)
		throw new Error(
			`${selected.id} is rate limited until ${usageWindows.reset(new Date(limited).toISOString(), clock.now(), zone)} on every ${selected.id.split('/')[0]} account`,
		)
	if (!Number.isSafeInteger(s.budget) || s.budget < 0) throw new Error('budget must be a non-negative integer')
	if (s.fork && s.systemPrompt !== undefined)
		throw new Error('mode fork cannot take systemPrompt: the copied history assumes Hal’s system prompt')
	let allowed = allowedTools(meta, s.tools)
	if (selected.id.startsWith('agy/')) {
		let refused = agyApproval.refuse({ tools: allowed, spawn: s.kind, projectTrust: meta.projectTrust }, s.cwd)
		if (refused) throw new Error(refused)
	}
	let charged: SessionMeta[] = []
	let left = meta.slots ?? settings.subagentSlots()
	if (s.kind !== 'interactive' && s.budget > left - 1)
		throw new Error(`budget ${s.budget} needs at least ${s.budget + 1} spawn slots, but this session has ${left} left`)
	for (let at: SessionMeta | undefined = meta; at; at = at.parent ? sessions.open(at.parent) : undefined) {
		if (charged.includes(at)) throw new Error(`parent cycle at ${at.id}`)
		if ((at.slots ?? settings.subagentSlots()) === 0) throw new Error(`session ${at.id} has 0 spawn slots left`)
		charged.push(at)
	}
	let child = sessions.create({
		cwd: s.cwd,
		model: models.qualified(selected.id, selected.effort),
		name: s.name,
		autoclose: s.kind === 'subagent',
		interactive: promptCache.interactive(parent),
		projectTrust: meta.projectTrust,
	})
	accountSelect.inherit(parent, child.id, child.model)
	Object.assign(child, {
		...(s.kind !== 'interactive' && { parent, slots: s.budget }),
		spawn: s.kind,
		...(zone && { timezone: zone }),
		...(allowed && { tools: allowed }),
		...(s.systemPrompt !== undefined && { systemPrompt: s.systemPrompt }),
	} satisfies Partial<SessionMeta>)
	let call = child.parent && s.callId ? history.callNumber(parent, s.callId) : undefined
	if (call !== undefined) child.parentCall = call
	if (s.fork) subagents.fork(parent, child.id)
	liveFiles.save(child)
	for (let ancestor of charged) {
		ancestor.slots = (ancestor.slots ?? settings.subagentSlots()) - 1
		liveFiles.save(ancestor)
		host.broadcast(ancestor.id, { type: 'meta', sessionId: ancestor.id, meta: { ...ancestor } })
	}
	if (s.kind === 'interactive' && !s.prompt.trim() && !s.fork) greetings.open(child.id, zone)
	let at = tabs.file().open.indexOf(parent)
	tabs.insert(child.id, at < 0 ? tabs.file().open.length : at + 1)
	tabs.place(child.id)
	let text = s.prompt
	if (text.trim()) {
		let refused = prompts.submit(child.id, text, undefined, 'steer', { from: parent, label: tabs.label(parent) })
		if (refused) throw new Error(`${child.id} did not start: ${refused}`)
	}
	return child.id
}

// Gives the fork the source's history so far: its records as they
// are, without the source's waiting inbox. The source's turn is still
// running this round's calls, so the copy answers them and ends it.
function fork(from: string, child: string): void {
	let records = replay
		.current(history.readSync(from))
		.filter((r) => r.type !== 'inbox')
		.map((r) => ({ ...r, originSession: r.originSession ?? from }))
	let path = history.file(child)
	writeFileSync(path, records.map((r) => historyLines.encode(path, r)).join(''))
	let source = sessions.open(from),
		target = sessions.open(child)
	target.forkedFrom = from
	target.interactive = promptCache.interactive(from)
	if (source.projectTrust !== undefined) target.projectTrust = source.projectTrust
	if (source.startingState) target.startingState = { ...source.startingState }
	liveFiles.save(target)
	promptCache.inherit(from, child)
	if (existsSync(blobs.dir(from))) cpSync(blobs.dir(from), blobs.dir(child), { recursive: true })
	let pending: string[] = []
	for (let r of records) {
		if (r.type === 'turn_end' || r.type === 'user') {
			if (r.type === 'turn_end') pending = []
			else for (let b of r.blocks) if (b.type === 'tool_result') pending = pending.filter((id) => id !== b.id)
		}
		if (r.type === 'assistant' && r.block.type === 'tool_call') pending.push(r.block.id)
	}
	let output = `Not run here: copied from ${from} while it was still running there.`
	if (pending.length)
		history.append(child, {
			type: 'user',
			blocks: pending.map((id): ToolResultBlock => ({ type: 'tool_result', id, output })),
		})
	history.append(child, { type: 'output', text: `Forked from ${from}. Everything above happened there.` })
	let last = records.findLast(
		(r) => r.type === 'user' || r.type === 'assistant' || r.type === 'continue' || r.type === 'turn_end',
	)
	if (last && last.type !== 'turn_end') history.append(child, { type: 'turn_end', status: 'completed', usage: {} })
	let previous = {
		cwd: source.cwd,
		model: models.qualified(source.model, source.effort),
		autoclose: source.autoclose ?? false,
	}
	let next = {
		cwd: target.cwd,
		model: models.qualified(target.model, target.effort),
		autoclose: target.autoclose ?? false,
	}
	let changed = Object.fromEntries(
		Object.entries(next).filter(([key, value]) => value !== previous[key as keyof typeof previous]),
	)
	if (Object.keys(changed).length) history.append(child, { type: 'change', ...changed, previous })
}

// The parent's subagents still at work: what wait waits for.
function running(parent: string): string[] {
	return sessions.openIds().filter((id) => {
		let meta = sessions.open(id)
		return meta.parent === parent && meta.spawn !== 'interactive' && states.busy(status.stateOf(id))
	})
}

// Whether the session's last turn reports to its parent: the parent
// started it (its first task or a later message), or continued work of
// one it started (a continue, or a turn woken by the session's own
// subagent or background command). A human's prompt or another session's starts work that
// reports nothing.
function owed(id: string, records: HistoryRecord[]): boolean {
	let parent = sessions.open(id).parent
	if (!parent) return false
	let owned = false
	let reports = false
	let starts = true
	for (let r of records) {
		if (r.type === 'inbox' && r.delivery !== 'after-turn' && r.from === undefined && r.origin !== 'model')
			owned = reports = false
		else if (r.type === 'turn_end') starts = true
		else if (r.type === 'continue' || r.type === 'assistant') starts = false
		else if (
			r.type === 'user' &&
			r.blocks.some((b) => b.type === 'text' && b.from === undefined && b.origin !== 'model')
		) {
			owned = reports = false
			starts = false
		} else if (r.type === 'user' && starts) {
			let first = r.blocks.find((b) => b.type === 'text')
			if (!first) continue
			starts = false
			if (first.from === parent) owned = reports = true
			else if (first.origin === 'model') reports = owned
			else if (first.from === undefined) owned = reports = false
			else reports = owned && (first.from === id || sessions.open(first.from).parent === id)
		}
	}
	return reports
}

// After a subagent's turn ended: its parent hears how, as an advisory
// message from it, so no parent waits for a child that stopped. A turn
// ended by wait is not over yet: its subagents' reports go on with it.
function report(id: string): void {
	let meta = sessions.open(id)
	if (!meta.parent || !meta.spawn || meta.spawn === 'interactive') return
	let records = history.readSync(id)
	let end = records.at(-1)
	if (end?.type !== 'turn_end' || (end.status === 'completed' && end.reason === 'tool_use')) return
	if (!subagents.owed(id, records)) return
	let label = tabs.label(id)
	let text: string
	if (end.status === 'error') text = `Session ${label} stopped: ${end.error ?? 'its turn failed'}`
	else if (end.status === 'paused') text = `Session ${label} stopped: ${end.pauseReason ?? 'the user paused it'}`
	else {
		let turn = records.slice(records.findLastIndex((r, i) => r.type === 'turn_end' && i < records.length - 1) + 1)
		let last = turn.findLast((r) => r.type === 'assistant' && r.block.type === 'text' && r.block.text.trim())
		text =
			last?.type === 'assistant' && last.block.type === 'text'
				? last.block.text
				: `Session ${label} finished without a message`
	}
	let parent = meta.parent
	subagents.delivering.add(id)
	let settled = () => {
		subagents.delivering.delete(id)
		work.wake(id)
	}
	let deliver = () => {
		try {
			// A child stopped by tab close must not wake an idle, now unseen parent.
			if (tabs.file().closed.some((tab) => tab.id === parent) && !tabs.file().open.includes(parent)) return
			let refused = prompts.submit(parent, text, undefined, 'steer', {
				from: id,
				label,
				advisory: true,
				summary: summary.extract(text),
				...(summary.extract(text) && end.status === 'completed'
					? { report: summary.asks(text) ? ('question' as const) : ('summary' as const) }
					: {}),
			})
			if (refused) diag.log(`report ${id} to ${parent}: ${refused}`)
		} finally {
			settled()
		}
	}
	let ready = host.ready(parent)
	if (!ready) return deliver()
	ready.then(deliver, (e) => {
		diag.log(`report ${id} to ${parent}: ${e?.message ?? e}`)
		settled()
	})
}

export const subagents = {
	delivering: new Set<string>(),
	spawn,
	fork,
	running,
	owed,
	report,
}
