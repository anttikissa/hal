// The terminal side of a /sync review (tasks b81, 79m), run by a remote
// terminal: it keeps the indicator and notices current and answers the
// host's review tab (plugin-sync-session.ts, tools/sync.ts). Startup
// never moves focus or opens anything: the status row says how many
// synced files differ, and each newly found discrepancy gets one
// notice. A review request compares and returns every differing file's
// texts, makes an agreed text both computers' file (only if neither
// changed since the comparison), or stops or resumes syncing a file.
// Tasks: b81, 79m.

import { hostname } from 'os'
import { join } from 'path'
import type { PluginSyncEvent, SyncFile, SyncRequest } from '../common/plugin-sync.ts'
import { pluginReports } from './plugin-reports.ts'
import { pluginSync } from './plugin-sync.ts'
import { pluginSyncClient, StaleError, type Discrepancy } from './plugin-sync-client.ts'

const host = () => pluginSyncClient.state.name
// This computer's name: its hostname without the domain.
const me = () => hostname().split('.')[0] || 'this computer'
const key = (d: Discrepancy) => `${d.file} ${d.client.id ?? ''} ${d.server.id ?? ''}`

// Starts comparing with host `name`; `show` puts the indicator (or
// nothing) in the status row.
function start(name: string, show: (text?: string) => void): void {
	pluginSyncReview.show = show
	pluginSyncClient.onChange = () => pluginSyncReview.changed()
	pluginSyncClient.onReview = (e: PluginSyncEvent) =>
		void pluginSyncReview.review(e.review!, e.ask ?? { op: 'compare' })
	pluginSyncClient.start(name)
}

// The comparison changed: the indicator follows it, and files that
// newly differ (or differ in a new way) get one notice.
function changed(): void {
	let st = pluginSyncClient.state,
		rs = pluginSyncReview.state
	let list = st.same ? [] : st.discrepancies
	pluginSyncReview.show(list.length ? `Files differ (${list.length}) — /sync` : undefined)
	let fresh = list.filter((d) => !rs.announced.has(key(d)))
	rs.announced = new Set(list.map(key))
	if (fresh.length)
		pluginReports.deliver({
			type: 'notice',
			session: '',
			name: 'Files differ',
			what: `from ${host()}`,
			kind: 'update',
			line: `${fresh.map((d) => d.file).join(', ')} — /sync`,
			key: 'sync',
		})
}

// Which files are excluded where, and how to sync them again.
function excluded(): string {
	let st = pluginSyncClient.state
	let mine = pluginSync.explicitlyIgnored()
	let theirs = st.excluded.filter((x) => x.by !== 'client').map((x) => x.file)
	let out: string[] = []
	if (mine.length)
		out.push(
			`Excluded on ${me()} (${join(pluginSync.dir(), '.syncignore')}): ${mine.join(', ')}. SYNC unignore '<file>' syncs one again.`,
		)
	if (theirs.length) out.push(`Excluded on ${host()}: ${theirs.join(', ')} (only ${host()} can sync them again).`)
	return out.join('\n')
}

// Compares and returns each differing file's texts; remembers the
// compared heads, which an apply must still find.
async function compare(session: string): Promise<{ say: string; files: SyncFile[] }> {
	await pluginSyncClient.compare()
	let st = pluginSyncClient.state
	let files: SyncFile[] = []
	let heads = new Map<string, { client?: string; server?: string }>()
	for (let d of st.discrepancies) {
		let t = await pluginSyncClient.diff(d.file)
		files.push({
			file: d.file,
			...(t.client !== undefined ? { client: t.client } : {}),
			...(t.server !== undefined ? { server: t.server } : {}),
			...(t.base !== undefined ? { base: t.base } : {}),
		})
		heads.set(d.file, {
			...(d.client.id ? { client: d.client.id } : {}),
			...(d.server.id ? { server: d.server.id } : {}),
		})
	}
	pluginSyncReview.state.compared.set(session, heads)
	let say = [
		st.error ? `The comparison failed: ${st.error}` : files.length ? '' : `Synced files match ${host()}.`,
		excluded(),
	]
	return { say: say.filter(Boolean).join('\n'), files }
}

// Makes `text` (undefined: no file) both computers' `file`, if neither
// changed since session `session` compared it.
async function apply(session: string, file: string, text: string | undefined): Promise<string> {
	let expected = pluginSyncReview.state.compared.get(session)?.get(file)
	if (!expected) return `${file} was not in this review's last comparison; nothing was written. Compare again.`
	let d = pluginSyncClient.state.discrepancies.find((x) => x.file === file)
	let t = d ? await pluginSyncClient.diff(file) : undefined
	if (t && text === t.server) await pluginSyncClient.apply(file, 'server', expected)
	else if (t && text === t.client) await pluginSyncClient.apply(file, 'client', expected)
	else await pluginSyncClient.settle(file, text, expected)
	pluginSyncReview.state.compared.get(session)?.delete(file)
	return `${file} is now the same on ${me()} and ${host()}. Earlier versions stay in history.`
}

// Answers review request `ask` of session `session` with a step.
async function review(session: string, ask: SyncRequest): Promise<void> {
	let say: string,
		files: SyncFile[] | undefined,
		failed = false
	try {
		if (ask.op === 'compare') ({ say, files } = await pluginSyncReview.compare(session))
		else if (ask.op === 'apply') say = await pluginSyncReview.apply(session, ask.file, ask.text)
		else {
			await (ask.op === 'ignore' ? pluginSyncClient.ignore(ask.file) : pluginSyncClient.unignore(ask.file))
			say =
				ask.op === 'ignore'
					? `${me()} no longer syncs ${ask.file}. SYNC unignore '${ask.file}' syncs it again.`
					: `${me()} syncs ${ask.file} again.`
		}
	} catch (e: any) {
		failed = true
		say = e instanceof StaleError ? e.message : `Nothing was confirmed as written: ${e?.stack ?? e?.message ?? e}`
	}
	pluginSyncClient.send({
		type: 'sync',
		op: 'step',
		session,
		say,
		me: me(),
		host: host(),
		...(files ? { files } : {}),
		...(failed ? { failed: true } : {}),
	})
}

export const pluginSyncReview = {
	// `compared`: per review session, the heads each file had when it was
	// last compared; `announced`: discrepancies already given a notice.
	state: {
		compared: new Map<string, Map<string, { client?: string; server?: string }>>(),
		announced: new Set<string>(),
	},
	show: (_text?: string): void => {},
	start,
	changed,
	compare,
	apply,
	review,
}
