/// <reference lib="dom" />
// The host's tabs above the conversation: a two-tier console on both
// phones and desktop — a card-tinted title header (with new-tab on fine
// pointers and the list/count button) over a full-width scrollable
// number rail. Project color is a bottom LED bar on rail tabs and a 3px
// left bar on the active header and list rows; status uses unified
// geometric SVG marks anchored beside the tab number (gradual saturated
// green circle + <1h ripple for finished, pulsating amber for working,
// hollow gray for paused, blue pie-clock for retrying, and bare bold
// yellow ?/! and red × for attention/error) with always-on short ages.
// The count at the right opens the full list and marks when an offscreen
// tab waits. Terminal paging stays in common/tab-pages.ts. Tab links
// retain native Cmd- and middle-click behavior, and native link drags;
// a drag dropped on the strip reorders the tabs.

import {
	createEffect,
	createMemo,
	createProjection,
	createSignal,
	flush,
	For,
	onCleanup,
	onSettled,
	Show,
	untrack,
} from 'solid-js'
import { home } from '../../common/home.ts'
import { settings } from '../../common/settings.ts'
import type { Tab } from '../../common/protocol.ts'
import { tabMark } from '../../common/tab-mark.ts'
import { tabPages } from '../../common/tab-pages.ts'
import { router } from '../router.ts'
import { Notifications } from './Notifications.tsx'
import { tabs } from '../tabs.ts'
import { tabStrip } from '../tab-strip.ts'
import { diagnostics } from '../diagnostics.ts'
import { touchDebug } from '../touch-debug.ts'
import { find } from '../find.ts'
import { Icon } from './Icon.tsx'
import { ageInfo, HeadMark, Marker, MarkSvg, sheetStateText, URGENT_KINDS } from './TabMark.tsx'

// A tab's width, for drag autoscroll.
const CELL = 52
type SheetFilter = 'all' | 'recent' | 'attention'

// Project color and matching card tint from the host theme.
const projectVars = (tab: Tab | undefined) =>
	tab?.color === undefined
		? undefined
		: { '--project': `var(--p${tab.color})`, '--project-bg': `var(--p${tab.color}-bg)` }

// A plain left click shows the tab here; anything else is the browser's.
function click(e: MouseEvent, id: string, then?: () => void): void {
	if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
	e.preventDefault()
	tabs.show(id, false)
	then?.()
}

function Link(props: {
	tab: Tab
	n: number
	now: () => number
	shown: boolean
	name: boolean
	animate?: boolean
	dir?: boolean
	drop?: 'before' | 'after'
	onPick?: () => void
	firstCard?: () => void
}) {
	let clock = () => (tabStrip.needsNow(props.tab) ? props.now() : 0)
	let mark = createMemo(() => tabMark.mark(props.tab, clock()))
	let age = createMemo(() => ageInfo(props.tab, mark(), clock()))
	let ageText = createMemo(() => age()?.text ?? '')
	let ageColor = createMemo(() => age()?.color)
	let rstate = createMemo(() => (props.name ? sheetStateText(props.tab, mark(), clock()) : undefined))
	let rstateText = createMemo(() => rstate()?.text ?? '')
	let rstateColor = createMemo(() => rstate()?.color)
	return (
		<a
			href={router.format(props.tab.id)}
			class="tab"
			data-id={props.tab.id}
			data-drop={props.drop}
			data-mark={mark()?.kind}
			style={projectVars(props.tab)}
			aria-current={props.shown ? 'page' : undefined}
			title={`${props.n} ${props.tab.name} · ${props.tab.cwd}${mark() ? ` · ${mark()!.label}` : ''}`}
			onPointerDown={() => tabs.press(props.tab.id)}
			onClick={(e) => {
				if (props.shown && props.firstCard && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
					e.preventDefault()
					props.firstCard()
				} else click(e, props.tab.id, props.onPick)
			}}
		>
			<Show
				when={props.name}
				fallback={
					<span class="face">
						<span class="n-wrap">
							<span class="n">{props.n}</span>
							<Marker mark={mark()} animate={props.animate} />
						</span>
						<Show
							when={ageText()}
							fallback={
								<span class="age empty" aria-hidden="true">
									.
								</span>
							}
						>
							<span class="age" style={ageColor() ? { color: ageColor() } : undefined}>
								{ageText()}
							</span>
						</Show>
					</span>
				}
			>
				<span class="face">
					<span class="n">{props.n}</span>
					<Marker mark={mark()} />
					<span class="name">{props.tab.name}</span>
					<Show when={rstateText()}>
						<span class="rstate" style={rstateColor() ? { color: rstateColor() } : undefined}>
							{rstateText()}
						</span>
					</Show>
					{props.dir && <span class="dir">{home.short(props.tab.cwd)}</span>}
				</span>
			</Show>
		</a>
	)
}

