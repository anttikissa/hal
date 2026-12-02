/// <reference lib="dom" />
// Floating scroll-to-bottom button for the web transcript: shows a corner
// badge for waiting messages, pulses in the arriving message's theme color
// (red for errors, bash purple, read green, etc.), and settles into a
// resting state indicator (error, security approval, question, working,
// paused, or calm regular color when done).

import { createEffect, createMemo, createSignal, flush, Match, onSettled, Show, Switch, untrack } from 'solid-js'
import type { Form } from '../../common/forms.ts'
import type { Tab } from '../../common/protocol.ts'
import type { SessionState } from '../../common/states.ts'
import { toBottom, type Pulse, type Tail } from '../to-bottom.ts'
import type { Row } from '../transcript-rows.ts'

const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches

export function ToBottom(props: {
	away: boolean
	missed: number
	session: string
	rows: Row[]
	state?: SessionState
	form?: Form
	formId?: string
	tab?: Tab
	onEnd: () => void
}) {
	let [pressed, setPressed] = createSignal(false)
	let [activePulse, setActivePulse] = createSignal<Pulse>()
	let ringEl: HTMLSpanElement | undefined
	let badgeEl: HTMLSpanElement | undefined
	let ringAnim: Animation | undefined
	let badgeAnim: Animation | undefined
	let released: ReturnType<typeof setTimeout> | undefined
	let pulseTimer: ReturnType<typeof setTimeout> | undefined
	let pulseFrame = 0
	let badgeFrame = 0
	let prevTail: Tail | undefined
	let prevMissed = 0

	onSettled(() => () => {
		clearTimeout(released)
		clearTimeout(pulseTimer)
		cancelAnimationFrame(pulseFrame)
		cancelAnimationFrame(badgeFrame)
		ringAnim?.cancel()
		badgeAnim?.cancel()
	})

	let rest = createMemo(() => toBottom.resting(props.rows, props.state, props.form, props.tab), {
		equals: (a, b) => a.kind === b.kind && a.classes === b.classes && a.label === b.label,
	})
	let badgeText = createMemo(() => toBottom.badge(props.missed))
	let label = createMemo(() => toBottom.ariaLabel(props.missed, rest()))

	// Clear any running pulse when returning to the live bottom or switching sessions.
	let prevSession = ''
	createEffect(
		() => [props.away, props.session] as const,
		([away, session]) => {
			let switched = session !== prevSession
			prevSession = session
			if (away && !switched) return
			clearTimeout(pulseTimer)
			cancelAnimationFrame(pulseFrame)
			ringAnim?.cancel()
			setActivePulse(undefined)
		},
	)

	// Detect newly arrived cards, tool errors, and questions; pulse only while away.
	createEffect(
		() => [props.session, props.rows, props.state?.type, props.formId, props.tab?.question] as const,
		([session, rows, , formId]) =>
			untrack(() => {
				let next = toBottom.tail(session, rows, props.state, formId, props.tab)
				let hit = toBottom.pulse(prevTail, next, rows, props.form)
				prevTail = next
				if (!hit || !props.away) return
				clearTimeout(pulseTimer)
				cancelAnimationFrame(pulseFrame)
				setActivePulse(hit)
				pulseTimer = setTimeout(() => setActivePulse(undefined), hit.durationMs)
				if (!reduced()) {
					pulseFrame = requestAnimationFrame(() => {
						pulseFrame = 0
						if (!ringEl) return
						ringAnim?.cancel()
						ringAnim = ringEl.animate(
							[
								{ transform: 'scale(1)', opacity: 0.9 },
								{ transform: hit.kind === 'error' ? 'scale(1.58)' : 'scale(1.48)', opacity: 0 },
							],
							{
								duration: hit.kind === 'error' ? 850 : 650,
								easing: 'cubic-bezier(0.23, 1, 0.32, 1)',
							},
						)
					})
				}
			}),
	)

	// Subtle scale pop when the waiting message count increments.
	createEffect(
		() => props.missed,
		(count) =>
			untrack(() => {
				let grew = count > prevMissed && count > 0 && props.away
				prevMissed = count
				if (!grew || reduced()) return
				cancelAnimationFrame(badgeFrame)
				badgeFrame = requestAnimationFrame(() => {
					badgeFrame = 0
					if (!badgeEl) return
					badgeAnim?.cancel()
					badgeAnim = badgeEl.animate([{ transform: 'scale(1.24)' }, { transform: 'scale(1)' }], {
						duration: 220,
						easing: 'cubic-bezier(0.23, 1, 0.32, 1)',
					})
				})
			}),
	)

	function end() {
		setPressed(true)
		flush()
		props.onEnd()
		clearTimeout(released)
		released = setTimeout(() => setPressed(false), 150)
	}

	let themeClasses = createMemo(() => {
		let src = activePulse()?.classes ?? rest().classes
		return src ? src.split(' ').filter(Boolean) : []
	})

	return (
		<div class="ToBottom to-bottom tab">
			<Show when={props.away || pressed()}>
				<button
					type="button"
					class={themeClasses()}
					aria-label={label()}
					data-count={props.missed || undefined}
					data-status={rest().kind}
					data-pulse={activePulse()?.kind}
					data-activated={pressed() || undefined}
					onPointerDown={() => {
						clearTimeout(released)
						setPressed(true)
						flush()
					}}
					onPointerUp={() => setPressed(false)}
					onPointerCancel={() => setPressed(false)}
					onPointerLeave={() => setPressed(false)}
					onClick={end}
				>
					<span class="pulse-ring" ref={(e) => (ringEl = e)} aria-hidden="true" />
					<svg class="arrow" viewBox="0 0 24 24" aria-hidden="true">
						<path d="M12 4v15m-7-7 7 7 7-7" />
					</svg>
					<Show when={badgeText()}>
						{(text) => (
							<span class="badge" ref={(e) => (badgeEl = e)} aria-hidden="true">
								{text()}
							</span>
						)}
					</Show>
					<Show when={rest().kind !== 'idle'}>
						<span class={['pip', rest().kind]} aria-hidden="true">
							<Switch>
								<Match when={rest().kind === 'error'}>
									<svg viewBox="0 0 10 10">
										<path d="M2.5 2.5 7.5 7.5M7.5 2.5 2.5 7.5" />
									</svg>
								</Match>
								<Match when={rest().kind === 'approval' || rest().kind === 'warning'}>
									<svg viewBox="0 0 10 10">
										<path d="M5 1.8v3.9" />
										<circle cx="5" cy="7.9" r="0.85" />
									</svg>
								</Match>
								<Match when={rest().kind === 'question'}>
									<svg viewBox="0 0 10 10">
										<path d="M3.4 3.4a1.65 1.65 0 1 1 2.2 1.55c-.45.2-.6.48-.6.95v.3" />
										<circle cx="5" cy="8.1" r="0.85" />
									</svg>
								</Match>
								<Match when={rest().kind === 'paused'}>
									<svg viewBox="0 0 10 10">
										<path d="M3.5 2.5v5M6.5 2.5v5" />
									</svg>
								</Match>
							</Switch>
						</span>
					</Show>
				</button>
			</Show>
		</div>
	)
}
