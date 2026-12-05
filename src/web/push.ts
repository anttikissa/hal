/// <reference lib="dom" />
// Web push notifications for this device. Permission is requested only
// on a real tap, never on page load.
import { createSignal } from 'solid-js'
import { connection } from '../common/connection.ts'
import type { Event, Tab } from '../common/protocol.ts'
import type { NoticeEntry } from '../common/notices.ts'
import { session } from '../common/session.ts'
import { tabs } from './tabs.ts'

function supported(): boolean {
	return (
		typeof navigator !== 'undefined' &&
		'serviceWorker' in navigator &&
		'PushManager' in window &&
		'Notification' in window &&
		location.protocol === 'https:'
	)
}

function key(): Uint8Array<ArrayBuffer> | undefined {
	let text = document.getElementById('push-key')?.textContent
	let encoded: unknown
	try {
		encoded = JSON.parse(text ?? 'null')
	} catch {
		return undefined
	}
	if (typeof encoded !== 'string') return undefined
	let raw = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'))
	return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

const state: { registration?: ServiceWorkerRegistration; subscription?: PushSubscription | null } = {}

// A readable name for this device, for the device list.
function device(): string {
	let ua = navigator.userAgent
	let os = /iPhone/.test(ua)
		? 'iPhone'
		: /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
			? 'iPad'
			: /Android/.test(ua)
				? 'Android'
				: /Mac OS/.test(ua)
					? 'Mac'
					: /Windows/.test(ua)
						? 'Windows'
						: /Linux/.test(ua)
							? 'Linux'
							: 'Device'
	let app = matchMedia('(display-mode: standalone)').matches
		? 'Home Screen app'
		: /Edg\//.test(ua)
			? 'Edge'
			: /Firefox\//.test(ua)
				? 'Firefox'
				: /Chrome\//.test(ua)
					? 'Chrome'
					: /Safari\//.test(ua)
						? 'Safari'
						: 'browser'
	return `${os} · ${app}`
}

function send(subscription: PushSubscription): void {
	let json = subscription.toJSON()
	if (json.endpoint && json.keys?.p256dh && json.keys.auth)
		connection.send({
			type: 'push-subscribe',
			subscription: { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } },
			device: push.device(),
		})
}

type Devices = Extract<Event, { type: 'push-devices' }>
const [devices, setDevices] = createSignal<Devices>({ type: 'push-devices', devices: [] })
const [mine, setMine] = createSignal<string | undefined>()
const [ready, setReady] = createSignal(false)
const [failed, setFailed] = createSignal<string | undefined>()
// Notification history (task py), fetched while the dialog is open.
const [history, setHistory] = createSignal<NoticeEntry[] | undefined>()
let watching = false

// Asks for the history now (`open`) and after each notice while open.
function watchHistory(open: boolean): void {
	watching = open
	if (open) connection.send({ type: 'notice-history' })
}

// The host's replies to push and history commands; true if handled.
function onEvent(event: Event): boolean {
	if (event.type === 'push-devices') setDevices(event)
	else if (event.type === 'notice-history') setHistory(event.entries)
	else return false
	return true
}

function noticed(): void {
	if (watching) connection.send({ type: 'notice-history' })
}

// This device: unsupported (not an HTTPS Home Screen app), blocked in Settings, on or off.
// On only while the host lists this device's endpoint.
function status(): 'unsupported' | 'blocked' | 'on' | 'off' {
	if (!push.supported() || !push.key() || !ready()) return 'unsupported'
	if (Notification.permission === 'denied') return 'blocked'
	let endpoint = mine()
	return endpoint && devices().devices.some((d) => d.endpoint === endpoint) ? 'on' : 'off'
}

// Why push is unavailable here, for the dialog.
function problem(): string | undefined {
	if (!push.supported()) return location.protocol !== 'https:' ? 'page is not HTTPS' : 'this browser has no Push API'
	if (!push.key()) return 'the host sent no push key'
	if (!ready()) return failed() ?? 'the service worker is still starting'
	return undefined
}