export function Tabs(props: { firstCard: () => void; tabs: Tab[]; shown: string | undefined }) {
	let [touchProbe, setTouchProbe] = createSignal(false)
	let [open, setOpen] = createSignal(false)
	let [alerts, setAlerts] = createSignal(false)
	let [sheetFilter, setSheetFilter] = createSignal<SheetFilter>('all')
	let [now, setNow] = createSignal(Date.now())
	let timer = setInterval(() => {
		if (typeof document === 'undefined' || !document.hidden) setNow(Date.now())
	}, 30_000)
	let onVis = () => {
		if (!document.hidden) setNow(Date.now())
	}
	document.addEventListener('visibilitychange', onVis)
	onCleanup(() => {
		clearInterval(timer)
		document.removeEventListener('visibilitychange', onVis)
	})
	let sheet!: HTMLDialogElement
	// showModal()/close() move focus, running focus handlers (Composer's
	// dismissMenu reads state) inside this effect: untracked, as of the event.
	createEffect(open, (o) =>
		untrack(() => {
			if (o && !sheet.open) {
				setNow(Date.now())
				sheet.showModal()
				// The list opens on the shown tab, however far down it is.
				sheet.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
			}
			if (!o && sheet.open) sheet.close()
		}),
	)
	let track!: HTMLElement
	// Keyed projections: updating one tab notifies only that tab's Link.
	let tabStore = createProjection<Record<string, Tab>>((draft) => {
		let seen = new Set<string>()
		for (let tab of props.tabs) {
			seen.add(tab.id)
			if (!tabStrip.sameTab(draft[tab.id], tab)) draft[tab.id] = tab
		}
		for (let id of Object.keys(draft)) if (!seen.has(id)) delete draft[id]
	}, {})
	let indexById = createProjection<Record<string, number>>((draft) => {
		let seen = new Set<string>()
		for (let i = 0; i < props.tabs.length; i++) {
			let id = props.tabs[i]!.id
			seen.add(id)
			if (draft[id] !== i + 1) draft[id] = i + 1
		}
		for (let id of Object.keys(draft)) if (!seen.has(id)) delete draft[id]
	}, {})
	let ids = createMemo(() => props.tabs.map((tab) => tab.id), {
		equals: (a, b) => a.length === b.length && a.every((id, i) => id === b[i]),
	})
	let sheetIds = createMemo(() => {
		if (!open()) return []
		let f = sheetFilter()
		if (f === 'all') return ids()
		let tNow = now()
		let rows = props.tabs.map((tab) => ({ tab, mark: tabMark.mark(tab, tNow) }))
		if (f === 'attention') {
			return rows
				.filter((r) => r.mark && (URGENT_KINDS.has(r.mark.kind) || r.mark.kind === 'retrying'))
				.map((r) => r.tab.id)
		}
		return rows
			.filter((r) => r.mark !== undefined)
			.sort((a, b) => (a.mark!.ageMs ?? Number.MAX_SAFE_INTEGER) - (b.mark!.ageMs ?? Number.MAX_SAFE_INTEGER))
			.map((r) => r.tab.id)
	})
	let [width, setWidth] = createSignal(0)
	let [scrollLeft, setScrollLeft] = createSignal(0)
	let cellW = () => tabStrip.cellWidth(props.tabs.length)
	// start..end-1 are fully visible; tabs under 10% visible count as off screen for the count's dot.
	let visible = createMemo(() => tabStrip.visibleRange(props.tabs.length, cellW(), scrollLeft(), width()), {
		equals: (a, b) => a.start === b.start && a.end === b.end && a.markStart === b.markStart && a.markEnd === b.markEnd,
	})
	createEffect(visible, (range) => {
		if (range.end > 0 || range.markEnd > 0) tabs.onScreen(range.start, range.end)
	})
	let current = () => (props.shown ? (indexById[props.shown] ?? 0) - 1 : -1)
	// Virtualized rail window: only visible tabs plus a small overscan mount in the DOM.
	let mount = createMemo(() => tabStrip.mountBounds(props.tabs.length, visible(), current()), {
		equals: (a, b) => a[0] === b[0] && a[1] === b[1],
	})
	let mountedIds = createMemo(
		() => {
			let [lo, hi] = mount()
			return ids().slice(lo, hi)
		},
		{ equals: (a, b) => a.length === b.length && a.every((id, i) => id === b[i]) },
	)
	// Only rail tabs near the viewport animate (blink), keeping active animations O(visible).
	let animated = createProjection<Record<string, boolean>>((draft) => {
		let list = ids()
		let [lo, hi] = tabStrip.animatedBounds(list.length, visible(), current())
		let keep = new Set<string>()
		for (let i = lo; i < hi; i++) {
			let id = list[i]!
			keep.add(id)
			if (!draft[id]) draft[id] = true
		}
		for (let id of Object.keys(draft)) if (!keep.has(id)) delete draft[id]
	}, {})
	let measureFrame = 0
	onCleanup(() => cancelAnimationFrame(measureFrame))
	let syncScroll = () => {
		if (track) setScrollLeft(track.scrollLeft)
	}
	let onTrackScroll = () => {
		if (measureFrame) return
		measureFrame = requestAnimationFrame(() => {
			measureFrame = 0
			syncScroll()
		})
	}
	// Centers the shown tab on the nearest tab start, where scroll snapping lands anyway.
	let center = (smooth: boolean) => {
		cancelAnimationFrame(measureFrame)
		measureFrame = 0
		if (!track) return
		let target = tabStrip.centerTarget(props.tabs.length, cellW(), current(), track.clientWidth)
		if (target === undefined) return syncScroll()
		smooth &&= !matchMedia('(prefers-reduced-motion: reduce)').matches
		track.scrollTo({ left: target, behavior: smooth ? 'smooth' : 'instant' })
		setScrollLeft(smooth ? track.scrollLeft : target)
	}
	onSettled(() => {
		let seen = new ResizeObserver(() => {
			setWidth(track.clientWidth)
			setScrollLeft(track.scrollLeft)
		})
		seen.observe(track)
		return () => seen.disconnect()
	})
	// Status/mark updates must not reset a manually scrolled strip.
	let centered = ''
	// Only a tab switch in an already laid-out strip animates; first paint and resizes jump.
	createEffect(
		() => `${props.shown}/${current()}:${width()}:${props.tabs.length}`,
		(key) => {
			if (key === centered) return
			let [was, ...rest] = centered.split(':')
			let smooth = !!was && !was.startsWith('undefined/') && rest.join(':') === key.slice(key.indexOf(':') + 1)
			centered = key
			let frame = requestAnimationFrame(() => center(smooth))
			return () => cancelAnimationFrame(frame)
		},
	)
	let waiting = createMemo(() => {
		let { markStart, markEnd } = visible()
		return tabStrip.waitingMark(props.tabs, markStart, markEnd, now())
	})
	let newTab = () => {
		setOpen(false)
		tabs.newTab()
	}
	// The strip tab being dragged, and the gap (0..n) it would drop into.
	let dragged: string | undefined
	let [gap, setGap] = createSignal<number>()
	let lastOver = 0
	let gapAt = (e: DragEvent) =>
		Math.max(
			0,
			Math.min(
				props.tabs.length,
				Math.round((e.clientX - track.getBoundingClientRect().left + track.scrollLeft) / cellW()),
			),
		)
	let drop = (i: number): 'before' | 'after' | undefined => {
		let g = gap()
		let from = props.tabs.findIndex((t) => t.id === dragged)
		if (g === undefined || g === from || g === from + 1) return undefined
		if (g === i) return 'before'
		if (g === props.tabs.length && i === g - 1) return 'after'
	}
	let over = (e: DragEvent) => {
		if (!dragged) return
		e.preventDefault()
		e.dataTransfer!.dropEffect = 'move'
		// Browsers do not autoscroll the strip; dragover repeats while the pointer
		// rests. It scrolls 8 cells a second, however often dragover fires.
		let nowMs = performance.now()
		let step = (Math.min(100, nowMs - lastOver) * cellW() * 8) / 1000
		lastOver = nowMs
		let { left, right } = track.getBoundingClientRect()
		if (e.clientX < left + CELL) track.scrollLeft -= step
		else if (e.clientX > right - CELL) track.scrollLeft += step
		setGap(gapAt(e))
	}
	let endDrag = () => {
		dragged = undefined
		setGap(undefined)
	}
	let shownTab = () => (props.shown ? tabStore[props.shown] : undefined)
	let shownMark = createMemo(() => {
		let tab = shownTab()
		return tab ? tabMark.mark(tab, tabStrip.needsNow(tab) ? now() : 0) : undefined
	})
	return (
		<header
			class="Tabs tab project-tint"
			onClick={(e) => {
				if (!(e.target as Element).closest('button,a,dialog')) props.firstCard()
			}}
			style={{ '--digits': tabPages.digits(props.tabs.length), '--cell-w': `${cellW()}px` }}
		>
			<Show when={shownTab()}>
				{(tab) => (
					<div class="head" style={projectVars(tab())} data-mark={shownMark()?.kind}>
						<button
							type="button"
							class="title-btn"
							aria-label={`Tab ${current() + 1}: ${tab().name}. Open all tabs`}
							onClick={() => void setOpen(true)}
						>
							<span class="n">{current() + 1}</span>
							<span class="name">{tab().name}</span>
							<Show when={shownMark()}>{(m) => <HeadMark tab={tab()} mark={m()} now={now()} />}</Show>
						</button>
					</div>
				)}
			</Show>
			<button type="button" class="new" aria-label="New tab" onClick={newTab}>
				<Icon name="plus" />
			</button>
			<button
				type="button"
				class="count"
				aria-label={`All ${props.tabs.length} tabs${waiting() ? `, one off screen ${waiting()!.label}` : ''}`}
				aria-haspopup="dialog"
				aria-expanded={open() ? 'true' : 'false'}
				onClick={() => void setOpen(true)}
			>
				<svg
					class="bars"
					viewBox="0 0 18 18"
					fill="none"
					stroke="currentColor"
					stroke-width="1.65"
					stroke-linecap="square"
					aria-hidden="true"
				>
					<path d="M2 4h14M2 9h14M2 14h14" />
				</svg>
				<span class="num">{props.tabs.length}</span>
				<Show when={waiting()}>
					{(m) => (
						<span class="dot" data-mark={m().kind}>
							<MarkSvg mark={m()} size={m().kind === 'done' ? undefined : 10} />
						</span>
					)}
				</Show>
			</button>
			<nav
				class={['strip', ...(gap() === undefined ? [] : ['dragging'])]}
				aria-label="Tabs"
				onDragStart={(e) => (dragged = (e.target as HTMLElement).closest<HTMLElement>('.track .tab')?.dataset.id)}
				onDragEnter={over}
				onDragOver={over}
				onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setGap(undefined)}
				onDrop={(e) => {
					if (!dragged) return
					e.preventDefault()
					let from = props.tabs.findIndex((t) => t.id === dragged)
					let to = gapAt(e)
					if (to > from) to--
					if (from >= 0 && to !== from) tabs.move(dragged, to)
					endDrag()
				}}
				onDragEnd={endDrag}
			>
				<div class="track" ref={(e) => (track = e)} onScroll={onTrackScroll}>
					<div class="spacer" aria-hidden="true" style={{ width: `${mount()[0] * cellW()}px` }} />
					<For each={mountedIds()}>
						{(id) => {
							let tab = () => tabStore[id]!
							let idx = () => (indexById[id] ?? 1) - 1
							return (
								<Link
									tab={tab()}
									n={idx() + 1}
									now={now}
									shown={id === props.shown}
									name={false}
									animate={!!animated[id]}
									drop={drop(idx())}
									firstCard={props.firstCard}
									onPick={() => requestAnimationFrame(() => center(true))}
								/>
							)
						}}
					</For>
					<div
						class="spacer"
						aria-hidden="true"
						style={{ width: `${Math.max(0, props.tabs.length - mount()[1]) * cellW()}px` }}
					/>
				</div>
			</nav>
			<dialog
				ref={(e) => (sheet = e)}
				class="sheet"
				aria-label="Tabs"
				onClose={() => setOpen(false)}
				onClick={(e) => e.target === e.currentTarget && setOpen(false)}
			>
				<div class="sheet-head">
					<span class="sheet-title">
						Tabs <span class="sheet-count">{props.tabs.length}</span>
					</span>
					<button type="button" class="sheet-close" aria-label="Close tabs" onClick={() => setOpen(false)}>
						<Icon name="close" />
					</button>
				</div>
				<div class="sheet-filters" role="group" aria-label="Filter tabs">
					<button
						type="button"
						aria-pressed={sheetFilter() === 'all' ? 'true' : 'false'}
						onClick={() => setSheetFilter('all')}
					>
						All order
					</button>
					<button
						type="button"
						aria-pressed={sheetFilter() === 'recent' ? 'true' : 'false'}
						onClick={() => setSheetFilter('recent')}
					>
						Recent
					</button>
					<button
						type="button"
						aria-pressed={sheetFilter() === 'attention' ? 'true' : 'false'}
						onClick={() => setSheetFilter('attention')}
					>
						Needs you
					</button>
				</div>
				<ul tabindex={-1} autofocus>
					{/* Mounted only while open (362+ tabs otherwise duplicate the whole rail);
					    keyed by id so a row keeps its DOM across touch down and up. */}
					<Show when={open()}>
						<For each={sheetIds()}>
							{(id) => {
								let tab = () => tabStore[id]!
								let n = () => indexById[id] ?? 0
								return (
									<li style={projectVars(tab())}>
										<Link
											tab={tab()}
											n={n()}
											now={now}
											shown={id === props.shown}
											name
											dir
											onPick={() => setOpen(false)}
										/>
										<button
											type="button"
											class="close"
											aria-label={`Close ${tab().name}`}
											onClick={() => tabs.closeTab(id)}
										>
											<Icon name="close" />
										</button>
									</li>
								)
							}}
						</For>
					</Show>
				</ul>
				<div class="sheet-actions">
					<button type="button" class="new" onClick={newTab}>
						<Icon name="plus" />
						New tab
					</button>
					<button
						type="button"
						onClick={() => {
							// iOS opens the keyboard only for focus inside the tap: close the
							// sheet, then open Find and focus its field before returning.
							setOpen(false)
							flush()
							find.open()
							flush()
						}}
					>
						<Icon name="google" />
						Find
					</button>
					<button
						type="button"
						onClick={() => {
							setOpen(false)
							setAlerts(true)
						}}
					>
						<Icon name="bell" />
						Notifications
					</button>
					<button type="button" class="reload" onClick={() => location.reload()}>
						<Icon name="reload" />
						Reload page
					</button>
				</div>
				<div class="sheet-tools">
					<Show when={settings.webDiagnostics()}>
						<button
							type="button"
							onClick={() => {
								diagnostics.record('manual')
								diagnostics.report()
							}}
						>
							<Icon name="bug" />
							Send diagnostics
						</button>
					</Show>
					<button
						type="button"
						aria-pressed={touchProbe() ? 'true' : 'false'}
						onClick={() => {
							if (touchProbe()) touchDebug.stop()
							else touchDebug.start()
							setTouchProbe(!touchProbe())
							setOpen(false)
						}}
					>
						<Icon name="bug" />
						Touch debug {touchProbe() ? 'on' : 'off'}
					</button>
					<button
						type="button"
						onClick={() => {
							setOpen(false)
							touchDebug.inspect()
						}}
					>
						<Icon name="bug" />
						Touch debug logs
					</button>
				</div>
			</dialog>
			<Notifications open={alerts()} onClose={() => setAlerts(false)} />
		</header>
	)
}
