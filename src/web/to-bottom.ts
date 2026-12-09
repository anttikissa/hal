// Pure state, badge count and arrival-pulse decisions for the web
// scroll-to-bottom button (ToBottom.tsx). Keeps DOM and Solid out of the
// logic so every state transition and edge case is unit-tested directly.

import { bashResult } from '../common/bash-result.ts'
import type { Form } from '../common/forms.ts'
import type { Tab } from '../common/protocol.ts'
import type { SessionState } from '../common/states.ts'
import type { Row } from './transcript-rows.ts'
import { view } from './view.ts'

export type StatusKind = 'error' | 'approval' | 'question' | 'warning' | 'working' | 'paused' | 'idle'
export type PulseKind = 'error' | 'approval' | 'question' | 'card'

export type Resting = {
	kind: StatusKind
	// Theme style classes from view.show (e.g. 'tool tool-bash') when kind is 'working'.
	classes: string
	label: string
}

export type Pulse = {
	kind: PulseKind
	classes: string
	durationMs: number
}

export type Tail = {
	session: string
	length: number
	lastKey?: string
	failedKeys: ReadonlySet<string>
	stateType?: SessionState['type']
	formId?: string
	question?: Tab['question']
}

// Security prompts: command approvals, project trust and secret prompts.
function isApproval(form?: Form): boolean {
	return !!form?.fields.some(
		(f) => (f.name === 'run' && f.type === 'choice') || f.name === 'project_trust' || f.type === 'secret',
	)
}

// Mirrors Hal's failure coloring: exit 1 is neutral (e.g. grep no match),
// while other nonzero bash exits and tool/turn/command errors are red.
function isRowError(row?: Row): boolean {
	if (!row) return false
	let item = row.item
	if (item.type === 'turn-end') return item.status === 'error'
	if (item.type === 'output' || item.type === 'command') return !!item.error
	if (item.type === 'prompt' && bashResult.background(item)) {
		let exit = bashResult.status(item.text)
		return exit !== undefined && exit !== 'exit 1'
	}
	if (item.type === 'tool') {
		if (item.presentationError || row.result?.isError || row.result?.presentationError) return true
		if (item.name === 'bash' && row.result) {
			let fail = bashResult.failure(row.result, true)
			return fail !== undefined && fail !== 'exit 1'
		}
	}
	return false
}

// Theme style classes for a row, reused directly so pulse and working colors
// always match the card's own theme style.
function rowClasses(row?: Row): string {
	if (!row) return ''
	if (isRowError(row)) return 'error'
	return view.show(row.item)?.kind ?? ''
}

// Counts rows added after `seenKey` while `above` the live end.
// Resets the baseline if the seen row disappeared (e.g. /clear or /rebase).
function missed(rows: Row[], above: boolean, seenKey: string | undefined): { count: number; seen: string | undefined } {
	let last = rows.at(-1)?.key
	if (!last) return { count: 0, seen: undefined }
	if (!above || !seenKey) return { count: 0, seen: last }
	let index = rows.findLastIndex((r) => r.key === seenKey)
	if (index < 0) return { count: 0, seen: last }
	return { count: rows.length - index - 1, seen: seenKey }
}

function badge(count: number): string | undefined {
	if (count <= 0) return undefined
	return count > 99 ? '99+' : String(count)
}

// Resting look of the button after any arrival pulse settles: mirrors Hal's
// tab-bar semantics (error red, security/approval yellow, question green,
// working in the active card's color, regular done in the regular color).
// Work outranks a <question> that later messages left open, as in tabMark.
function resting(rows: Row[], state: SessionState | undefined, form: Form | undefined, tab: Tab | undefined): Resting {
	if (tab?.question === 'approval' || isApproval(form))
		return { kind: 'approval', classes: '', label: 'waiting for approval' }
	let last = rows.at(-1)
	if (state?.type === 'error' || isRowError(last)) return { kind: 'error', classes: '', label: 'error' }
	let question = { kind: 'question', classes: '', label: 'waiting for an answer' } as const
	if (form || (state?.type === 'blocked' && state.reason === 'question')) return question
	if (state?.type === 'blocked') return { kind: 'warning', classes: '', label: state.reason }
	if (state?.type === 'retrying') return { kind: 'warning', classes: '', label: 'waiting to retry' }
	if (state?.type === 'running') return { kind: 'working', classes: rowClasses(last) || 'assistant', label: 'working' }
	if (tab?.question === 'ordinary') return question
	if (state?.type === 'paused') return { kind: 'paused', classes: '', label: 'paused' }
	return { kind: 'idle', classes: '', label: '' }
}

// Only the trailing window can receive live tool results; O(1) regardless of transcript length.
const TAIL_SCAN = 16

function tail(
	session: string,
	rows: Row[],
	state: SessionState | undefined,
	formId: string | undefined,
	tab: Tab | undefined,
): Tail {
	let failedKeys = new Set<string>()
	let from = Math.max(0, rows.length - TAIL_SCAN)
	for (let i = from; i < rows.length; i++) if (isRowError(rows[i])) failedKeys.add(rows[i]!.key)
	return {
		session,
		length: rows.length,
		lastKey: rows.at(-1)?.key,
		failedKeys,
		stateType: state?.type,
		formId,
		question: tab?.question,
	}
}

// Arrival pulse when something new lands in the same session: never fires on
// tab switches, history prepends, row removals, or streaming deltas on the same row.
function pulse(prev: Tail | undefined, next: Tail, rows: Row[], form: Form | undefined): Pulse | undefined {
	if (!prev || !next.session || prev.session !== next.session) return undefined
	let last = rows.at(-1)
	let appended = !!next.lastKey && next.lastKey !== prev.lastKey && next.length >= prev.length
	let newError =
		(next.stateType === 'error' && prev.stateType !== 'error') ||
		(next.length >= prev.length && [...next.failedKeys].some((k) => !prev.failedKeys.has(k))) ||
		(appended && isRowError(last))
	if (newError) return { kind: 'error', classes: 'error', durationMs: 2000 }
	let newForm = !!next.formId && next.formId !== prev.formId
	if ((newForm && isApproval(form)) || (next.question === 'approval' && prev.question !== 'approval'))
		return { kind: 'approval', classes: '', durationMs: 1600 }
	if ((newForm && !isApproval(form)) || (next.question === 'ordinary' && prev.question !== 'ordinary'))
		return { kind: 'question', classes: '', durationMs: 1400 }
	if (appended) {
		let classes = rowClasses(last)
		if (classes) return { kind: 'card', classes, durationMs: 1100 }
	}
	return undefined
}

function ariaLabel(count: number, rest: Resting): string {
	let parts: string[] = []
	if (count > 0) parts.push(`${count} new ${count === 1 ? 'message' : 'messages'}`)
	if (rest.label) parts.push(rest.label)
	return parts.length ? `Scroll to the bottom: ${parts.join(', ')}` : 'Scroll to the bottom'
}

export const toBottom = {
	isApproval,
	isRowError,
	rowClasses,
	missed,
	badge,
	resting,
	tail,
	pulse,
	ariaLabel,
}
