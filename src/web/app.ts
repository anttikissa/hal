/// <reference lib="dom" />
// Ties the browser client together: host events and user input update
// plain view state, and each change feeds Solid. Keys live in keys.ts,
// drafts in common/drafts.ts, tabs in tabs.ts and router.ts. Queue edits
// persist separately from the draft.
import { queueEdit } from '../common/queue-edit.ts'
import { queuedPrompt } from './queue-edit.ts'
import { editPrompt } from './edit-prompt.ts'
import { restart } from './restart.ts'
import { store } from './draft-store.ts'
import { backfill, type Backfill } from '../common/backfill.ts'
import { connection, type LinkState } from '../common/connection.ts'
import { drafts, type Sending } from '../common/drafts.ts'
import { forms, type FormAction, type Key } from '../common/forms.ts'
import { picker } from '../common/picker.ts'
import type { Delivery, Event, Tab } from '../common/protocol.ts'
import { transcript, type Transcript } from '../common/transcript.ts'
import { recall } from '../common/recall.ts'
import { uploads, type Settled } from '../common/uploads.ts'
import { completions, type Known, type Menu } from './completions.ts'
import { wsLink as link } from '../common/ws-link.ts'
import { router } from './router.ts'
import { push } from './push.ts'
import { tabs } from './tabs.ts'
import { target, type Target } from './target.ts'
import { view, type ViewState } from './view.ts'
import { transcriptRows } from './transcript-rows.ts'
import { find } from './find.ts'
import { folds } from './folds.ts'
import { rebaseView } from './rebase.ts'
import { diagnostics } from './diagnostics.ts'
import { wake } from './wake.ts'

// `kill`: the last text Ctrl-K/U or Alt-D killed, for Ctrl-Y.
// `tabs`: the host's, in order; `shown`: the tab this page shows;
// `asked`: ids of tab-new commands sent here, whose tab then shows.
// `older`: each session's earlier history being fetched as the reader
// scrolls up (common/backfill.ts); `pages` counts the pages shown, so
// the page can keep what the reader was reading in place.
// `target`: the block the address links to (target.ts), `found` once
// its card is in the transcript, `shown` once scrolled to.
export type AppState = {
	view: ViewState
	text: string
	tabs: Tab[]
	shown?: string
	// The tab whose mark this page last asked the host to clear.
	seen?: string
	landing?: string
	asked: Set<string>
	// The shown tab was opened here from `from` (common/tab-focus.ts).
	opener?: { tab: string; from: string }
	kill?: string
	older: Map<string, Backfill>
	pages: number
	target?: Target & { found?: true; shown?: true }
	menu?: Menu
	known?: Known
	completedByTab?: string
	suppressed?: string
	cached: Map<string, ViewState>
	background: Set<string>
	fresh: Set<string>
	refreshing: Map<string, { first: number; transcript: Transcript }>
	painted: boolean
	updateAvailable?: boolean
	loading?: string
	timer?: ReturnType<typeof setTimeout>
	// The strip's tabs on screen, and the tab last pressed (web/tabs.ts).
	strip?: { start: number; end: number }
	pressed?: string
}

function createState(): AppState {
	return {
		view: {},
		text: '',
		tabs: [],
		asked: new Set(),
		older: new Map(),
		pages: 0,
		cached: new Map(),
		background: new Set(),
		fresh: new Set(),
		refreshing: new Map(),
		painted: false,
	}
}

function sessionId(): string | undefined {
	return app.state.view.transcript?.meta.id
}

function fresh(): boolean {
	return connection.connected() && !wake.state.hidden && app.state.fresh.has(app.state.shown ?? app.sessionId() ?? '')
}

// Prompts sent and not acknowledged, shown after the transcript.
function pending(): Sending[] {
	let id = app.sessionId()
	return id ? drafts.pending(id) : []
}

function notice(): string | undefined {
	return view.notice(app.state.view)
}

function setView(v: ViewState): void {
	if (app.state.view.modal?.find && !v.modal?.find) find.cancel()
	app.state.view = v
	app.changed()
}

function setNotice(notice: string | undefined): void {
	app.setView({ ...app.state.view, notice })
}

const offlineNotice = 'not connected; try again in a moment'

// Sends a command that makes no sense later: refused with a notice
// while disconnected. True if sent.
function sendNow(command: unknown): boolean {
	if (!connection.connected()) {
		app.setNotice(offlineNotice)
		return false
	}
	connection.send(command)
	return true
}

