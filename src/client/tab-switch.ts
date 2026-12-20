// Tab switching in the terminal client: the host's tabs as they
// arrive, showing one (following its session, no longer the old one's;
// each keeps its client state meanwhile) and the tab keys. The state
// lives in app.state (tabs, focus, asked, hidden).

import { backfill } from '../common/backfill.ts'
import { follow } from '../common/follow.ts'
import { ansi } from './ansi.ts'
import { tabBar } from './tab-bar.ts'
import { markdown } from '../common/markdown.ts'
import { connection } from '../common/connection.ts'
import { queueEdit } from '../common/queue-edit.ts'
import { queuedPrompt } from './queue-edit.ts'
import { drafts } from '../common/drafts.ts'
import { prompt } from '../common/prompt.ts'
import type { Event, Tab } from '../common/protocol.ts'
import { transcriptLive } from '../common/transcript-live.ts'
import { recall } from '../common/recall.ts'
import { app, type AppState } from './app.ts'
import { appModals } from './app-modals.ts'
import type { KeyEvent } from './keys.ts'
import { tabKeys } from '../common/tab-keys.ts'
import { tabFocus, type Focus } from '../common/tab-focus.ts'

// What each tab keeps while another is shown.
export type TabView = Pick<AppState, 'transcript' | 'prompt' | 'notice' | 'form' | 'editing'>
const tabFields = ['transcript', 'prompt', 'notice', 'form', 'editing'] as const

// A hidden tab's live events update its cache without repainting the UI.
function hiddenEvent(event: Event): void {
	let st = app.state
	if (!('sessionId' in event) || !event.sessionId) return
	if (st.background.has(event.sessionId)) {
		if (event.type === 'snapshot') backfill.onSnapshot(st.older, event)
		let kept = st.hidden.get(event.sessionId) ?? { prompt: prompt.empty() }
		kept.transcript = transcriptLive.fold(kept.transcript, event)
		// An edit in progress keeps its text (task dg).
		if (event.type === 'snapshot' && kept.transcript && !kept.editing)
			kept.prompt = { text: drafts.text(event.sessionId), cursor: drafts.text(event.sessionId).length }
		queuedPrompt.sync(kept, event)
		st.hidden.set(event.sessionId, kept)
	}
	if (st.loading === event.sessionId && (event.type === 'snapshot' || event.type === 'rejected')) {
		delete st.loading
		tabSwitch.backgroundStep()
	}
}

// After the focused snapshot has painted, follow the tabs it may show
// next (common/follow.ts), one open per event-loop slice upon the
// previous snapshot, and close the others unless busy.
function backgroundStep(): void {
	let st = app.state
	let shown = st.focus.tab
	if (!st.painted || st.loading || st.timer || !connection.connected() || shown === undefined) return
	let ids = st.tabs.map((tab) => tab.id)
	let page = tabBar.page(st.tabs, ids.indexOf(shown), ansi.inner(app.cols()) - 6)
	let wanted = follow.wanted(ids, shown, page)
	for (let id of st.background) {
		let kept = st.hidden.get(id)
		if (id === shown || wanted.includes(id) || follow.busy(id) || kept?.editing || kept?.form) continue
		st.background.delete(id)
		st.hidden.delete(id)
		st.older.delete(id)
		app.send({ type: 'close', sessionId: id })
	}
	let id = wanted.find((id) => !st.background.has(id))
	if (!id) return
	st.timer = setTimeout(() => {
		delete st.timer
		if (!st.tabs.some((tab) => tab.id === id) || st.focus.tab === id) return tabSwitch.backgroundStep()
		st.background.add(id)
		st.loading = id
		app.send({ type: 'open', sessionId: id })
	}, 0)
}

function focusedTab(): Tab | undefined {
	return app.state.tabs.find((t) => t.id === app.state.focus.tab)
}

