/// <reference lib="dom" />
// Tab status marks and age/state formatting for the web tab bar, active
// header, count pip, and tab list sheet (task 0sa). Keeps finished <1h
// tabs steady with an expanding ripple, working tabs pulsating, and
// attention/error marks as bare bold geometric SVG glyphs.

import { createEffect, createMemo, Show } from 'solid-js'
import { oklch } from '../../common/oklch.ts'
import type { Tab } from '../../common/protocol.ts'
import { tabMark, type Mark, type MarkKind } from '../../common/tab-mark.ts'

export const URGENT_KINDS = new Set<MarkKind>(['asking', 'approval', 'blocked', 'failed'])

// Lock every blinking tab indicator to the same 2s wall-clock phase.
function syncBlink(el: HTMLElement): number {
	return requestAnimationFrame(() => {
		for (let animation of el.getAnimations()) animation.startTime = performance.now() - (Date.now() % 2000)
	})
}

// Whether this mark pulses/blinks on web (finished <1h ripples without pulsing).
export const webBlinks = (m: Mark | undefined): boolean => !!m && m.blinks && m.kind !== 'done'

export function MarkSvg(props: { mark: Mark; size?: number }) {
	let kind = createMemo(() => props.mark.kind)
	let done = createMemo(() => (kind() === 'done' ? tabMark.doneProfile(props.mark.ageMs) : undefined))
	let doneSize = createMemo(() => props.size ?? done()?.size ?? 7.5)
	let doneFill = createMemo(() => (done() ? oklch.toCss(done()!.dot) : 'currentColor'))
	return (
		<>
			<Show when={kind() === 'done'}>
				<svg width={doneSize()} height={doneSize()} viewBox="0 0 10 10" aria-hidden="true">
					<circle cx="5" cy="5" r="4.6" fill={doneFill()} />
				</svg>
			</Show>
			<Show when={kind() === 'asking'}>
				<svg width={props.size ?? 11} height={props.size ?? 11} viewBox="0 0 16 16" aria-hidden="true">
					<path
						d="M4.5 5.4C4.5 3.0 6.0 2.1 8.1 2.1C10.3 2.1 11.5 3.3 11.5 5.0C11.5 6.6 10.3 7.3 9.0 8.1C8.2 8.5 8.0 8.9 8.0 10.2"
						fill="none"
						stroke="currentColor"
						stroke-width="2.7"
						stroke-linecap="butt"
					/>
					<circle cx="8" cy="13.2" r="1.6" fill="currentColor" />
				</svg>
			</Show>
			<Show when={kind() === 'approval' || kind() === 'blocked'}>
				<svg width={props.size ?? 11} height={props.size ?? 11} viewBox="0 0 16 16" aria-hidden="true">
					<rect x="6.45" y="1.8" width="3.1" height="8.0" rx="0.5" fill="currentColor" />
					<circle cx="8" cy="13.2" r="1.7" fill="currentColor" />
				</svg>
			</Show>
			<Show when={kind() === 'failed'}>
				<svg width={props.size ?? 11} height={props.size ?? 11} viewBox="0 0 16 16" aria-hidden="true">
					<path
						d="M3.8 3.8L12.2 12.2M12.2 3.8L3.8 12.2"
						stroke="currentColor"
						stroke-width="2.7"
						stroke-linecap="square"
					/>
				</svg>
			</Show>
			<Show when={kind() === 'retrying'}>
				<svg width={props.size ?? 11} height={props.size ?? 11} viewBox="0 0 16 16" aria-hidden="true">
					<circle cx="8" cy="8" r="6.4" fill="none" stroke="currentColor" stroke-width="2" />
					<path d="M8 2.2A5.8 5.8 0 0 1 8 13.8Z" fill="currentColor" />
				</svg>
			</Show>
			<Show when={kind() === 'working' || kind() === 'jobs'}>
				<svg width={props.size ?? 7} height={props.size ?? 7} viewBox="0 0 10 10" aria-hidden="true">
					<circle cx="5" cy="5" r="4.5" fill="currentColor" />
				</svg>
			</Show>
			<Show when={kind() === 'paused'}>
				<svg width={props.size ?? 8} height={props.size ?? 8} viewBox="0 0 10 10" aria-hidden="true">
					<circle cx="5" cy="5" r="3.6" fill="none" stroke="currentColor" stroke-width="1.8" />
				</svg>
			</Show>
		</>
	)
}