async function disable(): Promise<void> {
	let subscription = push.state.subscription
	push.state.subscription = null
	setMine(undefined)
	if (!subscription) return
	connection.send({ type: 'push', action: 'remove', endpoint: subscription.endpoint })
	await subscription.unsubscribe()
}

function remove(endpoint: string): void {
	if (endpoint === mine()) return void push.disable()
	connection.send({ type: 'push', action: 'remove', endpoint })
}

function test(): void {
	let endpoint = mine()
	if (endpoint) connection.send({ type: 'push', action: 'test', endpoint })
}

async function enable(): Promise<void> {
	let publicKey = push.key()
	let ready = push.state.registration
	if (!push.supported() || !publicKey || !ready) throw new Error('push needs an HTTPS home-screen app')
	// subscribe() is invoked synchronously by the tap, before any await:
	// iOS requires the subscription prompt to be user-initiated.
	let subscription =
		push.state.subscription ??
		(await ready.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey }))
	push.state.subscription = subscription
	setMine(subscription.endpoint)
	push.send(subscription)
}

const pendingCache = 'hal-notify'
const pendingKey = '/__hal_pending_tab'
const pendingMaxMs = 30_000

let listening = false

// Reads and clears a session id stashed by sw.js on notification tap,
// so iOS cold starts (start_url /) and woken PWAs still open the right tab.
async function takePending(): Promise<string | undefined> {
	if (typeof caches === 'undefined') return undefined
	try {
		let cache = await caches.open(pendingCache)
		let res = await cache.match(pendingKey)
		if (!res) return undefined
		await cache.delete(pendingKey)
		let data = (await res.json()) as { id?: unknown; at?: unknown }
		if (typeof data.id !== 'string' || !session.isId(data.id)) return undefined
		if (typeof data.at !== 'number' || Date.now() - data.at > pendingMaxMs) return undefined
		return data.id
	} catch {
		return undefined
	}
}

async function checkPending(): Promise<void> {
	let id = await push.takePending()
	if (id) tabs.open(id)
}

function listen(): void {
	if (listening || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
	listening = true
	navigator.serviceWorker.addEventListener('message', (event) => {
		let id = event.data?.type === 'open-tab' && typeof event.data.id === 'string' ? event.data.id : undefined
		if (!id || !session.isId(id)) return
		void push.takePending()
		tabs.open(id)
		event.ports?.[0]?.postMessage('ok')
	})
	let wake = () => {
		if (document.visibilityState === 'visible') void push.checkPending()
	}
	addEventListener('focus', wake)
	document.addEventListener('visibilitychange', wake)
}

async function start(): Promise<void> {
	if (!push.supported()) return
	push.listen()
	void push.checkPending()
	let registration: ServiceWorkerRegistration
	try {
		registration = await navigator.serviceWorker.register('/sw.js')
	} catch (e: any) {
		setFailed(`service worker failed: ${e?.message ?? e}`)
		return
	}
	push.state.registration = registration
	setReady(true)
	// A lost subscription must not hide the Turn on button.
	let subscription = await registration.pushManager.getSubscription().catch(() => null)
	push.state.subscription = subscription
	setMine(subscription?.endpoint)
	if (subscription) push.send(subscription) // reconnect a persisted subscription
}

function visibility(id?: string): void {
	if (typeof document === 'undefined' || !connection.connected() || !id) return
	connection.send({
		type: 'visibility',
		sessionId: id,
		visible: document.visibilityState === 'visible' && document.hasFocus(),
	})
}

function badge(tabs: Tab[]): void {
	if (typeof navigator === 'undefined' || !('setAppBadge' in navigator)) return
	let count = tabs.filter((tab) => tab.attention).length
	void (count ? navigator.setAppBadge(count) : navigator.clearAppBadge()).catch(() => {})
}

export const push = {
	onEvent,
	history,
	watchHistory,
	noticed,
	state,
	supported,
	key,
	device,
	send,
	devices,
	setDevices,
	mine,
	status,
	problem,
	enable,
	disable,
	remove,
	test,
	takePending,
	checkPending,
	listen,
	start,
	visibility,
	badge,
}