// A new tail cannot replace cards the reader loaded above it. Fold into
// its replacement while fetching that range, then reveal it together.
function receiveView(current: ViewState, event: Event): ViewState {
	let st = app.state
	let id = 'sessionId' in event ? event.sessionId : current.transcript?.meta.id
	let held = id && st.refreshing.get(id)
	let next = view.onEvent(held ? { ...current, transcript: held.transcript } : current, event)
	if (!id || !next.transcript) return next
	if (event.type === 'snapshot') {
		let first = held ? held.first : st.older.get(id)?.loaded[0]?.n
		backfill.onSnapshot(st.older, event)
		held =
			first !== undefined && event.snapshot.older !== undefined && (event.snapshot.history[0]?.n ?? Infinity) > first
				? { first, transcript: next.transcript }
				: undefined
		if (held) {
			st.refreshing.set(id, held)
			st.fresh.delete(id)
		} else {
			st.refreshing.delete(id)
			st.fresh.add(id)
		}
	}
	if (event.type === 'history' && backfill.onPage(st.older, event)) {
		if (!held && target.walking(st.target, id) && event.older !== undefined) {
			app.older()
			return next
		}
		next = { ...next, transcript: backfill.apply(st.older, next.transcript) }
		if (id === app.sessionId()) st.pages++
	}
	if (!held) return next
	held.transcript = next.transcript!
	let loaded = st.older.get(id)!
	if (loaded.older === undefined || (loaded.loaded[0]?.n ?? Infinity) <= held.first) {
		st.refreshing.delete(id)
		st.fresh.add(id)
		return { ...next, form: forms.follow(current.form, transcript.question(next.transcript!)) }
	}
	let command = backfill.next(st.older, id)
	if (command) connection.send(command)
	return { ...next, transcript: current.transcript, form: current.form }
}

function onEvent(event: Event): void {
	let st = app.state
	let queueChanged = queueEdit.onEvent(event)
	if (event.type === 'find-results') return find.event(event)
	if (event.type === 'find-preview') return find.previewed(event)
	if (event.type === 'restart') return restart.mark()
	if (event.type === 'restart-ask') delete restart.state.mark
	if (event.type === 'web-update') {
		st.updateAvailable = true
		return app.changed()
	}
	if (
		event.type === 'subscription-usage' ||
		event.type === 'redraw' ||
		folds.onEvent(event) ||
		rebaseView.onEvent(event)
	)
		return
	if (event.type === 'tabs') push.badge(event.tabs)
	if (push.onEvent(event)) return
	if (tabs.onEvent(event)) return
	let changed = drafts.onEvent(event)
	let landed = uploads.settle(event)
	if (landed) app.settled(landed)
	if (st.shown && 'sessionId' in event && event.sessionId && event.sessionId !== st.shown)
		return tabs.hiddenEvent(event)
	if (event.type === 'find-open') return find.open()
	st.view = app.receiveView(st.view, event)
	if (event.type === 'snapshot') {
		st.menu = undefined
		st.known = undefined
		st.completedByTab = undefined
		st.suppressed = undefined
	}
	if (event.type === 'completions' && st.view.transcript?.meta.id === event.sessionId && st.text === event.text) {
		if (st.suppressed === event.text) return
		st.known = { input: event.text, items: event.items, descriptions: event.descriptions }
		if (st.completedByTab === event.text) {
			st.completedByTab = undefined
			let done = view.completed(st.view, event, st.text)
			if (done) {
				let menu =
					event.items.length > 1 && done.notice
						? completions.receive(event.text, event.items, st.menu, event.descriptions)
						: undefined
				st.view = { ...st.view, notice: event.items.length ? undefined : done.notice }
				if (done.text !== st.text) app.rewrite(() => ({ text: done.text, cursor: done.text.length }), false, !!menu)
				st.menu = menu
				st.known = menu ? { input: event.text, items: event.items, descriptions: event.descriptions } : undefined
				st.suppressed = menu ? undefined : done.text
			}
		} else st.menu = completions.receive(event.text, event.items, st.menu, event.descriptions)
		app.changed()
		return
	}
	let id = app.sessionId()
	if (event.type === 'snapshot') editPrompt.restore()
	// A recalled entry or an edit stays in the box; the draft changes underneath.
	if (id && (changed || event.type === 'snapshot') && !st.view.editing) st.text = recall.shown(id) ?? drafts.text(id)
	queuedPrompt.sync()
	if (queueChanged?.notice) st.view = { ...st.view, notice: queueChanged.notice }
	app.seek()
	app.changed()
	if (event.type === 'snapshot' && event.sessionId === st.shown) {
		if (st.loading === st.shown) delete st.loading
		if (!st.painted) {
			let current = st
			let afterPaint = () => {
				if (app.state === current) {
					st.painted = true
					tabs.backgroundStep()
				}
			}
			if (typeof requestAnimationFrame === 'function') requestAnimationFrame(afterPaint)
			else setTimeout(afterPaint, 0)
		} else tabs.backgroundStep()
	}
}
// The address changed (loaded, a card's link followed, Back): aim at
// the block it names, if any.
function aim(): void {
	app.state.target = target.parse(router.href(), router.parse(router.href()))
	app.seek()
	app.changed()
}