// The host's tabs changed, or named the tab this client asked for.
function onTabs(list: Tab[]): void {
	let st = app.state
	let old = st.tabs.map((t) => t.id)
	let ids = list.map((t) => t.id)
	st.tabs = list
	for (let id of ids) markdown.state.sessions.add(id)
	let asked = st.asked
	if (asked !== undefined && ids.includes(asked)) delete st.asked
	for (let id of st.hidden.keys())
		if (!ids.includes(id)) {
			st.hidden.delete(id)
			st.background.delete(id)
			app.send({ type: 'close', sessionId: id })
		}
	tabSwitch.focusOn(tabFocus.focus(old, ids, st.focus, asked))
	app.show()
	tabSwitch.backgroundStep()
}

// Shows `focus`: the tab left keeps its client state and is no longer
// followed, the tab shown is followed and its state comes back. A modal
// closes. A tab shown that wants attention is told seen.
function focusOn(focus: Focus): void {
	let st = app.state
	let from = st.focus.tab
	st.focus = focus
	if (focus.tab !== from) {
		// Typed before any tab was shown: it joins the draft.
		let early = from === undefined ? st.prompt.text : ''
		if (from !== undefined) {
			if (st.tabs.some((tab) => tab.id === from)) {
				let kept = {} as TabView
				for (let f of tabFields) if (st[f] !== undefined) Object.assign(kept, { [f]: st[f] })
				st.hidden.set(from, kept)
			} else {
				st.background.delete(from)
				app.send({ type: 'close', sessionId: from })
			}
		}
		for (let f of tabFields) delete st[f]
		let back = focus.tab === undefined ? undefined : st.hidden.get(focus.tab)
		Object.assign(st, { prompt: prompt.empty() }, back)
		appModals.close()
		delete st.choices
		if (focus.tab !== undefined) {
			st.hidden.delete(focus.tab)
			if (!back) drafts.join(focus.tab, early)
			// Cached editor text can lag draft events received while hidden (qhz).
			// An edit in progress keeps its text (task dg).
			if (!st.editing || st.editing.queueEdit)
				app.setPrompt(
					queueEdit.editing(focus.tab)
						? queueEdit.text(focus.tab)
						: (recall.shown(focus.tab) ?? drafts.text(focus.tab)),
				)
			if (!st.background.has(focus.tab)) {
				st.background.add(focus.tab)
				app.send({ type: 'open', sessionId: focus.tab })
			} else if (back?.transcript && !st.older.get(focus.tab)?.asked) {
				let command = st.older.get(focus.tab)?.older !== undefined && backfill.next(st.older, focus.tab)
				if (command) setTimeout(app.send, 0, command)
			}
		}
	}
	queuedPrompt.sync(st)
	let tab = tabSwitch.focusedTab()
	if (tab) app.focused(tab)
	tabSwitch.watch()
	tabSwitch.seen(tab)
	tabSwitch.backgroundStep()
}

// Tells the host which tab this terminal watches (task qm): the one
// shown, unless the window reported losing focus; a terminal that never
// reports focus watches whenever it shows a tab. Sent on change only.
function watch(): void {
	let st = app.state,
		tab = st.focus.tab
	let now = tab === undefined ? undefined : `${tab} ${!st.away}`
	if (now === undefined || now === st.watching) return
	st.watching = now
	app.send({ type: 'visibility', sessionId: tab, visible: !st.away })
	delete st.seen
	if (!st.away) tabSwitch.seen(tabSwitch.focusedTab())
}

// Asks the host once to clear the shown tab's mark. A mark the host keeps
// (an asked turn, /unread) would otherwise draw a request per tab list.
function seen(tab: Tab | undefined): void {
	let st = app.state
	if (!tab?.attention) return void delete st.seen
	if (st.seen === tab.id) return
	st.seen = tab.id
	app.send({ type: 'tab-seen', sessionId: tab.id })
}

// Tab keys: next, previous, go to 1-10. True if handled.
function tabKey(k: KeyEvent): boolean {
	let tab = tabSwitch.focusedTab()
	let r =
		tab &&
		tabKeys.key(
			k,
			tab.id,
			app.state.tabs.map((t) => t.id),
		)
	if (!r) return false
	if (r.focus !== undefined && r.focus !== tab!.id) tabSwitch.focusOn({ tab: r.focus })
	return true
}

export const tabSwitch = { focusedTab, onTabs, focusOn, tabKey, hiddenEvent, backgroundStep, watch, seen }
