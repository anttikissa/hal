/// <reference lib="dom" />
// Sends browser diagnostics over HTTP, best effort, so they still arrive
// when the WebSocket does not work. Only fixed labels and numeric or
// boolean state; no text and no persistent storage.
import type { Event as HostEvent } from '../common/protocol.ts'
import {
	diagnosticDetails,
	diagnosticLimit,
	type DiagnosticDetail,
	type Breadcrumb,
	type DiagnosticContext,
	type DiagnosticKind,
} from '../common/web-diagnostics.ts'

let entries: Breadcrumb[] = [],
	read: (() => DiagnosticContext) | undefined
let lag = 0,
	dropped = 0
let page = '',
	timer: ReturnType<typeof setTimeout> | undefined,
	timerUrgent = false,
	pendingUrgent = false,
	busy = false,
	last = 0
// Keeps the newest entries, dropping host events and loads before taps;
// answers how many it dropped.
function retain(entries: Breadcrumb[]): number {
	let n = 0
	for (; entries.length > diagnosticLimit; n++) {
		let i = entries.findIndex((e) => e.kind === 'event' || e.kind === 'load')
		entries.splice(Math.max(0, i), 1)
	}
	return n
}
// The element and two ancestors as tag.class chains, structure only.
function describe(el: Element | null): string | undefined {
	let parts: string[] = []
	for (; el && parts.length < 3; el = el.parentElement)
		parts.push([el.tagName.toLowerCase(), ...el.classList].join('.').replace(/[^a-z0-9._-]/gi, ''))
	return parts.join(' < ').slice(0, 200) || undefined
}
function record(
	kind: DiagnosticKind,
	detail: string = 'other',
	line?: number,
	column?: number,
): Breadcrumb | undefined {
	if (!read) return
	let context = kind === 'event' ? undefined : read()
	let e: Breadcrumb = {
		at: Date.now(),
		kind,
		detail: diagnosticDetails.includes(detail as any) ? (detail as Breadcrumb['detail']) : 'other',
		tab: context?.tab,
	}
	if (context && (kind === 'scroll' || kind === 'visibility' || kind === 'send' || kind === 'outcome')) {
		e.following = context.following
		e.gap = context.scrollTop
		e.viewportHeight = context.viewportHeight
	}
	if (Number.isFinite(line) && line! >= 0) e.line = line
	if (Number.isFinite(column) && column! >= 0) e.column = column
	let prev = entries.at(-1)
	if (kind === 'event' && prev?.kind === kind && prev.detail === e.detail) entries[entries.length - 1] = e
	else {
		entries.push(e)
		dropped += retain(entries)
	}
	return e
}

function report(urgent = false): void {
	if (!read || !entries.length) return
	if (busy) {
		if (urgent) pendingUrgent = true
		return
	}
	if (timer && (!urgent || timerUrgent)) return
	if (timer) clearTimeout(timer)
	timerUrgent = urgent
	let interval = urgent ? 500 : 5000
	timer = setTimeout(
		() => {
			timer = undefined
			timerUrgent = false
			void send()
		},
		Math.max(250, last + interval - Date.now()),
	)
}

function payload(batch: Breadcrumb[]): string {
	return JSON.stringify({
		page,
		version: document.documentElement.dataset.version ?? 'unknown',
		at: Date.now(),
		context: { ...read!(), lag, dropped },
		entries: batch,
	})
}

function flush(): void {
	if (!read || !entries.length) return
	if (timer) {
		clearTimeout(timer)
		timer = undefined
		timerUrgent = false
	}
	pendingUrgent = false
	let batch = entries.splice(0)
	let body = payload(batch)
	if (
		typeof navigator !== 'undefined' &&
		navigator.sendBeacon?.('/web-diagnostics', new Blob([body], { type: 'application/json' }))
	) {
		last = Date.now()
		return
	}
	entries = [...batch, ...entries]
	void send()
}

async function send(): Promise<void> {
	if (!read || busy || !entries.length) return
	busy = true
	last = Date.now()
	let batch = entries.splice(0)
	let ok = false
	try {
		let body = payload(batch)
		let res = await fetch('/web-diagnostics', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			credentials: 'same-origin',
			body,
			keepalive: true,
			signal: AbortSignal.timeout(10_000),
		})
		// A rejected report would be rejected again: drop it.
		if (!res.ok && res.status !== 400) throw new Error('not accepted')
		ok = true
	} catch {
		entries = [...batch, ...entries]
		dropped += retain(entries)
	} finally {
		busy = false
		let next = pendingUrgent
		pendingUrgent = false
		if (entries.length) report(ok && next)
	}
}

