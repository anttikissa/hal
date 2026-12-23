// Bounds the memory that open sessions' histories take. A history read in
// full stays in memory for the next read, but reading every open tab once
// (INSPECT over all of them) used to hold gigabytes until the tabs closed.
// Dropping one costs only its next full read, about 0.5 s for 25 MB.
import type { HistoryRecord } from '../common/replay.ts'
import { history } from './history.ts'
import { pages } from './pages.ts'
import { sessions } from './sessions.ts'

export type Cached = { size: number; records: HistoryRecord[]; used: number }

// Keeps the open session's records as the most recently used.
function keep(id: string, size: number, records: HistoryRecord[]): void {
	if (!sessions.state.open.has(id)) return
	history.state.cache.delete(id)
	history.state.cache.set(id, { size, records, used: Date.now() })
	historyCache.trim(id)
}

// Drops closed sessions' histories, those unused for idleMs, and the least
// recently used above maxBytes. A running turn reads its history every
// round, so its session stays, as does `current`, the one just read.
function trim(current?: string): void {
	let cache = history.state.cache
	let total = 0
	for (let c of cache.values()) total += c.size
	for (let [id, c] of cache) {
		let open = sessions.state.open.has(id)
		if (open && (id === current || history.state.running.has(id))) continue
		if (open && total <= historyCache.maxBytes && Date.now() - c.used < historyCache.idleMs) continue
		total -= c.size
		cache.delete(id)
		pages.state.rebased.delete(id)
	}
}

export const historyCache = {
	idleMs: 3_600_000,
	// File bytes; the records take about three times as much memory, so
	// this is about 200 MB.
	maxBytes: 64 * 1024 * 1024,
	keep,
	trim,
}