// Looks for the linked block's card until found, fetching earlier
// pages while it is not in the transcript; gives up with a notice.
function seek(): void {
	let st = app.state
	let t = st.target
	if (!t || t.found) return
	let rows = transcriptRows.withPending(
		transcriptRows.rows(st.view.transcript?.items ?? []),
		[],
		st.view.transcript?.inbox,
	)
	let s = target.seek(
		t,
		st.view.transcript?.meta.id,
		rows,
		!backfill.complete(st.older, t.session),
		st.view.transcript?.dropped,
	)
	if (s === 'older') app.older()
	else if (s === 'missing' || s === 'dropped') {
		st.target = undefined
		st.view = {
			...st.view,
			notice: s === 'dropped' ? `Block ${t.key} was dropped by rebase.` : `no block ${t.key} in this session`,
		}
	} else if (s !== 'wait') t.found = true
}

// An upload landed or failed (common/uploads.ts): its placeholder
// becomes the marker or an error text, in the box if it shows the
// session and in the draft; a send waiting for it goes now.
function settled(done: Settled): void {
	let shown = app.sessionId() === done.sessionId
	if (shown) app.rewrite((p) => uploads.swap(p, done.placeholder, done.text))
	let draft = drafts.text(done.sessionId)
	if (draft.includes(done.placeholder))
		drafts.edit(
			done.sessionId,
			draft.replace(done.placeholder, () => done.text),
		)
	if (shown && done.resume) app.send(done.resume.delivery)
}

// The reader is near the top: ask for the page before it, if any.
function older(): void {
	let id = app.sessionId()
	let command = id && backfill.next(app.state.older, id)
	if (command) connection.send(command)
}

function onState(state: LinkState): void {
	if (state.type !== 'connected') {
		queueEdit.disconnected()
		app.state.fresh.clear()
		app.changed()
	}
	if (restart.linkChanged(state)) return
	if (state.type === 'connected') {
		tabs.connected()
		push.visibility(app.state.shown)
		if (app.state.view.notice === offlineNotice) app.setNotice(undefined)
		else app.changed()
	}
}

// The message box now says `text`; stale replies may never reopen the menu.
// A pending host answer does not erase visible choices: the last answer can
// predict a longer prefix, and an unpredicted edit keeps its display.
function input(text: string): void {
	let st = app.state
	let previous = st.text
	st.text = text
	if (text !== previous) {
		st.suppressed = undefined
		if (st.menu?.explicit) st.menu = { ...st.menu, explicit: false }
		st.completedByTab = undefined
		let request = view.complete(st.view, text)
		if (!request || text.includes('\n')) {
			st.menu = undefined
			st.known = undefined
		} else {
			st.menu = completions.predict(text, st.known, st.menu)
			if (connection.connected()) connection.send(request)
		}
	}
	let id = app.sessionId()
	if (id) editPrompt.input(id, text)
	app.changed()
}

// Replaces the box's text programmatically (history recall, edit cancel,
// post-send draft restore) without triggering live autocomplete. Updating
// state before `write` ensures any synchronous DOM input event fired by
// editor.write sees unchanged text and does not reopen completions.
function replaceText(text: string, write?: () => void): void {
	let st = app.state
	st.text = text
	st.suppressed = text
	st.menu = undefined
	st.known = undefined
	st.completedByTab = undefined
	write?.()
	let id = app.sessionId()
	if (id) editPrompt.input(id, text)
	app.changed()
}

// A group keeps the menu open on what it holds.
function choose(index: number): void {
	let st = app.state
	let item = st.menu?.choices[index]
	if (!item) return
	st.menu = undefined
	if (!item.group) st.known = undefined
	app.rewrite(() => ({ text: item.value, cursor: item.value.length }), false, !!item.group)
	if (!item.group) st.suppressed = item.value
	app.changed()
}