type RippleStyle = {
	width: string
	height: string
	'--ripple-color': string
	'--ripple-peak': string
	'--ripple-scale': string
	'--ripple-dur': string
}

const sameRipple = (a: RippleStyle | undefined, b: RippleStyle | undefined): boolean =>
	a === b ||
	(!!a &&
		!!b &&
		a.width === b.width &&
		a.height === b.height &&
		a['--ripple-color'] === b['--ripple-color'] &&
		a['--ripple-peak'] === b['--ripple-peak'] &&
		a['--ripple-scale'] === b['--ripple-scale'] &&
		a['--ripple-dur'] === b['--ripple-dur'])

export function Marker(props: { mark: Mark | undefined; ripple?: boolean; animate?: boolean; size?: number }) {
	let marker!: HTMLSpanElement
	let animated = () => props.animate !== false
	// A memo: an effect reruns whenever its source does, equal or not,
	// and the mark is a new object with each tabs event.
	let blinking = createMemo(() => (animated() && webBlinks(props.mark) ? props.mark!.kind : false))
	createEffect(blinking, (blinking) => {
		if (!blinking) return
		let frame = syncBlink(marker)
		return () => cancelAnimationFrame(frame)
	})
	let hasMark = createMemo(() => !!props.mark)
	let rippleStyle = createMemo<RippleStyle | undefined>(
		() => {
			let m = props.mark
			if (!m || !props.ripple || !animated()) return undefined
			if (m.kind === 'done') {
				let p = tabMark.doneProfile(m.ageMs)
				if (!p.ripple) return undefined
				return {
					width: `${p.size}px`,
					height: `${p.size}px`,
					'--ripple-color': oklch.toCss(p.dot),
					'--ripple-peak': String(p.peak),
					'--ripple-scale': '2.45',
					'--ripple-dur': `${p.dur}s`,
				}
			}
			if (URGENT_KINDS.has(m.kind)) {
				let s = props.size ?? 11
				return {
					width: `${s}px`,
					height: `${s}px`,
					'--ripple-color': 'var(--mark-lit)',
					'--ripple-peak': '0.8',
					'--ripple-scale': '2.0',
					'--ripple-dur': '2.4s',
				}
			}
			return undefined
		},
		{ equals: sameRipple },
	)
	let hasRipple = createMemo(() => !!rippleStyle())
	return (
		<span
			ref={(e) => (marker = e)}
			class={[
				'marker',
				...(props.mark
					? [
							props.mark.kind,
							...(blinking() ? ['blink'] : []),
							...(props.mark.jobs ? ['with-jobs'] : []),
							...(hasRipple() ? ['has-ripple'] : []),
						]
					: []),
			]}
			role={hasMark() ? 'img' : undefined}
			aria-label={props.mark?.label}
		>
			<Show when={hasMark()}>
				<Show when={hasRipple()} fallback={<MarkSvg mark={props.mark!} size={props.size} />}>
					<span class="ripple-host" style={rippleStyle()}>
						<span class="ripple-ring" aria-hidden="true" />
						<MarkSvg mark={props.mark!} size={props.size} />
					</span>
				</Show>
			</Show>
		</span>
	)
}

export function ageInfo(tab: Tab, mark: Mark | undefined, now: number): { text: string; color?: string } | undefined {
	if (!mark) return undefined
	if (mark.kind === 'done') {
		let text = tabMark.ageText(mark.ageMs)
		if (!text) return undefined
		return { text, color: oklch.toCss(tabMark.doneProfile(mark.ageMs).text) }
	}
	if (mark.kind === 'retrying') {
		let mins = tabMark.retryMinutes(tab, now)
		return mins !== undefined ? { text: `${mins}m` } : undefined
	}
	if (URGENT_KINDS.has(mark.kind)) {
		let text = tabMark.ageText(mark.ageMs)
		return text ? { text } : undefined
	}
	return undefined
}

