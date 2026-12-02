// Formats EVAL codemode sub-call headlines, live stream chunks, mid-script
// error summaries and ToolPresentation cards (task hkf) for terminal and web.
import type { ToolCallBlock } from '../common/blocks.ts'
import { diff } from '../common/diff.ts'
import { strings } from '../common/strings.ts'
import { toolDetails } from '../common/tool-details.ts'
import {
	toolPresentation,
	type LiveCallEvent,
	type PresentationBlock,
	type PresentationCall,
	type ToolPresentation,
} from '../common/tool-presentation.ts'

export type SubCall = PresentationCall & {
	readOnly?: boolean
}

export type SubCallEvent = { op: 'start'; call: SubCall } | { op: 'end'; call: SubCall }

function readTarget(entry: Record<string, unknown>): string | undefined {
	let target = entry.path ?? entry.url
	if (typeof target !== 'string' || !target.trim()) return undefined
	let base = target.replace(/\s+/g, ' ').trim()
	let offset = typeof entry.offset === 'number' ? entry.offset : undefined
	let limit = typeof entry.limit === 'number' ? entry.limit : undefined
	if (offset !== undefined) {
		if (limit !== undefined && limit > 0) return `${base}:${offset}-${offset + limit - 1}`
		return `${base}:${offset}-`
	}
	if (limit !== undefined && limit > 0) return `${base}:1-${limit}`
	return base
}

function headline(call: ToolCallBlock, alias?: string): string {
	if (call.name === 'read') {
		let input = call.input
		if (Array.isArray(input.paths)) {
			let parts = input.paths
				.map((p) =>
					typeof p === 'string' ? p : p && typeof p === 'object' ? readTarget(p as Record<string, unknown>) : undefined,
				)
				.filter((s): s is string => !!s)
			if (parts.length) return `read ${parts.join(', ')}`
		}
		let single = readTarget(input)
		if (single) return `read ${single}`
	}
	let base = toolDetails.headline(call.name, call.input).text
	if ((alias === 'write' || alias === 'write_file') && base.startsWith('edit ')) return `write ${base.slice(5)}`
	return base
}

function applyDiffStats(entry: SubCall, output: string): void {
	let s = diff.stats(output)
	let added = s.added
	// Whole-file writes/creates return numbered lines (N: ...) without +/- prefixes.
	for (let line of output.split('\n')) if (/^\d+: /.test(line)) added++
	if (added || s.removed) {
		entry.added = added
		entry.removed = s.removed
	}
}

function liveChunk(ev: SubCallEvent): string {
	let c = ev.call
	let wire: LiveCallEvent =
		ev.op === 'start'
			? {
					op: 'start',
					id: c.id,
					name: c.name,
					headline: c.headline,
					...(c.ts && { ts: c.ts }),
					...(c.background && { background: true }),
				}
			: {
					op: 'end',
					id: c.id,
					status: c.status === 'error' ? 'error' : 'done',
					...(c.ms !== undefined && { ms: c.ms }),
					...(c.added !== undefined && { added: c.added }),
					...(c.removed !== undefined && { removed: c.removed }),
					...(c.background && { background: true }),
					...(c.error !== undefined && { error: c.error }),
				}
	return toolPresentation.encodeLiveCall(wire)
}

function formatLine(entry: SubCall): string {
	let meta = toolPresentation.callMeta(entry)
	let parts: string[] = []
	if (meta.diff) parts.push(`(+${meta.diff.added} -${meta.diff.removed})`)
	if (meta.note) parts.push(meta.note)
	let suffix = parts.length ? ` ${parts.join(' ')}` : ''
	if (entry.status === 'error') {
		let err = entry.error ? `: ${strings.sliceText(entry.error, 0, 140)}` : ''
		return `× ${entry.headline}${err}${suffix}`
	}
	return `> ${entry.headline}${suffix}`
}

function errorPrefix(calls: SubCall[]): string {
	if (!calls.length) return ''
	let done = calls.filter((c) => c.status === 'done')
	let lines = calls.map((c, i) => `  ${i + 1}. ${formatLine(c)}`)
	let note = done.length
		? `${done.length} sub-call${done.length === 1 ? '' : 's'} already completed before error`
		: 'sub-calls attempted'
	return `[${note}:\n${lines.join('\n')}]\n\n`
}

function summaryCounts(calls: SubCall[]): string {
	let counts = new Map<string, number>()
	for (let c of calls) counts.set(c.name, (counts.get(c.name) ?? 0) + 1)
	return [...counts.entries()].map(([name, n]) => `${n} ${name}`).join(', ')
}

function toPresentationCall(c: SubCall): PresentationCall {
	return {
		id: c.id,
		name: c.name,
		headline: c.headline,
		...(c.ts && { ts: c.ts }),
		...(c.status && c.status !== 'running' && { status: c.status }),
		...(c.ms !== undefined && { ms: c.ms }),
		...(c.added !== undefined && { added: c.added }),
		...(c.removed !== undefined && { removed: c.removed }),
		...(c.background && { background: true }),
		...(c.error !== undefined && { error: c.error }),
		...(c.diff !== undefined && { diff: c.diff }),
	}
}

// Builds the EVAL card presentation: structured sub-calls at top level,
// edit diffs inline in long view, and Code tucked behind a disclosure.
// tools.run appends the final Output block (inline if short, collapsed if big).
function presentation(code: string, description: string | undefined, calls: SubCall[]): ToolPresentation {
	let counts = summaryCounts(calls)
	let title = description
		? counts
			? `eval ${description} (${counts})`
			: `eval ${description}`
		: counts
			? `eval ${counts}`
			: 'eval'
	let readOnly = calls.length > 0 && calls.every((c) => c.readOnly === true)
	let blocks: PresentationBlock[] = []
	for (let c of calls) if (c.diff) blocks.push({ kind: 'diff', path: c.headline, text: c.diff })
	blocks.push({ kind: 'code', language: 'typescript', label: 'Code', collapsed: true, text: code })
	return {
		title,
		blocks,
		...(calls.length && { calls: calls.map(toPresentationCall) }),
		readOnly,
	}
}

export const evalCard = {
	headline,
	applyDiffStats,
	liveChunk,
	formatLine,
	errorPrefix,
	presentation,
}
