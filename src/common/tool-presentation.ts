// Lets a tool show its result as titled text, code and diff blocks
// instead of raw output. A block holds its text or a range of the
// output; check() rejects a malformed presentation.
// The look rides along so history replays it without the plugin (task
// m3a): `hue` colors the card at the shared vivid levels (colors.cardHue),
// else `readOnly` picks the read or side-effect color.
import { bashResult } from './bash-result.ts'

const slowCallMs = 300

export type PresentationCall = {
	id: string
	ts?: string
	name: string
	headline: string
	status?: 'running' | 'done' | 'error'
	ms?: number
	added?: number
	removed?: number
	background?: boolean
	error?: string
	diff?: string
}
export type PresentationBlock = {
	kind: 'text' | 'code' | 'diff'
	path?: string
	label?: string
	collapsed?: boolean
	language?: string
	text: string | { from: number; to: number }
}
export type ToolPresentation = {
	title: string
	blocks: PresentationBlock[]
	calls?: PresentationCall[]
	hue?: number
	readOnly?: boolean
}
export type LiveCallEvent =
	| { op: 'start'; id: string; ts?: string; name: string; headline: string; background?: boolean }
	| {
			op: 'end'
			id: string
			status: 'done' | 'error'
			ms?: number
			added?: number
			removed?: number
			background?: boolean
			error?: string
	  }

const livePrefix = '\x1e'

function check(value: unknown, output = ''): void {
	let p = value as ToolPresentation
	if (!p || typeof p !== 'object' || typeof p.title !== 'string' || !p.title.trim() || !Array.isArray(p.blocks))
		throw new Error('Invalid tool presentation: expected title and blocks')
	if (p.hue !== undefined && !(Number.isFinite(p.hue) && p.hue >= 0 && p.hue < 360))
		throw new Error(`Invalid tool presentation hue ${p.hue}: expected 0 <= hue < 360`)
	if (p.readOnly !== undefined && typeof p.readOnly !== 'boolean')
		throw new Error('Invalid tool presentation readOnly: expected a boolean')
	if (p.calls !== undefined) {
		if (!Array.isArray(p.calls)) throw new Error('Invalid tool presentation calls')
		for (let c of p.calls) {
			if (
				!c ||
				typeof c !== 'object' ||
				typeof c.id !== 'string' ||
				typeof c.name !== 'string' ||
				typeof c.headline !== 'string'
			)
				throw new Error('Invalid tool presentation call')
		}
	}
	for (let b of p.blocks) {
		if (
			!b ||
			!['text', 'code', 'diff'].includes(b.kind) ||
			(b.path !== undefined && typeof b.path !== 'string') ||
			(b.label !== undefined && typeof b.label !== 'string') ||
			(b.collapsed !== undefined && typeof b.collapsed !== 'boolean') ||
			(b.language !== undefined && typeof b.language !== 'string')
		)
			throw new Error('Invalid tool presentation block')
		if (typeof b.text === 'string') continue
		let r = b.text
		if (
			!r ||
			!Number.isSafeInteger(r.from) ||
			!Number.isSafeInteger(r.to) ||
			r.from < 0 ||
			r.to < r.from ||
			r.to > output.length
		)
			throw new Error('Invalid tool presentation output range')
	}
}

function access(readOnly: boolean): string {
	return `${livePrefix}${JSON.stringify({ readOnly })}\n`
}

function liveAccess(partial?: string): boolean | undefined {
	if (partial?.includes(access(false))) return false
	if (partial?.includes(access(true))) return true
}

function encodeLiveCall(ev: LiveCallEvent): string {
	return `${livePrefix}${JSON.stringify(ev)}\n`
}

function parseLiveCalls(partial: string | undefined): PresentationCall[] | undefined {
	if (!partial || !partial.includes(livePrefix)) return undefined
	let list: PresentationCall[] = []
	let byId = new Map<string, PresentationCall>()
	for (let line of partial.split('\n')) {
		if (!line.startsWith(livePrefix)) continue
		let ev: LiveCallEvent
		try {
			ev = JSON.parse(line.slice(1))
		} catch {
			continue
		}
		if (!ev || typeof ev.id !== 'string') continue
		if (ev.op === 'start') {
			let existing = byId.get(ev.id)
			if (existing) continue
			let item: PresentationCall = {
				id: ev.id,
				name: ev.name,
				headline: ev.headline,
				status: 'running',
				...(ev.ts && { ts: ev.ts }),
				...(ev.background && { background: true }),
			}
			byId.set(ev.id, item)
			list.push(item)
		} else if (ev.op === 'end') {
			let item = byId.get(ev.id)
			if (!item) continue
			item.status = ev.status
			if (ev.ms !== undefined) item.ms = ev.ms
			if (ev.added !== undefined) item.added = ev.added
			if (ev.removed !== undefined) item.removed = ev.removed
			if (ev.background) item.background = true
			if (ev.error !== undefined) item.error = ev.error
		}
	}
	return list.length ? list : undefined
}

function formatDuration(ms: number | undefined): string | undefined {
	if (ms === undefined || ms < 0) return undefined
	return ms < 1000 ? `${Math.round(ms)}ms` : bashResult.duration(ms)
}

function callMeta(c: PresentationCall): {
	diff?: { added: number; removed: number }
	note?: string
	hoverNote?: string
} {
	let diff =
		c.added !== undefined || c.removed !== undefined ? { added: c.added ?? 0, removed: c.removed ?? 0 } : undefined
	let parts: string[] = []
	if (c.background) parts.push('background')
	let dur = formatDuration(c.ms)
	let slow = c.ms !== undefined && c.ms >= slowCallMs
	if (dur && slow) parts.push(dur)
	else if (c.status === 'running' && !c.background) parts.push('...')
	let hoverNote = dur && !slow && !c.background && c.status !== 'running' ? `(${dur})` : undefined
	return {
		...(diff && { diff }),
		...(parts.length && { note: `(${parts.join('; ')})` }),
		...(hoverNote && { hoverNote }),
	}
}

// A failed sub-call's red row shows the failure, so the full error
// text can wait in the collapsed Output block.
function showsError(p: ToolPresentation | undefined): boolean {
	return !!p?.calls?.some((c) => c.status === 'error')
}

function text(block: PresentationBlock, output = ''): string {
	return typeof block.text === 'string' ? block.text : output.slice(block.text.from, block.text.to)
}

// Replaces `old` in `output` with `next`, moving the presentation's
// output ranges with the text so they still cover the same output.
function replace(
	output: string,
	presentation: ToolPresentation | undefined,
	old: string,
	next: string,
): { output: string; presentation?: ToolPresentation } {
	let at = output.indexOf(old)
	if (at < 0) return { output, presentation }
	let move = (p: number) =>
		p <= at ? p : p >= at + old.length ? p + next.length - old.length : Math.min(p, at + next.length)
	return {
		output: output.slice(0, at) + next + output.slice(at + old.length),
		presentation: presentation && {
			...presentation,
			blocks: presentation.blocks.map((b) =>
				typeof b.text === 'string' ? b : { ...b, text: { from: move(b.text.from), to: move(b.text.to) } },
			),
		},
	}
}

export const toolPresentation = {
	access,
	liveAccess,
	check,
	text,
	replace,
	encodeLiveCall,
	parseLiveCalls,
	callMeta,
	showsError,
}