// Also suppress an in-flight answer when the popup has not appeared yet.
function dismissMenu(): void {
	let st = app.state
	st.suppressed = st.text
	st.menu = undefined
	st.known = undefined
	st.completedByTab = undefined
	app.changed()
}

function menuKey(key: 'up' | 'down' | 'escape' | 'enter'): boolean {
	let menu = app.state.menu
	if (!menu) return false
	if (key === 'enter') {
		if (!completions.chooses(app.state.text, menu)) return false
		app.choose(menu.selected)
	} else if (key === 'escape') app.dismissMenu()
	else {
		app.state.menu = completions.step(menu, key === 'up' ? -1 : 1)
		app.changed()
	}
	return true
}

// Open question: a text field typed into, a field focused, an option
// clicked (on a one-field form that answers), the form submitted.
function formInput(index: number, value: string): void {
	let form = app.state.view.form
	if (form) app.setView({ ...app.state.view, form: forms.set(form, index, value) })
}

function formFocus(index: number): void {
	let form = app.state.view.form
	if (form && form.focus !== index) app.setView({ ...app.state.view, form: forms.focusOn(form, index) })
}

function pick(index: number, option: string): void {
	let form = app.state.view.form
	if (!form) return
	form = forms.set(form, index, option)
	app.setView({ ...app.state.view, form })
	if (form.form.fields.length === 1) app.sendForm({ type: 'submit', answers: forms.answers(form) })
}

function sendForm(action: FormAction): void {
	let { form, transcript } = app.state.view
	if (form && transcript) app.sendNow(forms.command(transcript.meta.id, form, action))
}

// The model picker: a key (Enter picks, Escape closes), a click on an
// item, the search box typed into.
function modalKey(k: Key): void {
	if (app.state.view.modal?.find) return find.key(k)
	let { state, command } = view.modalKey(app.state.view, k)
	if (command && app.state.view.modal?.restart?.scope === 'both') restart.mark()
	app.setView(state)
	if (command) app.sendNow(command)
}

function modalPick(index: number): void {
	let tap = view.modalTap(app.state.view, index)
	if (!tap) return
	app.state.view = tap.state
	app.modalKey(tap.key)
}
// A tap on a recent model's button: picks it like its row in the list.
function modalRecent(id: string): void {
	let st = app.state.view
	if (!st.modal?.tree) return
	app.state.view = { ...st, modal: picker.reveal(st.modal, id, st.models ?? [], st.names) }
	app.modalKey({ key: 'enter' })
}
// Sends what the box holds (Enter, or the Send button) as `delivery`
// says (task csn); a command runs at once.
function send(delivery: Delivery = 'steer'): void {
	diagnostics.record('send', delivery)
	diagnostics.report()
	let st = app.state,
		id = app.sessionId()
	if (st.view.editing?.queueEdit || (id && queueEdit.current(id)?.active)) {
		diagnostics.record('outcome', 'queue-edit')
		queuedPrompt.save()
		return
	}
	if (view.commandDraft(st.text) && delivery === 'queue') delivery = 'steer'
	if (id && uploads.pending(id)) {
		diagnostics.record('outcome', 'upload')
		uploads.wait(id, delivery)
		return app.setNotice('sending once the upload is done')
	}
	if (restart.typed(st.text) || folds.typed(st.text)) {
		diagnostics.record('outcome', 'client-command')
		return app.input('')
	}
	let { command, notice, keep } = view.submit(st.view, st.text, delivery)
	let c = command as
		| { type: string; sessionId: string; text?: string; delivery?: Delivery; amend?: boolean; edits?: string }
		| undefined
	// A prompt shows at once and waits, pending, for the host.
	// An edit's text is not the draft: the draft stays.
	if (c?.type === 'submit') drafts.submit(c.sessionId, c.text!, st.view.editing ? { ...c, aside: true } : c)
	else if (c) connection.send(c)
	diagnostics.record(
		'outcome',
		c?.type === 'submit' ? (st.view.editing ? 'edited' : 'submitted') : c ? 'command' : keep ? 'refused' : 'empty',
	)
	if (!keep) {
		editPrompt.finish(st.view.editing, st.text)
		// A recalled entry or an edit was sent: the user's own text comes back.
		let back = (c?.type === 'submit' && recall.stop(c.sessionId)) || st.view.editing
		st.view = { ...st.view, editing: undefined }
		app.replaceText(back && id ? drafts.text(id) : '')
	}
	app.setNotice(notice)
}