function init(context: () => DiagnosticContext): void {
	if (read) return
	read = context
	page = crypto.randomUUID().replaceAll('-', '')
	let failure = (kind: 'error' | 'rejection', error: unknown, line?: number, column?: number) => {
		// Never stringify the error/rejection: messages can contain user data.
		let name = error instanceof Error ? error.name : 'other'
		record(kind, name, line, column)
		report()
	}
	window.addEventListener('error', (e) => failure('error', e.error, e.lineno, e.colno))
	window.addEventListener('unhandledrejection', (e) => failure('rejection', e.reason))
	let area = (e: Event): string => {
		let el = e.target instanceof Element ? e.target : undefined
		let action = el?.closest<HTMLButtonElement>('.Composer button[data-diagnostic-action]')?.dataset.diagnosticAction
		return action && diagnosticDetails.includes(action as DiagnosticDetail)
			? action
			: el?.closest('.Tabs')
				? 'tabs'
				: el?.closest('.Composer')
					? 'composer'
					: el?.closest('.Card')
						? 'card'
						: 'other'
	}
	// Every tap, wherever it lands: an element covering a button shows
	// up as the target.
	for (let name of [
		'pointerdown',
		'pointerup',
		'pointercancel',
		'click',
		'touchstart',
		'touchend',
		'touchcancel',
	] as const)
		document.addEventListener(
			name,
			(e) => {
				let detail = area(e)
				if (e.target instanceof Element && e.target.closest('button:disabled')) record('disabled', detail)
				let entry = record(name === 'pointerdown' ? 'pointer' : name, detail)
				let point =
					typeof TouchEvent !== 'undefined' && e instanceof TouchEvent
						? e.changedTouches[0]
						: e instanceof MouseEvent
							? e
							: undefined
				if (entry && point) {
					entry.x = Math.max(0, Math.round(point.clientX))
					entry.y = Math.max(0, Math.round(point.clientY))
				}
				let target = describe(e.target instanceof Element ? e.target : null)
				if (entry && target) entry.target = target
				if (name === 'click') {
					let start = performance.now()
					setTimeout(() => {
						lag = Math.max(0, Math.round(performance.now() - start))
						record('settled', detail)
						report(true)
					}, 0)
				} else report(true)
			},
			{ capture: true, passive: true },
		)
	// A character typed while focus is anywhere but the message box:
	// where focus was, then whether the key reached the box. Capture on
	// window sees it even if a handler stops it. Never which key.
	let box = (el: Element | null) => el instanceof HTMLTextAreaElement && !!el.closest('.Composer')
	let focusArea = (el: Element | null): string =>
		!el || el === document.body
			? 'body'
			: el.closest('dialog[open]')
				? 'dialog'
				: el.matches('input, textarea, select, [contenteditable]')
					? 'field'
					: el.closest('.Tabs')
						? 'tabs'
						: el.closest('.Card')
							? 'card'
							: el instanceof HTMLButtonElement
								? 'button'
								: el instanceof HTMLAnchorElement
									? 'link'
									: 'other'
	addEventListener(
		'keydown',
		(e: KeyboardEvent) => {
			if ([...e.key].length !== 1 || e.ctrlKey || e.altKey || e.metaKey || e.isComposing || box(document.activeElement))
				return
			record('key', focusArea(document.activeElement))
			setTimeout(() => {
				record('settled', box(document.activeElement) ? 'composer' : 'other')
				report()
			}, 0)
		},
		{ capture: true, passive: true },
	)
	document.addEventListener('visibilitychange', () => {
		record('visibility', document.visibilityState)
		if (document.visibilityState === 'hidden') flush()
		else report()
	})
	addEventListener('pagehide', () => flush())
	addEventListener('pageshow', () => {
		record('pageshow')
		report()
	})
	addEventListener('focus', () => {
		record('focus')
		report()
	})
	// The main thread blocked for 200 ms or more (Chromium only): a
	// 'longtask' breadcrumb, ms its length. Read state/web-diag.log on the
	// host serving the page; context.heap gives the heap at report time.
	if (PerformanceObserver.supportedEntryTypes?.includes('longtask'))
		new PerformanceObserver((list) => {
			for (let e of list.getEntries())
				if (e.duration >= 200) {
					record('longtask')
					entries.at(-1)!.ms = Math.round(e.duration)
				}
			report()
		}).observe({ type: 'longtask', buffered: true })
	record('start')
	report()
}

function load(detail: DiagnosticDetail, start = performance.now(), tab = read?.().tab ?? 0, bytes?: number): void {
	if (!read) return
	record('load', detail)
	Object.assign(entries.at(-1)!, {
		tab,
		ms: Math.max(0, performance.now() - start),
		...(bytes !== undefined && { bytes }),
	})
	report()
}

function apply(event: HostEvent, update: () => void, tab: number, shown: boolean): void {
	diagnostics.record('event', event.type)
	let start = read && event.type === 'snapshot' ? performance.now() : undefined
	update()
	if (start === undefined) return
	diagnostics.load('applied', start, tab)
	if (shown) requestAnimationFrame(() => diagnostics.load('frame', start, tab))
}

export const diagnostics = {
	enabled: () => !!read,
	apply,
	load,
	init: (context: () => DiagnosticContext) => {
		try {
			init(context)
		} catch {
			read = undefined
		}
	},
	record,
	report,
}
