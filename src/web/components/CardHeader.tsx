/// <reference lib="dom" />
// The first row of every headed transcript card: time and label flow as
// one paragraph, so a wrapped label continues at the left edge, under
// the time, as in the terminal. Actions, status and the block link sit
// at the right of the first line; later title lines use the full width.
// They follow the title in reading and focus order, so a float spacer
// sized to them (--side-width, --side-height) reserves their room.
// `activity`: a live block's elapsed time and spinner, before the link
// (task hyt). Tasks: 4v, hp, 77f, kx0, hyt.
import { createEffect, createMemo, onSettled, Show } from 'solid-js'
import { bashResult } from '../../common/bash-result.ts'
import { diff, type DiffSource } from '../../common/diff.ts'
import type { JSX } from '@solidjs/web'
import { Disclosure } from './Disclosure.tsx'

let sides: ResizeObserver | undefined
let diffHeaders: ResizeObserver | undefined
let pendingSides = new Map<HTMLElement, { w: string; h: string }>()
let pendingDiffs = new Set<HTMLElement>()
let layoutFrame = 0

// Flush ResizeObserver-driven style/class updates in a single rAF so
// mutations never re-trigger ResizeObserver in the same frame.
function flushLayout() {
	layoutFrame = 0
	if (pendingSides.size) {
		let batch = pendingSides
		pendingSides = new Map()
		for (let [header, size] of batch) {
			if (!header.isConnected) continue
			if (header.style.getPropertyValue('--side-width') !== size.w) header.style.setProperty('--side-width', size.w)
			if (header.style.getPropertyValue('--side-height') !== size.h) header.style.setProperty('--side-height', size.h)
		}
	}
	if (pendingDiffs.size) {
		let batch = pendingDiffs
		pendingDiffs = new Set()
		for (let header of batch) if (header.isConnected) fitDiff(header)
	}
}

function scheduleLayout() {
	if (!layoutFrame) layoutFrame = requestAnimationFrame(flushLayout)
}

// One observer for every header: copies each side's size to its header.
function watchSide(side: HTMLElement) {
	sides ??= new ResizeObserver((entries) => {
		for (let { target, borderBoxSize } of entries) {
			let header = (target as HTMLElement).parentElement
			if (!header) continue
			pendingSides.set(header, {
				w: `${borderBoxSize[0]!.inlineSize}px`,
				h: `${borderBoxSize[0]!.blockSize}px`,
			})
		}
		if (pendingSides.size) scheduleLayout()
	})
	sides.observe(side)
	return () => {
		sides!.unobserve(side)
		if (side.parentElement) pendingSides.delete(side.parentElement)
	}
}

// Omits a closed header's diff line ranges (", lines 25–27") when they
// would crowd the title or exceed half the header width; counts remain.
function fitDiff(header: HTMLElement) {
	let lines = header.querySelector<HTMLElement>('.side .diff-lines')
	if (!lines) {
		header.classList.remove('compact-diff')
		return
	}
	let flow = header.querySelector<HTMLElement>('.flow')
	let side = header.querySelector<HTMLElement>('.side')
	if (!flow || !side) return
	let style = getComputedStyle(header)
	let inner = header.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
	if (inner <= 0) return
	header.classList.remove('compact-diff')
	let status = side.querySelector<HTMLElement>('.status.diff')
	let label = flow.querySelector<HTMLElement>('.label')
	let stamp = flow.querySelector<HTMLElement>('.stamp')
	let gap = parseFloat(getComputedStyle(side).columnGap) || 8
	let edge = (label ?? stamp)?.getBoundingClientRect().right
	let left = edge === undefined ? 0 : Math.max(0, edge - flow.getBoundingClientRect().left)
	let sideWidth = side.getBoundingClientRect().width
	let statusWidth = status ? Math.max(status.scrollWidth, status.getBoundingClientRect().width) : 0
	let compact = left + 2 * gap + sideWidth > inner || statusWidth > inner / 2
	header.classList.toggle('compact-diff', compact)
	let nextWidth = `${side.getBoundingClientRect().width}px`
	if (header.style.getPropertyValue('--side-width') !== nextWidth) header.style.setProperty('--side-width', nextWidth)
}

function watchDiffHeader(header: HTMLElement) {
	diffHeaders ??= new ResizeObserver((entries) => {
		for (let { target } of entries) pendingDiffs.add(target as HTMLElement)
		if (pendingDiffs.size) scheduleLayout()
	})
	diffHeaders.observe(header)
	return () => {
		diffHeaders!.unobserve(header)
		pendingDiffs.delete(header)
	}
}