function headText(tab: Tab, mark: Mark, now: number): string {
	if (mark.kind === 'done') {
		let ago = tabMark.longAgeText(mark.ageMs)
		return ago ? `done · ${ago}` : 'done'
	}
	if (mark.kind === 'asking') {
		let ago = tabMark.ageText(mark.ageMs)
		return ago ? `needs answer · ${ago}` : 'needs answer'
	}
	if (mark.kind === 'approval') {
		let ago = tabMark.ageText(mark.ageMs)
		return ago ? `needs approval · ${ago}` : 'needs approval'
	}
	if (mark.kind === 'blocked') {
		let ago = tabMark.ageText(mark.ageMs)
		return ago ? `${mark.label} · ${ago}` : mark.label
	}
	if (mark.kind === 'failed') {
		let ago = tabMark.ageText(mark.ageMs)
		return ago ? `error · ${ago}` : 'error'
	}
	if (mark.kind === 'retrying') {
		let mins = tabMark.retryMinutes(tab, now)
		return mins !== undefined ? `quota · ${mins}m` : 'retrying'
	}
	if (mark.kind === 'working') return mark.jobs ? 'working + jobs' : 'working'
	return mark.kind
}

export function sheetStateText(
	tab: Tab,
	mark: Mark | undefined,
	now: number,
): { text: string; color?: string } | undefined {
	if (!mark) return undefined
	if (mark.kind === 'done') {
		let ago = tabMark.ageText(mark.ageMs)
		let color = oklch.toCss(tabMark.doneProfile(mark.ageMs).text)
		return { text: ago ? `done · ${ago}` : 'done', color }
	}
	if (mark.kind === 'asking') {
		let ago = tabMark.ageText(mark.ageMs)
		return { text: ago ? `answer · ${ago}` : 'answer' }
	}
	if (mark.kind === 'approval') {
		let ago = tabMark.ageText(mark.ageMs)
		return { text: ago ? `approve · ${ago}` : 'approve' }
	}
	if (mark.kind === 'blocked') {
		let ago = tabMark.ageText(mark.ageMs)
		return { text: ago ? `blocked · ${ago}` : 'blocked' }
	}
	if (mark.kind === 'failed') {
		let ago = tabMark.ageText(mark.ageMs)
		return { text: ago ? `error · ${ago}` : 'error' }
	}
	if (mark.kind === 'retrying') {
		let mins = tabMark.retryMinutes(tab, now)
		return { text: mins !== undefined ? `quota · ${mins}m` : 'quota' }
	}
	if (mark.kind === 'working') return { text: mark.jobs ? 'working + jobs' : 'working' }
	return { text: mark.kind }
}

export function HeadMark(props: { tab: Tab; mark: Mark; now: number }) {
	let el!: HTMLSpanElement
	let blinking = createMemo(() => (webBlinks(props.mark) ? props.mark.kind : false))
	createEffect(blinking, (blinking) => {
		if (!blinking) return
		let frame = syncBlink(el)
		return () => cancelAnimationFrame(frame)
	})
	let textColor = () =>
		props.mark.kind === 'done' ? oklch.toCss(tabMark.doneProfile(props.mark.ageMs).text) : undefined
	return (
		<span class={['head-mark', webBlinks(props.mark) && 'blinking']} aria-hidden="true">
			<span
				ref={(e) => (el = e)}
				class={[
					'head-dot',
					props.mark.kind,
					...(webBlinks(props.mark) ? ['blink'] : []),
					...(props.mark.jobs ? ['with-jobs'] : []),
				]}
			>
				<MarkSvg mark={props.mark} />
			</span>
			<span class="head-state" style={textColor() ? { color: textColor() } : undefined}>
				{headText(props.tab, props.mark, props.now)}
			</span>
		</span>
	)
}
