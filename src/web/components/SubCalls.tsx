/// <reference lib="dom" />
// Compact streaming list of EVAL sub-calls (task hkf): shows each call's
// local time, tool headline, and right-aligned diff stats or duration.
// Clicking a row with a diff or error toggles just that sub-call inline.
import { createMemo, createSignal, For, Show } from 'solid-js'
import { diff } from '../../common/diff.ts'
import { titles } from '../../common/titles.ts'
import {
	toolPresentation,
	type PresentationCall,
	type ToolPresentation as Presentation,
} from '../../common/tool-presentation.ts'
import type { Row } from '../transcript-rows.ts'

function SubCallRow(props: { call: PresentationCall }) {
	let [open, setOpen] = createSignal(false)
	let expandable = () => !!(props.call.diff || props.call.error)
	let meta = () => toolPresentation.callMeta(props.call)
	let stamp = () => titles.time(props.call.ts)
	let tip = () => titles.exactTime(props.call.ts, props.call.ms)
	let err = () => props.call.status === 'error'
	let toggle = (e: MouseEvent) => {
		if (!expandable()) return
		e.stopPropagation()
		setOpen((v) => !v)
	}
	let row = () => (
		<>
			<Show when={stamp()}>
				{(t) => (
					<span class="subcall-stamp" data-tip={tip()} aria-description={tip()}>
						{t()}
					</span>
				)}
			</Show>
			<span class={err() ? 'subcall-mark exit' : 'subcall-mark'}>{err() ? '×' : '\u00a0'}</span>
			<span class="subcall-head">
				{props.call.headline}
				<Show when={err() && props.call.error && !open()}>
					<span class="subcall-err exit">: {props.call.error}</span>
				</Show>
			</span>
			<Show when={meta().diff || meta().note}>
				<span class="subcall-meta">
					<Show when={meta().diff}>
						{(d) => (
							<span class="subcall-diff diff">
								(<span class="add">+{d().added}</span> <span class="del">-{d().removed}</span>)
							</span>
						)}
					</Show>
					<Show when={meta().note}>{(n) => <span class="subcall-note">{n()}</span>}</Show>
				</span>
			</Show>
		</>
	)
	return (
		<div class={err() ? 'subcall is-error' : props.call.status === 'running' ? 'subcall is-running' : 'subcall'}>
			<Show when={expandable()} fallback={<div class="subcall-row">{row()}</div>}>
				<button type="button" class="subcall-row expandable" aria-expanded={open() ? 'true' : 'false'} onClick={toggle}>
					{row()}
				</button>
			</Show>
			<Show when={open() && expandable()}>
				<div class="subcall-detail" onClick={(e) => e.stopPropagation()}>
					<Show when={props.call.error}>{(e) => <div class="subcall-err exit">{e()}</div>}</Show>
					<Show when={props.call.diff}>
						{(d) => (
							<div class="diff">
								<For each={d().split('\n')}>{(line) => <div class={diff.tone(line)}>{line || '\u00a0'}</div>}</For>
							</div>
						)}
					</Show>
				</div>
			</Show>
		</div>
	)
}

export function SubCalls(props: {
	calls: PresentationCall[]
	compact?: boolean
	limit?: number
	onShowMore?: () => void
}) {
	let max = () => props.limit ?? 8
	let shown = () => (props.compact && props.calls.length > max() ? props.calls.slice(0, max()) : props.calls)
	let hidden = () => (props.compact ? Math.max(0, props.calls.length - max()) : 0)
	return (
		<div class="SubCalls">
			<For each={shown()}>{(call) => <SubCallRow call={call} />}</For>
			<Show when={hidden() > 0}>
				<button
					type="button"
					class="subcall-more"
					onClick={(e) => {
						e.stopPropagation()
						props.onShowMore?.()
					}}
				>
					… {hidden()} more call{hidden() === 1 ? '' : 's'}
				</button>
			</Show>
		</div>
	)
}

export function SubCallsPreview(props: {
	row: Row
	presentation?: Presentation
	expanded: boolean
	running: boolean
	onOpen: () => void
}) {
	let calls = createMemo(() => {
		let settled = props.presentation?.calls
		if (settled?.length) return settled
		return props.row.item.type === 'tool' ? toolPresentation.parseLiveCalls(props.row.item.partial) : undefined
	})
	return (
		<Show when={calls()?.length && !props.expanded}>
			<div class="subcalls-preview">
				<SubCalls calls={calls()!} compact={!props.running} limit={8} onShowMore={props.onOpen} />
			</div>
		</Show>
	)
}
