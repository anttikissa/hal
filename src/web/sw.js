// Installed Home Screen app push handler. Apple revokes permission for silent pushes.
const PENDING_CACHE = 'hal-notify'
const PENDING_KEY = '/__hal_pending_tab'
const ID = /^[\w-]+$/

function validId(value) {
	return typeof value === 'string' && ID.test(value) ? value : ''
}

function isAppPath(pathname) {
	return pathname === '/' || /^\/[\w-]+(\/changes)?$/.test(pathname)
}

function sessionFromUrl(url) {
	let parsed = new URL(url, self.location.origin)
	if (parsed.origin !== self.location.origin) return ''
	return validId(parsed.pathname.slice(1).replace(/\/changes$/, ''))
}

async function savePending(id) {
	if (!self.caches) return
	let cache = await self.caches.open(PENDING_CACHE)
	if (!id) return cache.delete(PENDING_KEY)
	await cache.put(
		PENDING_KEY,
		new Response(JSON.stringify({ id, at: Date.now() }), {
			headers: { 'content-type': 'application/json' },
		}),
	)
}

function askClient(client, id, timeoutMs = 500) {
	if (typeof client.postMessage !== 'function') return Promise.resolve(false)
	if (typeof MessageChannel === 'undefined') {
		client.postMessage({ type: 'open-tab', id })
		return Promise.resolve(false)
	}
	return new Promise((resolve) => {
		let channel = new MessageChannel()
		let timer = setTimeout(() => {
			channel.port1.onmessage = null
			resolve(false)
		}, timeoutMs)
		channel.port1.onmessage = () => {
			clearTimeout(timer)
			resolve(true)
		}
		try {
			client.postMessage({ type: 'open-tab', id }, [channel.port2])
		} catch {
			clearTimeout(timer)
			resolve(false)
		}
	})
}

self.addEventListener('install', () => {
	if (typeof self.skipWaiting === 'function') self.skipWaiting()
})

self.addEventListener('activate', (event) => {
	if (typeof self.clients?.claim === 'function') event.waitUntil(self.clients.claim())
})

self.addEventListener('push', (event) => {
	let data = {}
	try {
		data = event.data?.json() ?? {}
	} catch {}
	let id = validId(data.id)
	let title = typeof data.title === 'string' ? data.title : 'Hal'
	let body = typeof data.body === 'string' ? data.body : 'Needs attention'
	event.waitUntil(
		self.registration.showNotification(title, {
			body,
			icon: '/icon-192.png',
			badge: '/icon-192.png',
			data: { id, url: id ? `/${id}` : '/' },
		}),
	)
})

self.addEventListener('notificationclick', (event) => {
	event.notification.close()
	let id = validId(event.notification.data?.id) || sessionFromUrl(event.notification.data?.url || '/')
	let target = new URL(id ? `/${id}` : '/', self.location.origin).href
	event.waitUntil(
		(async () => {
			let windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
			let own = windows.filter((client) => new URL(client.url, self.location.origin).origin === self.location.origin)
			let appWindows = own.filter((client) => isAppPath(new URL(client.url, self.location.origin).pathname))
			if (!id) {
				await savePending('')
				let any = appWindows[0] ?? own[0]
				if (any) return any.focus?.().catch(() => {})
				return self.clients.openWindow(target)
			}
			let client =
				appWindows.find((w) => sessionFromUrl(w.url) === id) ??
				appWindows.find((w) => w.focused) ??
				appWindows.find((w) => w.visibilityState === 'visible') ??
				appWindows[0]
			await savePending(id)
			if (client) {
				await client.focus?.().catch(() => {})
				let handled = await askClient(client, id)
				if (!handled && new URL(client.url, self.location.origin).pathname !== `/${id}`) {
					if (typeof client.navigate === 'function')
						await client.navigate(target).catch(() => self.clients.openWindow(target))
					else await self.clients.openWindow(target)
				}
				return
			}
			return self.clients.openWindow(target)
		})(),
	)
})
