// Searches every session (/find) without stalling the host. Disk reads,
// ASON parsing and SQLite all run in a worker, so even one enormous
// history record cannot stall typing. Results are not stored.
import type { FindBatch, FindFilter, FindKind, FindPreview, FindResult } from '../common/find.ts'
import { diag } from './diag.ts'
import { history } from './history.ts'
import { paths } from './paths.ts'
import { sessions } from './sessions.ts'
import { tabs } from './tabs.ts'
import { warnings } from './warnings.ts'

type Listener = { channel: string; request: string; deliver: (batch: FindBatch | FindPreview) => void }

function init(): void {
	if (find.state.worker) return
	let worker = new Worker(new URL('./find-worker.ts', import.meta.url).href)
	find.state.worker = worker
	worker.onmessage = (event) => {
		let data = event.data
		if (worker !== find.state.worker) return
		if (data.indexError) {
			warnings.tell({ type: 'warning', text: `Find index: ${data.indexError}` })
			return
		}
		if (data.error) {
			find.fail(data.error)
			return
		}
		if (data.indexed) {
			find.indexed()
			return
		}
		for (let listener of find.state.listeners.values()) {
			if (listener.channel !== data.channel) continue
			if (data.preview) listener.deliver(data.preview)
			else if (data.batch && listener.request === data.batch.request) listener.deliver(data.batch)
		}
	}
	worker.onerror = (event) => {
		if (worker === find.state.worker) find.fail(event.message)
	}
	worker.postMessage({ type: 'init', home: paths.home() })
	// Observe durable appends without adding parsing/indexing to their path.
	find.state.undo = history.onAppend((id) => find.dirty(id))
}

// Session meta is a live-file proxy (nested proxies too): postMessage
// cannot clone it, and the throw would kill the host. Send plain data.
function plain<T>(meta: T): T {
	return meta === undefined ? meta : JSON.parse(JSON.stringify(meta))
}

function dirty(sessionId: string): void {
	find.state.dirty.add(sessionId)
	if (find.state.timer) return
	find.state.timer = setTimeout(() => {
		find.state.timer = undefined
		for (let id of find.state.dirty)
			find.state.worker?.postMessage({ type: 'dirty', sessionId: id, meta: plain(sessions.state.open.get(id)) })
		find.state.dirty.clear()
	}, 0)
}

// `scope`: the tab Find opened from (in:here); `limit`: how many rows to
// send. Repeating a request with a higher limit resends the kept ranking
// without searching again.
function search(
	owner: object,
	request: string,
	query: string,
	kinds: FindFilter[] | undefined,
	deliver: (batch: FindBatch) => void,
	scope: { here?: string; limit?: number } = {},
): void {
	find.init()
	let channel = find.state.listeners.get(owner)?.channel ?? String(++find.state.serial)
	find.state.listeners.set(owner, { channel, request, deliver: deliver as Listener['deliver'] })
	find.state.worker!.postMessage({
		type: 'search',
		channel,
		request,
		query,
		kinds,
		...scope,
		tabs: [...tabs.file().open],
		meta: [...sessions.state.open.values()].map(plain),
	})
}

// The selected row's neighborhood, for the owner's open search (task w17).
function preview(owner: object, c: { sessionId: string; blockId: string; kind: FindKind; query: string }): void {
	let listener = find.state.listeners.get(owner)
	if (listener) find.state.worker?.postMessage({ ...c, type: 'preview', channel: listener.channel })
}

function cancel(owner: object): void {
	let listener = find.state.listeners.get(owner)
	if (listener) find.state.worker?.postMessage({ type: 'cancel', channel: listener.channel })
	find.state.listeners.delete(owner)
}

// Each batch replaces the ranking so far; the last one before done is final.
function top(query: string, scope: { here?: string } = {}): Promise<FindResult[]> {
	return new Promise((resolve, reject) => {
		let owner = {},
			results: FindResult[] = []
		find.search(
			owner,
			crypto.randomUUID(),
			query,
			undefined,
			(batch) => {
				if (batch.error) {
					find.cancel(owner)
					reject(new Error(batch.error))
					return
				}
				if (!batch.done) results = batch.results
				else {
					find.cancel(owner)
					resolve(results.slice(0, 20))
				}
			},
			scope,
		)
	})
}

function fail(error: string): void {
	diag.log(`find: ${error}`)
	let listeners = [...find.state.listeners.values()]
	find.reset()
	for (let listener of listeners)
		listener.deliver({
			type: 'find-results',
			request: listener.request,
			tier: 'metadata',
			results: [],
			done: true,
			error,
		})
}

function reset(): void {
	find.state.worker?.terminate()
	find.state.worker = undefined
	find.state.undo?.()
	find.state.undo = undefined
	clearTimeout(find.state.timer)
	find.state.timer = undefined
	find.state.listeners.clear()
	find.state.dirty.clear()
}

export const find = {
	state: {
		worker: undefined as Worker | undefined,
		listeners: new Map<object, Listener>(),
		serial: 0,
		dirty: new Set<string>(),
		timer: undefined as ReturnType<typeof setTimeout> | undefined,
		undo: undefined as (() => void) | undefined,
	},
	init,
	dirty,
	search,
	preview,
	cancel,
	top,
	fail,
	reset,
	indexed: (): void => {},
}
