// Installed Home Screen app push handler. Apple revokes permission for silent pushes.
const ID = /^\d+-[a-z]{3}$/

function validId(value) {
	return typeof value === 'string' && ID.test(value) ? value : ''
}

function sameOriginUrl(url) {
	if (typeof url !== 'string') return null
	try {
		let parsed = new URL(url, self.location.origin)
		return parsed.origin === self.location.origin ? parsed : null
	} catch {
		return null
	}
}

function isAppPath(pathname) {
	if (pathname === '/') return true
	return ID.test(pathname.slice(1).replace(/\/changes$/, ''))
}

function sessionFromUrl(url) {
	let parsed = sameOriginUrl(url)
	return parsed ? validId(parsed.pathname.slice(1).replace(/\/changes$/, '')) : ''
}

function pickWindow(windows) {
	return (
		windows.find((client) => client.focused) ??
		windows.find((client) => client.visibilityState === 'visible') ??
		windows[0]
	)
}

self.addEventListener('push', (event) => {
	let data = {}
	try {
		data = event.data?.json() ?? {}
	} catch {}
	let id = validId(data.id)
	let block = typeof data.block === 'string' && /^\d+$/.test(data.block) ? data.block : ''
	let url = id ? `/${id}${block ? `#${block}` : ''}` : '/'
	let title = typeof data.title === 'string' ? data.title : 'Hal'
	let body = typeof data.body === 'string' ? data.body : 'Needs attention'
	event.waitUntil(
		self.registration.showNotification(title, {
			body,
			icon: '/icon-192.png',
			badge: '/icon-192.png',
			...(id ? { navigate: new URL(url, self.location.origin).href } : {}),
			data: { id, url },
		}),
	)
})

self.addEventListener('notificationclick', (event) => {
	event.notification.close()
	let id = validId(event.notification.data?.id) || sessionFromUrl(event.notification.data?.url)
	let target = new URL(id ? `/${id}` : '/', self.location.origin).href
	let saved = sameOriginUrl(event.notification.data?.url)
	if (id && saved?.pathname === `/${id}` && /^#\d+$/.test(saved.hash)) target += saved.hash
	event.waitUntil(
		(async () => {
			let windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
			let appWindows = windows.filter((client) => {
				let parsed = sameOriginUrl(client.url)
				return parsed !== null && isAppPath(parsed.pathname)
			})
			let client = pickWindow(appWindows)
			if (!id) {
				if (client && typeof client.focus === 'function') {
					try {
						await client.focus()
						return
					} catch {}
				}
				return self.clients.openWindow(target)
			}
			if (client) {
				let focused = false
				let focus =
					typeof client.focus === 'function'
						? client.focus().then(
								() => {
									focused = true
								},
								() => {},
							)
						: Promise.resolve()
				if (typeof client.navigate === 'function') {
					try {
						let navigated = await client.navigate(target)
						if (navigated) {
							await focus
							if (!focused && typeof navigated.focus === 'function') await navigated.focus().catch(() => {})
							return navigated
						}
					} catch {}
				}
			}
			return self.clients.openWindow(target)
		})(),
	)
})
