// Who hears that a session needs the user (task qm): for a turn that
// completed or failed, or a question waiting. A client watching that
// session already sees it, so nothing goes; else each client watching
// another tab gets a notice (common/notices.ts) and no push goes; with
// nobody watching, a web push (push.ts, task m1). A client watches the
// session it last reported visible (host.ts, the `visibility` command).

import type { NoticeEvent, NoticeKind } from '../common/notices.ts'
import type { Event } from '../common/protocol.ts'
import { clients as clientInfo } from './clients.ts'
import { diag } from './diag.ts'
import { noticeHistory } from './notice-history.ts'
import { pages, type Marks } from './pages.ts'
import { promptCache } from './prompt-cache.ts'
import { push } from './push.ts'
import { sessions } from './sessions.ts'
import { tabs } from './tabs.ts'
import { summary } from '../common/summary.ts'
import { scheduler } from './scheduler.ts'
import { turnMarks } from './turn-marks.ts'
import { strings } from '../common/strings.ts'

type Watcher = {
	deliver: (event: Event) => void
	visible?: string
	visibleAt?: number
	record?: { kind?: string; userAgent?: string; lastAt?: number }
}

// iOS can drop a page without saying it is hidden, leaving its socket
// "watching"; only a client heard from within a minute counts as present.
const presentMs = 60_000
function present(c: Watcher): boolean {
	return c.visible !== undefined && (c.record?.lastAt === undefined || Date.now() - c.record.lastAt < presentMs)
}

// A turn whose reply ends with <question> waits for the user (task nd6).
function kind(event: Event, id?: string): NoticeKind | undefined {
	if (event.type === 'question') return 'attention'
	if (event.type !== 'turn-end') return undefined
	if (event.status === 'completed') return id !== undefined && notify.asked(id) ? 'attention' : 'done'
	return event.status === 'error' ? 'failed' : undefined
}

// Whether a <question> waits for its answer (turnMarks.asking): from
// the human, or for a delegated child also from its parent. Derived from
// history, so a restart, a reload and every client agree.
function asked(id: string): boolean {
	let m = pages.marks(id)
	let open =
		m.rebase === undefined
			? m.asking === undefined
				? undefined
				: (m.answeredBy ?? [])
			: pages.kept(id, 'asked', () => {
					let v = { size: 0, inbox: {} } as Marks
					let i = 0
					for (let r of pages.rebased(id).current.values()) turnMarks.asking(v, r, i++)
					return v.asking === undefined ? undefined : (v.answeredBy ?? [])
				})
	if (!open) return false
	let meta = sessions.open(id)
	return !(meta.parent && meta.spawn && meta.spawn !== 'interactive' && open.includes(meta.parent))
}

// What the latest turn replied: its <summary> (common/summary.ts), and
// the key of its record. A reply without one says nothing: its last
// line is often data, such as a closing `]`.
function reply(id: string): { line: string; block?: string } {
	let records = pages.page(id).records
	for (let i = records.length - 1; i >= 0; i--) {
		let r = records[i]!
		if (r.type === 'user') break
		if (r.type !== 'assistant' || r.block.type !== 'text') continue
		let told = summary.extract(r.block.text)
		if (told) return { line: told, block: r.n === undefined ? undefined : `${r.n}` }
	}
	return { line: '' }
}

// A session working for a parent or a script, not for the user: its
// master reports to the user, so it never notifies. A human prompt
// typed into a scripted session makes it the user's again.
function worker(id: string): boolean {
	let meta = sessions.open(id)
	return !promptCache.interactive(id) || (!!meta.parent && meta.spawn !== 'interactive')
}

// One line saying what happened: the reply's summary, the error, or the question.
function line(id: string, event: Event): string {
	let text =
		event.type === 'question'
			? event.form.text
			: event.type === 'turn-end' && event.error
				? event.error
				: notify.reply(id).line
	return strings.sliceText((text.split('\n').find((l) => l.trim()) ?? '').trim(), 0, 200)
}

