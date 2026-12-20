// The /sync review tab, host side (tasks b81, 79m). Each /sync replaces
// the client home's review tab with a fresh session on the model of the
// tab where it was typed. That model reviews with the SYNC tool
// (tools/sync.ts), which this module relays to the home's remote
// terminal, the one holding the comparison (plugin-sync-review.ts): the
// terminal answers each request with a step. Which home a session
// reviews is kept in memory: after a host restart, /sync binds it again.
// Escape aborts a wait; a terminal that goes away ends it with the reason.
// Tasks: b81, 79m.

import type { SyncFile, SyncRequest } from '../common/plugin-sync.ts'
import type { Event } from '../common/protocol.ts'
import { clients } from './clients.ts'
import { host } from './host.ts'
import { models } from './models.ts'
import { pluginSync } from './plugin-sync.ts'
import { prompts } from './prompts.ts'
import { sessions } from './sessions.ts'
import { slash } from './slash.ts'
import { tabs } from './tabs.ts'
import { syncTool } from './tools/sync.ts'

type Client = { deliver(event: Event): void }
export type Step = { say: string; files?: SyncFile[]; me?: string; host?: string; failed?: true }

// READ_ENTRY pages a comparison too long for one tool result.
const TOOLS = ['sync', 'read_entry']
const gone =
	'The remote terminal running this review is not connected, so nothing was written. Type /sync in it once it is connected to continue.'

// The review's system prompt: the user's notes, the review steps and the
// SYNC guide.
const PROMPT = `You are Hal. In this tab you review files that differ between two computers that share a Hal home: the user's computer ("local", where the remote terminal runs) and the host ("server"). $date.

The user already sees the list of differing files. Do not repeat it.

# Steps
1. Run SYNC compare.
2. Reply briefly, at most 5 short lines per file:
	- Clean changes in one line, e.g. "USER.md: h.example.com added the Alko rule; merges cleanly."
	- Numbered items only where the computers disagree, each with a suggested choice, e.g. "1. Talk-first rule: you shortened it, h.example.com edited it. Suggest: keep h.example.com's."
	- End with "Say ok to take all suggestions, or answer by number." and then, on its own last line, the page link.
3. On "ok", "merge all" or answers: SYNC propose every file with { use: 'merge', pick: [...] } when possible. Keep every one-sided change, including deletions, even inside conflicts. Choose a whole copy only if the user requests it or there is no merge. Then write one line per file saying what changes, and ask one yes for all.
4. Only after the user says yes, SYNC apply each file. Never apply before that, even when the changes merge cleanly.

# Rules
- Name the computers as SYNC names them.
- Stop syncing a file only when the user asks: SYNC ignore. SYNC unignore syncs it again.
- If SYNC says a file changed since the comparison, compare again.
- Use short sentences and plain words.

# Tools
$tools

::: if $user_notes
# User notes
@?\${hal_home}/USER.md
:::`

// A connected terminal of `home`, `client` first.
function terminal(home: string, client?: Client): Client | undefined {
	let live = (c: Client) => host.state.clients.has(c as any) && pluginSync.state.followers.get(c) === home
	return client && live(client) ? client : [...pluginSync.state.followers.keys()].find(live)
}

// Sends review session `id`'s request `ask` to its terminal and waits
// for the step; throws when the tab is not bound, the terminal is gone
// or `signal` aborts.
function request(id: string, ask: SyncRequest, signal?: AbortSignal): Promise<Step> {
	let bound = pluginSyncSession.state.bound.get(id)
	if (!bound)
		return Promise.reject(
			new Error(
				'This tab is not bound to a remote terminal (Hal restarted, or this is no /sync tab). Type /sync there.',
			),
		)
	let client = terminal(bound.home, bound.client)
	if (!client) return Promise.reject(new Error(gone))
	if (pluginSyncSession.state.waiting.has(id)) return Promise.reject(new Error('Another SYNC call is still waiting.'))
	return new Promise((resolve, reject) => {
		let check = setInterval(() => terminal(bound.home) || done(new Error(gone)), pluginSyncSession.checkMs)
		let done = (s: Step | Error) => {
			clearInterval(check)
			signal?.removeEventListener('abort', abort)
			pluginSyncSession.state.waiting.delete(id)
			if (s instanceof Error) reject(s)
			else resolve(s)
		}
		let abort = () => done(new Error('canceled; the terminal may still finish the request'))
		signal?.addEventListener('abort', abort)
		pluginSyncSession.state.waiting.set(id, done)
		client.deliver({ type: 'sync', review: id, ask })
	})
}

