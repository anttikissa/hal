/// <reference lib="dom" />
// Never hides a browser crash: catches uncaught errors, unhandled
// rejections, Solid render crashes, and unclean foreground process
// terminations (e.g. iOS WebKit reload after jetsam), showing full
// details in a classic Amiga Guru Meditation overlay.

const ALIVE_KEY = 'hal.alive'
const CHANNEL_NAME = 'hal-alive'

type Alive = {
	id: string
	state: 'visible' | 'hidden' | 'clean'
	at: number
	path: string
	version: string
}

export type CrashReport = {
	code: string
	kind: string
	message: string
	detail?: string
	at: number
	path: string
	version: string
}

const CODES: Record<string, string> = {
	'Uncaught error': '00000003.0000DEAD',
	'Unhandled rejection': '00000004.0000DEAD',
	'Render crash': '00000005.0000DEAD',
	'Browser process crash': '8000000B.0000DEAD',
}

function formatTime(ms: number): string {
	let d = new Date(ms)
	let p = (n: number) => String(n).padStart(2, '0')
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function readAlive(): Alive | undefined {
	try {
		let raw = sessionStorage.getItem(ALIVE_KEY)
		if (!raw) return undefined
		let parsed = JSON.parse(raw) as Partial<Alive>
		if (
			typeof parsed.id === 'string' &&
			(parsed.state === 'visible' || parsed.state === 'hidden' || parsed.state === 'clean') &&
			typeof parsed.at === 'number'
		) {
			return {
				id: parsed.id,
				state: parsed.state,
				at: parsed.at,
				path: typeof parsed.path === 'string' ? parsed.path : '/',
				version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
			}
		}
	} catch {}
	return undefined
}

let pageId = ''
let channel: BroadcastChannel | undefined

function writeAlive(state: Alive['state']): void {
	try {
		let entry: Alive = {
			id: pageId,
			state,
			at: Date.now(),
			path: location.pathname + location.search,
			version: document.documentElement.dataset.version ?? 'unknown',
		}
		sessionStorage.setItem(ALIVE_KEY, JSON.stringify(entry))
	} catch {}
}

function describeError(error: unknown): { message: string; detail?: string } {
	if (error instanceof Error) {
		let msg = error.message ? `${error.name}: ${error.message}` : error.name
		return { message: msg, detail: error.stack && error.stack !== msg ? error.stack : undefined }
	}
	if (typeof error === 'string') return { message: error || 'Unknown error' }
	try {
		return { message: JSON.stringify(error) ?? String(error) }
	} catch {
		return { message: String(error) }
	}
}

function isBenignResizeObserver(event: ErrorEvent): boolean {
	return event.error == null && typeof event.message === 'string' && event.message.startsWith('ResizeObserver loop')
}

function formatReportText(list: CrashReport[]): string {
	return list
		.map((r, i) => {
			let lines = [
				`[${i + 1}] ${r.kind} (Guru Meditation #${r.code})`,
				`Time: ${formatTime(r.at)}  Path: ${r.path}  Build: ${r.version}`,
				r.message,
			]
			if (r.detail) lines.push(r.detail)
			return lines.join('\n')
		})
		.join('\n\n')
}

let overlay: HTMLElement | undefined
let entries: CrashReport[] = []
let resetFn: (() => void) | undefined
let installed = false

function dismiss(): void {
	overlay?.remove()
	overlay = undefined
	resetFn = undefined
}

function renderOverlay(): void {
	if (typeof document === 'undefined' || !entries.length) return
	let latest = entries.at(-1)!
	if (!overlay || !overlay.isConnected) {
		overlay = document.createElement('section')
		overlay.className = 'GuruMeditation tab'
		overlay.setAttribute('role', 'alert')
		overlay.setAttribute('aria-live', 'assertive')
		overlay.setAttribute('aria-label', 'Software failure')
		document.body.append(overlay)
	}
	overlay.textContent = ''

	let frame = document.createElement('div')
	frame.className = 'guru-frame'

	let head = document.createElement('div')
	head.className = 'guru-head'
	let title = document.createElement('div')
	title.className = 'guru-title'
	title.textContent = 'Software Failure.  Press Reload to continue.'
	let med = document.createElement('div')
	med.className = 'guru-code'
	med.textContent = `Guru Meditation #${latest.code}`
	head.append(title, med)

	let body = document.createElement('pre')
	body.className = 'guru-log'
	body.textContent = formatReportText(entries)

	let actions = document.createElement('div')
	actions.className = 'guru-actions'

	let reloadBtn = document.createElement('button')
	reloadBtn.type = 'button'
	reloadBtn.className = 'guru-reload'
	reloadBtn.textContent = 'Reload'
	reloadBtn.addEventListener('click', () => {
		writeAlive('clean')
		location.reload()
	})
	actions.append(reloadBtn)

	if (resetFn) {
		let retryBtn = document.createElement('button')
		retryBtn.type = 'button'
		retryBtn.textContent = 'Retry'
		let fn = resetFn
		retryBtn.addEventListener('click', () => {
			dismiss()
			entries = []
			fn()
		})
		actions.append(retryBtn)
	}

	let copyBtn = document.createElement('button')
	copyBtn.type = 'button'
	copyBtn.textContent = 'Copy'
	copyBtn.addEventListener('click', () => {
		let text = formatReportText(entries)
		void navigator.clipboard?.writeText(text).then(
			() => {
				copyBtn.textContent = 'Copied'
				setTimeout(() => {
					if (copyBtn.isConnected) copyBtn.textContent = 'Copy'
				}, 1500)
			},
			() => {},
		)
	})
	actions.append(copyBtn)

	let dismissBtn = document.createElement('button')
	dismissBtn.type = 'button'
	dismissBtn.textContent = 'Dismiss'
	dismissBtn.addEventListener('click', () => {
		dismiss()
		entries = []
	})
	actions.append(dismissBtn)

	frame.append(head, body, actions)
	overlay.append(frame)
}

function show(kind: string, message: string, detail?: string, reset?: () => void): void {
	let report: CrashReport = {
		code: CODES[kind] ?? '000000FF.0000DEAD',
		kind,
		message,
		detail,
		at: Date.now(),
		path: typeof location !== 'undefined' ? location.pathname + location.search : '/',
		version: typeof document !== 'undefined' ? (document.documentElement.dataset.version ?? 'unknown') : 'unknown',
	}
	entries.push(report)
	if (entries.length > 10) entries.splice(0, entries.length - 10)
	if (reset) resetFn = reset
	renderOverlay()
}

function report(kind: string, error: unknown, reset?: () => void): void {
	let { message, detail } = describeError(error)
	show(kind, message, detail, reset)
}

// Confirm the previous foreground page is truly dead (not a Duplicate Tab
// whose source tab is still open and replies over BroadcastChannel).
function checkUncleanPrior(prior: Alive): void {
	let showCrash = () =>
		show(
			'Browser process crash',
			'The browser killed and reloaded this page while it was active.',
			`Previous active page: ${prior.path} at ${formatTime(prior.at)} (build ${prior.version})`,
		)
	if (!channel) return showCrash()
	let alive = false
	let onPong = (e: MessageEvent) => {
		if (e.data?.type === 'pong' && e.data?.id === prior.id) alive = true
	}
	channel.addEventListener('message', onPong)
	channel.postMessage({ type: 'ping', id: prior.id })
	setTimeout(() => {
		channel?.removeEventListener('message', onPong)
		if (!alive) showCrash()
	}, 150)
}

function init(): void {
	if (installed || typeof window === 'undefined' || typeof document === 'undefined') return
	installed = true
	pageId = crypto.randomUUID?.().slice(0, 8) ?? Math.random().toString(36).slice(2, 10)

	let prior = readAlive()
	writeAlive(document.visibilityState === 'visible' ? 'visible' : 'hidden')

	if (typeof BroadcastChannel !== 'undefined') {
		try {
			channel = new BroadcastChannel(CHANNEL_NAME)
			channel.addEventListener('message', (e) => {
				if (e.data?.type === 'ping' && e.data?.id === pageId) channel?.postMessage({ type: 'pong', id: pageId })
			})
		} catch {
			channel = undefined
		}
	}

	if (prior?.state === 'visible') checkUncleanPrior(prior)

	window.addEventListener('error', (event) => {
		if (isBenignResizeObserver(event)) return
		let info = event.error ? describeError(event.error) : { message: event.message || 'Script error' }
		let loc = event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : undefined
		let detail = [loc, info.detail].filter(Boolean).join('\n') || undefined
		show('Uncaught error', info.message, detail)
	})

	window.addEventListener('unhandledrejection', (event) => {
		let info = describeError(event.reason)
		show('Unhandled rejection', info.message, info.detail)
	})

	let unloading = false
	document.addEventListener('visibilitychange', () => {
		if (!unloading) writeAlive(document.visibilityState === 'visible' ? 'visible' : 'hidden')
	})
	window.addEventListener('pageshow', () => {
		unloading = false
		writeAlive(document.visibilityState === 'visible' ? 'visible' : 'hidden')
	})
	window.addEventListener('pagehide', () => {
		unloading = true
		writeAlive('clean')
	})
}

function resetForTest(): void {
	dismiss()
	entries = []
	channel?.close()
	channel = undefined
	installed = false
}

export const crash = {
	init,
	report,
	show,
	dismiss,
	markClean: () => writeAlive('clean'),
	entries: () => entries as readonly CrashReport[],
	formatTime,
	isBenignResizeObserver,
	resetForTest,
}
