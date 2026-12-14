/// <reference lib="dom" />
// Tab status marks and age/state formatting for the web tab bar, active
// header, count pip, and tab list sheet (tasks 0sa, pmy). Circular marks
// render as plain CSS spans (zero SVG nodes); only ?, !, ×, and ◷ use
// inline SVGs. All animations are color-only (never transform/scale inside
// the scrollable tab rail, which triggers iOS WebKit IOSurface OOM).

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

// Whether this mark blinks on web (finished tabs stay steady).
export const webBlinks = (m: Mark | undefined): boolean => !!m && m.blinks && m.kind !== 'done'

export function MarkSvg(props: { mark: Mark; size?: number }) {
	let kind = createMemo(() => props.mark.kind)
	let done = createMemo(() => (kind() === 'done' ? tabMark.doneProfile(props.mark.ageMs) : undefined))
	let doneSize = createMemo(() => props.size ?? done()?.size ?? 7.5)
	let doneFill = createMemo(() => (done() ? oklch.toCss(done()!.dot) : 'currentColor'))
	let workSize = () => props.size ?? 7
	let pauseSize = () => props.size ?? 8
	return (
		<>
			<Show when={kind() === 'done'}>
				<span
					class={['dot-mark', done()?.ripple && 'fresh']}
					style={{ width: `${doneSize()}px`, height: `${doneSize()}px`, color: doneFill() }}
					aria-hidden="true"
				/>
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
						d="M3.2 3.2L12.8 12.8M12.8 3.2L3.2 12.8"
						fill="none"
						stroke="currentColor"
						stroke-width="2.7"
						stroke-linecap="square"
					/>
				</svg>
			</Show>
			<Show when={kind() === 'retrying'}>
				<svg width={props.size ?? 11} height={props.size ?? 11} viewBox="0 0 16 16" aria-hidden="true">
					<circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.8" />
					<path d="M8 8V2.5A5.5 5.5 0 0 1 13.5 8Z" fill="currentColor" />
				</svg>
			</Show>
			<Show when={kind() === 'working' || kind() === 'jobs'}>
				<span class="dot-mark" style={{ width: `${workSize()}px`, height: `${workSize()}px` }} aria-hidden="true" />
			</Show>
			<Show when={kind() === 'paused'}>
				<span
					class="dot-mark paused"
					style={{ width: `${pauseSize()}px`, height: `${pauseSize()}px` }}
					aria-hidden="true"
				/>
			</Show>
		</>
	)
}

export function Marker(props: { mark: Mark | undefined; animate?: boolean; size?: number }) {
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
	return (
		<span
			ref={(e) => (marker = e)}
			class={[
				'marker',
				...(props.mark
					? [props.mark.kind, ...(blinking() ? ['blink'] : []), ...(props.mark.jobs ? ['with-jobs'] : [])]
					: []),
			]}
			role={hasMark() ? 'img' : undefined}
			aria-label={props.mark?.label}
		>
			<Show when={hasMark()}>
				<MarkSvg mark={props.mark!} size={props.size} />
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
		return mins !== undefined ? { text: tabMark.ageText(mins * 60_000) } : undefined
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
		return mins !== undefined ? `quota · ${tabMark.ageText(mins * 60_000)}` : 'retrying'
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
		return { text: mins !== undefined ? `quota · ${tabMark.ageText(mins * 60_000)}` : 'quota' }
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