// Connects with backoff, refreshing tabs and the shown snapshot; follows Back/Forward.
function start(): void {
	drafts.store = app.store
	let scheme = location.protocol === 'https:' ? 'wss' : 'ws'
	link.start({
		dial: () =>
			new WebSocket(`${scheme}://${location.host}/ws?v=${document.documentElement.dataset.version}&updates=manual`),
		reload: () => location.reload(),
		authorized: () => app.authorized(),
		onEvent: (e) =>
			diagnostics.apply(
				e,
				() => app.onEvent(e),
				e.type === 'snapshot' ? app.state.tabs.findIndex((t) => t.id === e.sessionId) + 1 : 0,
				e.type === 'snapshot' && app.state.shown === e.sessionId,
			),
		onMessage: diagnostics.enabled()
			? (ms, bytes, e) =>
					diagnostics.load(
						'parsed',
						performance.now() - ms,
						e.type === 'snapshot' ? app.state.tabs.findIndex((t) => t.id === e.sessionId) + 1 : 0,
						bytes,
					)
			: undefined,
		onState: (s) => {
			diagnostics.record('connection', s.type)
			diagnostics.report()
			app.onState(s)
		},
	})
	addEventListener('popstate', () => tabs.onPopState())
	addEventListener('hashchange', () => app.aim())
	app.aim()
	void push.start().catch(() => {})
	let visible = () => {
		push.visibility(app.state.shown)
		if (document.visibilityState === 'visible' && document.hasFocus()) tabs.seen(true)
	}
	addEventListener('focus', visible)
	addEventListener('blur', visible)
	document.addEventListener('visibilitychange', visible)
	setInterval(() => document.visibilityState === 'visible' && push.visibility(app.state.shown), 20_000) // heartbeat (notify.present)
	wake.start()
}

async function login(code: string): Promise<string | undefined> {
	let body = new FormData()
	body.set('code', code)
	let res = await fetch('/login', { method: 'POST', body })
	if (res.ok) return undefined
	if (res.status === 401) return 'wrong or expired code'
	return res.status === 429 ? 'too many wrong codes; try again in a minute' : `login failed (${res.status})`
}

function reset(): void {
	if (app.state.view.modal?.find) find.close()
	find.state = { filters: [...find.state.filters] }
	if (app.state.timer) clearTimeout(app.state.timer)
	wake.stop()
	wake.state.hidden = false
	app.state = createState()
	recall.reset()
	queueEdit.disconnected()
	uploads.reset()
}

export const app = {
	state: createState(),
	// Called after every change; main.tsx redraws from app.state.
	changed: (): void => {},
	sessionId,
	fresh,
	pending,
	notice,
	choose,
	menuKey,
	dismissMenu,
	setView,
	setNotice,
	sendNow,
	// Play's nudge (task yhn): a prompt sent as if typed.
	nudge: (id: string, text: string): void => (drafts.submit(id, text), app.changed()),
	onEvent,
	receiveView,
	settled,
	aim,
	seek,
	// Changes the box's text (and caret) by `change`; the Composer edits
	// the textarea in place instead.
	rewrite: (
		change: (p: { text: string; cursor: number; anchor?: number }) => { text: string },
		_focus = false,
		complete = true,
	): void => {
		let text = change({ text: app.state.text, cursor: app.state.text.length }).text
		if (complete) app.input(text)
		else app.replaceText(text)
	},
	older,
	onState,
	input,
	replaceText,
	formInput,
	formFocus,
	pick,
	submitForm: (): void => {
		let form = app.state.view.form
		if (form) app.sendForm({ type: 'submit', answers: forms.answers(form) })
	},
	sendForm,
	modalKey,
	modalPick,
	modalRecent,
	search: (text: string, edit = false): void => {
		if (app.state.view.modal?.find) find.input(text)
		else app.setView(view.search(app.state.view, text, edit))
	},
	send,
	store,
	start,
	// Whether the cookie is good; logging in sets it.
	authorized: async (): Promise<boolean> => (await fetch('/login')).status !== 401,
	// A failed image may mean the login is gone (revoked, or replaced by
	// another Hal's): then reload onto the gate instead of a broken image.
	imageFailed: (): void => void app.authorized().then((ok) => ok || location.reload()),
	login,
	reset,
}
