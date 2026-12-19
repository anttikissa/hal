// /fork copies a session into a new interactive tab (task px). An
// ordinary fork, independent of spawn ownership: it does not stop the
// parent's turn or spend a spawn slot.
import { settings } from '../common/settings.ts'
import { accountSelect } from './account-select.ts'
import { clients } from './clients.ts'
import { host } from './host.ts'
import { scheduler } from './scheduler.ts'
import { sessions } from './sessions.ts'
import { slash } from './slash.ts'
import { subagents } from './subagents.ts'
import { tabs } from './tabs.ts'
import { models } from './models.ts'
import { liveFiles } from './live-file.ts'
import { drafts } from './drafts.ts'
import { commands } from './commands.ts'

function create(parent: string): string {
	let meta = sessions.open(parent)
	let child = sessions.create({ cwd: meta.cwd, model: models.qualified(meta.model, meta.effort) })
	accountSelect.inherit(parent, child.id, child.model)
	// Automatic, so the fork can name itself; fits the 60-character limit.
	child.slots = meta.slots ?? settings.subagentSlots()
	let zone = scheduler.owned(parent)?.timezone ?? clients.timezone(parent)
	if (zone) child.timezone = zone
	if (meta.blocks) child.blocks = { ...meta.blocks }
	child.name = `${Array.from(meta.name ?? parent)
		.slice(0, 53)
		.join('')
		.trimEnd()} (fork)`
	liveFiles.save(child)
	subagents.fork(parent, child.id)
	// The unsent draft is part of the session; a slash command in it is
	// the /fork being submitted.
	let draft = drafts.get(parent).text
	if (draft.trim() && !commands.parse(draft)) drafts.set(child.id, draft)
	let at = tabs.file().open.indexOf(parent)
	tabs.insert(child.id, at < 0 ? tabs.file().open.length : at + 1)
	tabs.place(child.id)
	slash.output(parent, `This session was forked to ${child.id}.`)
	host.broadcast(parent, { type: 'go', sessionId: parent, tab: child.id })
	return child.id
}

export const forks = { create }