// `hidden`: the text lines a closed card leaves out. `peek`: a closed
// card's line count, shown faintly on hover.
export function CardHeader(props: {
	inline?: boolean
	time?: string
	label?: JSX.Element
	reference?: JSX.Element
	actions?: JSX.Element
	activity?: JSX.Element
	name?: string
	open?: boolean
	limit?: string
	lines?: number
	hidden?: number
	peek?: number
	children?: JSX.Element
	result?: DiffSource & { ms?: number; interrupted?: 'canceled' | 'stopped' }
	bash?: boolean
	allExits?: boolean
}) {
	let exit = () =>
		props.result
			? props.allExits
				? bashResult.exit(props.result.output)
				: bashResult.failure(props.result, props.bash)
			: undefined
	let label = createMemo(() => props.label)
	let rest = () =>
		props.result &&
		(bashResult.interrupted(props.result) ??
			(props.limit
				? `${bashResult.duration(props.result.ms) ?? '0s'} / ${props.limit}`
				: bashResult.duration(props.result.ms)))
	// The open card's output lines, then the time: (2 lines, 0s / 180s), as in the terminal.
	let count = () => (props.lines === undefined ? undefined : `${props.lines} line${props.lines === 1 ? '' : 's'}`)
	let more = () => [count(), rest()].filter(Boolean).join(', ')
	// An EDIT's counts and changed lines, as in the terminal.
	let stats = () => (props.result ? diff.resultStats(props.result) : undefined)
	// An open card's diff stats get their own row under the title.
	let split = () => !!(props.open && stats())
	let diffStatus = (s: () => NonNullable<ReturnType<typeof stats>>) => (
		<span class="status diff">
			(
			<Show when={s().added}>
				<span class="add">+{s().added}</span>
			</Show>
			{s().added && s().removed ? ' ' : ''}
			<Show when={s().removed}>
				<span class="del">−{s().removed}</span>
			</Show>
			<Show when={s().lines}>{(lines) => <span class="diff-lines">, {lines()}</span>}</Show>
			{rest() ? `, ${rest()}` : ''})
		</span>
	)
	let lineCount = () => <Show when={stats() && count()}>{(c) => <span class="status line-count">({c()})</span>}</Show>
	let header: HTMLElement | undefined
	let side: HTMLSpanElement | undefined
	onSettled(() => (props.inline || !side ? undefined : watchSide(side)))
	createEffect(
		() => [!props.inline && !split() && stats()?.lines, label()] as const,
		([hasLines]) => {
			if (!header) return
			if (!hasLines) {
				header.classList.remove('compact-diff')
				return
			}
			fitDiff(header)
			return watchDiffHeader(header)
		},
	)
	return (
		<header
			ref={(el) => (header = el)}
			class={['CardHeader', props.name === undefined ? 'who' : 'head', props.inline ? 'inline' : '']}
		>
			<span class="flow">
				<Show when={props.time || props.name}>
					<Show when={props.name !== undefined} fallback={<span class="stamp">{props.time}</span>}>
						<Disclosure class="stamp mark" name={props.name ?? ''} open={!!props.open}>
							{props.time}
						</Disclosure>
					</Show>
					<Show when={label()}> </Show>
				</Show>
				<span class="title">
					<span class="label">{label()}</span>
					{props.children}
				</span>
			</span>
			<span class="side" ref={(el) => (side = el)}>
				<Show when={props.peek}>
					{(n) => (
						<span class="peek">
							<span class="status">
								(+{n()} line{n() === 1 ? '' : 's'})
							</span>
						</span>
					)}
				</Show>
				{props.actions}
				<Show when={props.hidden}>
					{(n) => (
						<span class="status">
							… {n()} more line{n() === 1 ? '' : 's'}
						</span>
					)}
				</Show>
				<Show when={!stats() && (exit() || more())}>
					<span class="status">
						(
						<Show when={exit()}>
							{(s) => (
								<span
									class={s() === 'exit 0' ? '' : 'exit'}
									style={s() === 'exit 1' ? { color: 'var(--neutral-fg)' } : undefined}
								>
									{s()}
								</span>
							)}
						</Show>
						{exit() && more() ? ', ' : ''}
						{more()})
					</span>
				</Show>
				<Show when={!split() && stats()}>{diffStatus}</Show>
				{props.activity}
				<Show when={!split()}>{lineCount()}</Show>
				{props.reference}
			</span>
			<Show when={split() && stats()}>
				{(s) => (
					<>
						{lineCount()}
						{diffStatus(s)}
					</>
				)}
			</Show>
		</header>
	)
}