// A terminal's step for a waiting session; throws when none waits.
function step(c: Step & { session: string }): void {
	let done = pluginSyncSession.state.waiting.get(c.session)
	if (!done) throw new Error(`plugin sync: session ${c.session} is not waiting for a review step`)
	done({
		say: c.say,
		...(c.files && { files: c.files }),
		...(c.me !== undefined && { me: c.me }),
		...(c.host !== undefined && { host: c.host }),
		...(c.failed && { failed: true as const }),
	})
}

// A new review session for `name` on `model`, in place of an open one
// (returned as `old`, still open), else after `after`: each /sync starts
// from a clean slate.
function find(name: string, after: string, cwd: string, model: string): { id: string; old?: string } {
	let f = tabs.file()
	let old = f.open.find((id) => {
		try {
			let m = sessions.open(id)
			return m.name === name && m.tools?.join() === TOOLS.join()
		} catch {
			return false
		}
	})
	let id = sessions.create({ cwd, model, name, systemPrompt: PROMPT, tools: TOOLS }).id
	let at = f.open.indexOf(old ?? after)
	tabs.insert(id, at < 0 ? f.open.length : at + 1)
	tabs.place(id)
	return { id, old }
}

// /sync typed in session `from`: opens a fresh review tab bound to the
// typing terminal's home, on `from`'s model, focuses it there and starts it.
function open(from: string, cwd: string): { error?: string; say?: string } {
	let rec = clients.state.senders.get(from)
	let client = [...host.state.clients].find((c) => c.record === rec)
	let home = client && pluginSync.state.followers.get(client)
	if (!client || home === undefined)
		return { say: "/sync compares this home's files with a server. Run hal -r <host> and use /sync there." }
	if (home === pluginSync.home())
		return { say: "This terminal runs on the host's own home: there is nothing to compare." }
	let m = sessions.open(from)
	let { id, old } = find(`Sync ${home.slice(0, 6)}`, from, cwd, models.qualified(m.model, m.effort))
	pluginSyncSession.state.bound.set(id, { home, client })
	// Go before closing: a terminal on the old tab would leave it first
	// and ignore the go.
	host.broadcast(from, { type: 'go', sessionId: from, tab: id })
	if (old) {
		let closing = tabs.close(old)
		pluginSyncSession.state.bound.delete(old)
		if (closing === undefined) tabs.drop(old)
	}
	void start(id)
	return {}
}

// The plain comparison first, shown to the user (a notice would reach
// only the model); the model starts only when files differ.
async function start(id: string): Promise<void> {
	try {
		let b = await syncTool.begin(id)
		slash.output(id, b.text)
		if (!b.differs) return
		let refused = prompts.submit(id, 'Review the synced files that differ.')
		if (refused) slash.output(id, `The review did not start: ${refused}`, true)
	} catch (e: any) {
		slash.output(id, `Sync comparison failed: ${e?.stack ?? e}`, true)
	}
}

export const pluginSyncSession = {
	// `bound`: the home (and terminal) each review session serves;
	// `waiting`: settles a session's pending request.
	state: {
		bound: new Map<string, { home: string; client: Client }>(),
		waiting: new Map<string, (s: Step | Error) => void>(),
	},
	checkMs: 5000,
	request,
	step,
	open,
}
