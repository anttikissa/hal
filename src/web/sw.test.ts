import { expect, test } from 'bun:test'

type FakeWindow = {
	url: string
	focused?: boolean
	visibilityState?: string
	focus?: () => Promise<void>
	navigate?: (url: string) => Promise<any>
}

async function loadWorker(windows: FakeWindow[]) {
	let handlers: Record<string, (event: any) => void> = {}
	let shown: any[] = []
	let opened: string[] = []
	let worker = {
		location: { origin: 'https://example.com' },
		addEventListener: (name: string, handler: (event: any) => void) => {
			handlers[name] = handler
		},
		registration: {
			showNotification: async (title: string, opts: any) => {
				shown.push({ title, opts })
			},
		},
		clients: {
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
	return { dispatch, shown, opened }
}

// Execute the actual worker as a worker would, with only the web APIs it uses.
test('push validates session ids strictly and rejects non-session paths and cross-origin values', async () => {
	let sw = await loadWorker([])

	await sw.dispatch('push', { data: { json: () => ({ id: '25-new', title: 'Session', body: 'done' }) } })
	expect(sw.shown[0]!.opts.body).toBe('done')
	expect(sw.shown[0]!.opts.data).toEqual({ id: '25-new', url: '/25-new' })

	await sw.dispatch('push', { data: { json: () => ({ id: '25-new', block: '42' }) } })
	let opts = sw.shown.at(-1)!.opts
	expect(opts.navigate).toBe('https://example.com/25-new#42')
	await sw.dispatch('notificationclick', { notification: { data: opts.data, close() {} } })
	expect(sw.opened).toEqual([opts.navigate])

	for (let bad of ['login', '25-NEW', '../secret', 'https://evil.example/25-new']) {
		await sw.dispatch('push', { data: { json: () => ({ id: bad }) } })
		expect(sw.shown.at(-1)!.opts.data).toEqual({ id: '', url: '/' })
	}
})

test('session tap focuses and navigates an existing Hal window, ignoring /login and /file and never skipping matching or /changes URLs', async () => {
	let actions: string[] = []
	let windows: FakeWindow[] = [
		{ url: 'https://example.com/login', focus: async () => void actions.push('focus-login') },
		{ url: 'https://example.com/file/report.txt', focus: async () => void actions.push('focus-file') },
		{
			url: 'https://example.com/10-old',
			focus: async () => void actions.push('focus-app'),
			navigate: async (url: string) => {
				actions.push(`nav:${url}`)
				return { url }
			},
		},
	]
	let sw = await loadWorker(windows)

	await sw.dispatch('notificationclick', {
		notification: { data: { id: '25-new', url: '/25-new' }, close: () => {} },
	})
	expect(actions).toEqual(['focus-app', 'nav:https://example.com/25-new'])
	expect(sw.opened).toEqual([])

	// Stale SPA client.url already matching the target still navigates.
	actions.length = 0
	windows[2]!.url = 'https://example.com/25-new'
	await sw.dispatch('notificationclick', {
		notification: { data: { id: '25-new', url: '/25-new' }, close: () => {} },
	})
	expect(actions).toEqual(['focus-app', 'nav:https://example.com/25-new'])

	// A window on /<id>/changes still navigates back to /<id>.
	actions.length = 0
	windows[2]!.url = 'https://example.com/25-new/changes'
	await sw.dispatch('notificationclick', {
		notification: { data: { id: '25-new', url: '/25-new' }, close: () => {} },
	})
	expect(actions).toEqual(['focus-app', 'nav:https://example.com/25-new'])

	// Old-format notifications carrying only data.url still route to the session.
	actions.length = 0
	await sw.dispatch('notificationclick', { notification: { data: { url: '/30-old' }, close: () => {} } })
	expect(actions).toEqual(['focus-app', 'nav:https://example.com/30-old'])
})

test('session tap handles rejected focus, null or rejected navigate, and missing app windows', async () => {
	let actions: string[] = []
	let windows: FakeWindow[] = [
		{
			url: 'https://example.com/10-old',
			focus: async () => {
				actions.push('focus-fail')
				throw new Error('not ready')
			},
			navigate: async (url: string) => {
				actions.push(`nav:${url}`)
				return {
					url,
					focus: async () => void actions.push('nav-focus'),
				}
			},
		},
	]
	let sw = await loadWorker(windows)
	await sw.dispatch('notificationclick', {
		notification: { data: { id: '25-new', url: '/25-new' }, close: () => {} },
	})
	expect(actions).toEqual(['focus-fail', 'nav:https://example.com/25-new', 'nav-focus'])
	expect(sw.opened).toEqual([])

	// navigate() resolving to null falls back to openWindow.
	windows[0] = {
		url: 'https://example.com/10-old',
		focus: async () => {},
		navigate: async () => null,
	}
	await sw.dispatch('notificationclick', {
		notification: { data: { id: '26-nul', url: '/26-nul' }, close: () => {} },
	})
	expect(sw.opened).toEqual(['https://example.com/26-nul'])

	// navigate() rejecting falls back to openWindow.
	sw.opened.length = 0
	windows[0] = {
		url: 'https://example.com/10-old',
		focus: async () => {},
		navigate: async () => {
			throw new Error('blocked')
		},
	}
	await sw.dispatch('notificationclick', {
		notification: { data: { id: '27-err', url: '/27-err' }, close: () => {} },
	})
	expect(sw.opened).toEqual(['https://example.com/27-err'])

	// Only /login open (no Hal app window): opens a new app window.
	sw.opened.length = 0
	windows.splice(0, windows.length, { url: 'https://example.com/login', focus: async () => {} })
	await sw.dispatch('notificationclick', {
		notification: { data: { id: '28-new', url: '/28-new' }, close: () => {} },
	})
	expect(sw.opened).toEqual(['https://example.com/28-new'])
})

test('test notifications focus an existing Hal window without navigating, or open / when none can be focused', async () => {
	let actions: string[] = []
	let windows: FakeWindow[] = [
		{ url: 'https://example.com/file/report.txt', focus: async () => void actions.push('focus-file') },
		{
			url: 'https://example.com/10-old',
			focus: async () => void actions.push('focus-app'),
			navigate: async (url: string) => void actions.push(`nav:${url}`),
		},
	]
	let sw = await loadWorker(windows)
	await sw.dispatch('notificationclick', { notification: { data: { id: '', url: '/' }, close: () => {} } })
	expect(actions).toEqual(['focus-app'])
	expect(sw.opened).toEqual([])

	// Failed focus falls back to openWindow('/').
	windows[1]!.focus = async () => {
		throw new Error('failed')
	}
	await sw.dispatch('notificationclick', { notification: { data: { id: '', url: '/' }, close: () => {} } })
	expect(sw.opened).toEqual(['https://example.com/'])

	// Only non-app windows open: opens '/' instead of focusing /file/...
	sw.opened.length = 0
	actions.length = 0
	windows.pop()
	await sw.dispatch('notificationclick', {
		notification: { data: { url: 'https://evil.example/25-new' }, close: () => {} },
	})
	expect(actions).toEqual([])
	expect(sw.opened).toEqual(['https://example.com/'])
})