function route(clients: Iterable<Watcher>, id: string, event: Event): void {
	let k = notify.kind(event, id)
	if (!k) return
	if (k === 'done' && scheduler.owned(id)) return
	let word = k === 'attention' ? 'needs an answer' : k === 'failed' ? 'failed' : 'done'
	let told = event.type === 'turn-end' && k !== 'failed' ? notify.reply(id) : undefined
	let block = event.type === 'question' ? (event.n === undefined ? undefined : `${event.n}`) : told?.block
	let source = { ...(block ? { block } : {}), ...(event.type === 'question' ? { question: event.id } : {}) }
	notify.deliver(clients, id, k, notify.line(id, event), told?.line ? `${word}: ${told.line}` : word, source)
}

let seq = 0

// The same routing for automatic events and a model's mid-turn notice.
// `source` names the triggering block and question for the history (task py).
function deliver(
	clients: Iterable<Watcher>,
	id: string,
	k: NoticeKind,
	line: string,
	pushText: string,
	source: { block?: string; question?: string } = {},
): void {
	if (notify.worker(id)) return
	let all = [...clients]
	if (all.some((c) => present(c) && c.visible === id)) return diag.log(`push: ${id} not pushed, its tab is on screen`)
	let name = sessions.open(id).name ?? id
	noticeHistory.record({ session: id, name, kind: k, line, ...source })
	let watching = all.filter(present)
	if (!watching.length)
		return void push.notify(id, name, pushText, source.block).catch((e: any) => diag.log(`push: ${e?.message ?? e}`))
	let notice: NoticeEvent = { type: 'notice', session: id, name, kind: k, line }
	// Mid-turn lines stack, each for its full time; a turn's end or question
	// replaces only that session's previous end or question.
	if (k === 'update') notice.key = `update:${id}:${++seq}`
	let list = tabs.places()
	let tab = list.findIndex((t) => t.id === id)
	if (tab >= 0) notice.tab = tab + 1
	if (list[tab]?.color !== undefined) notice.color = list[tab]!.color
	for (let c of watching) c.deliver(notice)
	let who = watching.map(
		(c) =>
			`${c.record?.kind === 'web' ? clientInfo.shortAgent(c.record.userAgent) : `${c.record?.kind} terminal`} showing ${c.visible} for ${c.visibleAt ? Math.round((Date.now() - c.visibleAt) / 1000) : '?'}s`,
	)
	diag.log(`push: ${id} not pushed, watched: ${who.join('; ')}`)
}

// A tab closed by autoclose or /close (task 97r): every present client
// hears it, even one showing that tab, and it replaces the session's
// done notice. It never pushes: the done push already told. `line` says
// why; `before`: the tab list before closing, for its number and color;
// `closer`: the client that closed it, present but not told.
function closed(
	clients: Iterable<Watcher>,
	id: string,
	line: string,
	before: { id: string; color?: number }[],
	closer?: Watcher,
): void {
	let name = sessions.open(id).name ?? id
	let tab = before.findIndex((t) => t.id === id)
	let title = tab >= 0 ? `Closed tab ${tab + 1}: ${name}` : `Closed ${name}`
	noticeHistory.record({ session: id, name, kind: 'done', line, what: 'closed' })
	let watching = [...clients].filter((c) => c !== closer && present(c))
	let notice: NoticeEvent = { type: 'notice', session: id, name, kind: 'done', what: 'closed', title, line }
	if (tab >= 0) notice.tab = tab + 1
	if (before[tab]?.color !== undefined) notice.color = before[tab]!.color
	for (let c of watching) c.deliver(notice)
}

// Why /close closed `id`: run by `caller`'s model, sent by another
// session, or typed by the user (task 97r).
function closedBy(
	id: string,
	caller: string,
	sender: { origin?: 'model'; from?: string } | undefined,
	before: { id: string }[],
): string {
	let by = sender?.from ?? (sender?.origin === 'model' ? caller : undefined)
	if (by === undefined) return 'User called /close'
	if (by === id) return 'Tab itself called /close'
	let tab = before.findIndex((t) => t.id === by)
	return `${tab >= 0 ? `Tab ${tab + 1} (${by})` : by} called /close`
}

export const notify = { kind, asked, reply, worker, line, route, deliver, closed, closedBy }
