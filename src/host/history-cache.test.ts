// Which sessions' histories stay in memory (history-cache.ts).
import { afterEach, expect, test } from 'bun:test'
import { historyCache } from './history-cache.ts'
import { history } from './history.ts'
import { newSession, useHistory } from './history-fixture.test.ts'

useHistory()
const { idleMs, maxBytes } = historyCache
afterEach(() => {
	Object.assign(historyCache, { idleMs, maxBytes })
	history.state.running.clear()
})

function loaded(): string {
	let id = newSession()
	history.submit(id, 'hello')
	history.readSync(id)
	return id
}

test('an idle history leaves memory, a running one stays, and reading it again loads it all', () => {
	let idle = loaded()
	let running = loaded()
	history.state.running.set(running, {} as never)
	for (let c of history.state.cache.values()) c.used -= idleMs
	historyCache.trim()
	expect([...history.state.cache.keys()]).toEqual([running])
	history.submit(idle, 'again')
	expect(history.readSync(idle)).toHaveLength(2)
})

test('above the size cap the least recently used history leaves first', () => {
	let [a, b, c] = [loaded(), loaded(), loaded()]
	history.readSync(a!)
	historyCache.maxBytes = history.state.cache.get(a!)!.size * 2
	historyCache.trim()
	expect([...history.state.cache.keys()]).toEqual([c!, a!])
	historyCache.maxBytes = 0
	expect(history.readSync(b!)).toHaveLength(1)
	expect([...history.state.cache.keys()]).toEqual([b!])
})
