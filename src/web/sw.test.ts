import { expect, test } from 'bun:test'

type FakeWindow = {
	url: string
	focused?: boolean
	visibilityState?: string
	focus?: () => Promise<void>
	navigate?: (url: string) => Promise<any>
	postMessage?: (data: any, transfer?: any[]) => void
}

async function loadWorker(windows: FakeWindow[]) {
	let handlers: Record<string, (event: any) => void> = {}
	let shown: any[] = []
	let opened: string[] = []
	let skipped = false
	let claimed = false
	let stored = new Map<string, Response>()
	let worker = {
		location: { origin: 'https://example.com' },
		addEventListener: (name: string, handler: (event: any) => void) => {
			handlers[name] = handler
		},
		skipWaiting: () => {
			skipped = true
		},
		caches: {
			open: async () => ({
				put: async (key: string, res: Response) => {
					stored.set(key, res)
				},
				match: async (key: string) => stored.get(key),
				delete: async (key: string) => stored.delete(key),
			}),
		},
		registration: {
			showNotification: async (title: string, opts: any) => {
				shown.push({ title, opts })
			},
		},
		clients: {
			claim: async () => {
				claimed = true
			},
			matchAll: async () => windows,
			openWindow: async (url: string) => {
				opened.push(url)
			},
		},
	}
	new Function('self', await Bun.file(`${import.meta.dir}/sw.js`).text())(worker)
	let dispatch = async (name: string, event: any) => {
		let pending: Promise<any> = Promise.resolve()
		handlers[name]!({
			...event,
			waitUntil: (promise: Promise<any>) => {
				pending = promise
			},
		})
		await pending
	}
	return {
		dispatch,
		shown,
		opened,
		stored,
		skipped: () => skipped,
		claimed: () => claimed,
	}
}

// Execute the actual worker as a worker would, with only the web APIs it uses.
test('a push displays a notification, claims on activate, and switches an open Hal window to its session', async () => {
	let actions: string[] = []
	let windows: FakeWindow[] = [
		{ url: 'https://example.com/file/report.txt', focus: async () => void actions.push('focus-file') },
		{
			url: 'https://example.com/10-old',
			focus: async () => void actions.push('focus-app'),
			postMessage: (msg: any, transfer?: any[]) => {
				actions.push(`msg:${msg.type}:${msg.id}`)
				transfer?.[0]?.postMessage('ok')
			},
			navigate: async (url: string) => void actions.push(`nav:${url}`),
		},
	]
	let sw = await loadWorker(windows)
	await sw.dispatch('install', {})
	await sw.dispatch('activate', {})
	expect(sw.skipped()).toBe(true)
	expect(sw.claimed()).toBe(true)

	await sw.dispatch('push', { data: { json: () => ({ id: '25-new', title: 'Session', body: 'done' }) } })
	expect(sw.shown).toHaveLength(1)
	expect(sw.shown[0]!.opts.body).toBe('done')
	expect(sw.shown[0]!.opts.data).toEqual({ id: '25-new', url: '/25-new' })

	await sw.dispatch('notificationclick', { notification: { data: sw.shown[0]!.opts.data, close: () => {} } })
	expect(actions).toEqual(['focus-app', 'msg:open-tab:25-new'])
	expect(sw.opened).toEqual([])
	let cached = await sw.stored.get('/__hal_pending_tab')?.json()
	expect(cached).toMatchObject({ id: '25-new' })

	// A payload cannot turn the notification into a cross-origin link.
	await sw.dispatch('push', { data: { json: () => ({ id: 'https://evil.example/' }) } })
	expect(sw.shown[1]!.opts.data).toEqual({ id: '', url: '/' })
})

test('clicking a notification falls back to navigate when the open page does not acknowledge, and cold start stashes pending', async () => {
	let actions: string[] = []
	let windows: FakeWindow[] = [
		{
			url: 'https://example.com/10-old',
			focus: async () => void actions.push('focus'),
			navigate: async (url: string) => void actions.push(`nav:${url}`),
		},
	]
	let sw = await loadWorker(windows)
	// Supports notifications from the previous worker that carried only data.url.
	await sw.dispatch('notificationclick', { notification: { data: { url: '/25-new' }, close: () => {} } })
	expect(actions).toEqual(['focus', 'nav:https://example.com/25-new'])
	expect(sw.opened).toEqual([])

	// Test notifications (no session id) focus Hal without navigating away from the current tab.
	actions.length = 0
	await sw.dispatch('notificationclick', { notification: { data: { id: '', url: '/' }, close: () => {} } })
	expect(actions).toEqual(['focus'])
	expect(sw.stored.has('/__hal_pending_tab')).toBe(false)

	// Cold start: no open Hal window opens the target URL and keeps the pending target cached.
	windows.length = 0
	await sw.dispatch('notificationclick', {
		notification: { data: { id: '30-cold', url: '/30-cold' }, close: () => {} },
	})
	expect(sw.opened).toEqual(['https://example.com/30-cold'])
	expect(await sw.stored.get('/__hal_pending_tab')?.json()).toMatchObject({ id: '30-cold' })
})
