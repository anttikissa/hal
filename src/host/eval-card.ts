// Formats EVAL codemode sub-call lines, mid-script error summaries and
// ToolPresentation cards (task hkf) for both terminal and web.
import { strings } from '../common/strings.ts'
import type { PresentationBlock, ToolPresentation } from '../common/tool-presentation.ts'

export type SubCall = {
	name: string
	headline: string
	ms: number
	isError?: boolean
	error?: string
	diff?: string
}

function formatLine(entry: SubCall): string {
	let time = entry.ms >= 1000 ? ` (${(entry.ms / 1000).toFixed(1)}s)` : ''
	if (entry.isError) {
		let err = entry.error ? `: ${strings.sliceText(entry.error, 0, 140)}` : ''
		return `× ${entry.headline}${err}${time}`
	}
	return `> ${entry.headline}${time}`
}

function errorPrefix(calls: SubCall[]): string {
	if (!calls.length) return ''
	let done = calls.filter((c) => !c.isError)
	let lines = calls.map((c, i) => `  ${i + 1}. ${formatLine(c)}`)
	let note = done.length
		? `${done.length} sub-call${done.length === 1 ? '' : 's'} already completed before error`
		: 'sub-calls attempted'
	return `[${note}:\n${lines.join('\n')}]\n\n`
}

// Builds the EVAL card presentation in code -> sub-calls -> diffs order;
// tools.run appends the final output range block after tools.cap.
function presentation(code: string, description: string | undefined, calls: SubCall[]): ToolPresentation {
	let count = calls.length
	let suffix = count ? ` (${count} call${count === 1 ? '' : 's'})` : ''
	let title = description
		? `eval ${description}${suffix}`
		: count
			? `eval ${count} call${count === 1 ? '' : 's'}`
			: 'eval'
	let blocks: PresentationBlock[] = [{ kind: 'code', language: 'typescript', text: code }]
	if (count) blocks.push({ kind: 'text', text: calls.map(formatLine).join('\n') })
	for (let c of calls) if (c.diff) blocks.push({ kind: 'diff', text: c.diff })
	return { title, blocks, readOnly: false }
}

export const evalCard = {
	formatLine,
	errorPrefix,
	presentation,
}
