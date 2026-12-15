// A plugin's or codemode EVAL's tool presentation as terminal rows
// (tasks 0hy, sn7, hkf): sub-calls first (streaming live in place), then
// blocks (diffs, code, output), within the row budget.

import { toolPresentation, type PresentationCall, type ToolPresentation } from '../common/tool-presentation.ts'
import { diff } from '../common/diff.ts'
import { titles } from '../common/titles.ts'
import type { Shown as Item } from '../common/transcript.ts'
import type { Verbosity } from '../common/card.ts'
import { colors, type Style } from '../common/colors.ts'
import { settings } from '../common/settings.ts'
import { strings } from '../common/strings.ts'
import { ansi } from './ansi.ts'
import { diffView } from './diff-view.ts'

const shortCallLimit = 8
const collapsedPreviewLines = 20

function errorPaint(text: string, style: Style | undefined): string {
	let errFg = colors.error().fg
	if (ansi.mono() || !errFg) return text
	let on = ansi.sgr({ fg: errFg })
	if (!on) return text
	let back = style?.fg ? ansi.sgr({ fg: style.fg }) : '\x1b[39m'
	return `${on}${text}${back}`
}

function callRow(c: PresentationCall, width: number, style: Style | undefined): string {
	let stamp = titles.clock(c.ts)
	let err = c.status === 'error'
	let mark = err ? `${errorPaint('×', style)} ` : ''
	let leftPrefix = stamp ? `${ansi.quiet(stamp, style)} ${mark}` : mark ? mark : '  '
	let meta = toolPresentation.callMeta(c)
	let rightParts: string[] = []
	if (meta.diff) {
		let add = diffView.paint(`+${meta.diff.added}`, 'add', style)
		let del = diffView.paint(`-${meta.diff.removed}`, 'del', style)
		rightParts.push(`(${add} ${del})`)
	}
	if (meta.note) rightParts.push(ansi.quiet(meta.note, style))
	let right = rightParts.join(' ')
	let rightLen = strings.visLen(right)
	let head = ansi.clean(c.headline)
	if (err && c.error) head += errorPaint(`: ${ansi.clean(c.error)}`, style)
	let left = `${leftPrefix}${head}`
	if (!right) return strings.clipVisual(left, width)
	let gap = 2
	let avail = Math.max(1, width - rightLen - gap)
	let clipped = strings.clipVisual(left, avail)
	let pad = Math.max(1, width - strings.visLen(clipped) - rightLen)
	return `${clipped}${' '.repeat(pad)}${right}`
}

function callRows(calls: PresentationCall[], width: number, style: Style | undefined, limit?: number): string[] {
	let shown = limit !== undefined && calls.length > limit ? calls.slice(0, limit) : calls
	let rows = shown.map((c) => callRow(c, width, style))
	if (limit !== undefined && calls.length > limit) {
		let hidden = calls.length - limit
		rows.push(ansi.quiet(`  … ${hidden} more call${hidden === 1 ? '' : 's'}`, style))
	}
	return rows
}

function lines(presentation: ToolPresentation, output: string, width: number, style: Style | undefined): string[] {
	let out: string[] = []
	if (presentation.calls?.length) out.push(...callRows(presentation.calls, width, style))
	for (let b of presentation.blocks) {
		if (out.length) out.push('')
		let heading = b.path ?? b.label
		if (heading) out.push(...ansi.wrap(ansi.clean(heading), width).map((r) => ansi.quiet(r, style)))
		let raw = toolPresentation.text(b, output).split('\n')
		let kept = b.collapsed && raw.length > collapsedPreviewLines ? raw.slice(0, collapsedPreviewLines) : raw
		for (let line of kept) {
			out.push(
				...ansi
					.wrap(ansi.clean(line), width)
					.map((r) => (b.kind === 'diff' ? diffView.paint(r, diff.tone(line), style) : r)),
			)
		}
		if (b.collapsed && raw.length > collapsedPreviewLines) {
			out.push(ansi.quiet(`… ${raw.length - collapsedPreviewLines} more lines`, style))
		}
	}
	return out
}

// `rows` cut to `max`, saying how many more there are: after the last
// kept row, or on the only one, so a closed card still shows its command.
function cut(rows: string[], max: number, width: number, style: Style | undefined): string[] {
	if (rows.length <= max) return rows
	if (max <= 0) return []
	if (max === 1) {
		let marker = ansi.quiet(`  … ${rows.length - 1} more lines`, style)
		return [strings.clipVisual(rows[0]!, Math.max(1, width - strings.visLen(marker))) + marker]
	}
	let marker = ansi.quiet(`… ${rows.length - max + 1} more lines`, style)
	return [...rows.slice(0, max - 1), strings.clipVisual(marker, width)]
}

// A presented call before its result: its live sub-calls (when streaming
// codemode), else its blocks and live output. With a result, the result
// draws them under the title.
function call(
	item: Item & { type: 'tool' },
	head: string,
	width: number,
	fold: Verbosity,
	result: Item | undefined,
	style: Style | undefined,
): string[] {
	let rows = [head, ...(item.presentationError ? ansi.wrap(ansi.clean(item.presentationError), width) : [])]
	if (result) return rows
	let live = toolPresentation.parseLiveCalls(item.partial)
	if (live?.length) {
		rows.push(...callRows(live, width, style))
		return rows
	}
	if (item.presentation) rows.push(...presentationView.lines(item.presentation, '', width, style))
	if (item.partial) rows.push(...ansi.wrap(ansi.clean(item.partial.replace(/\n$/, '')), width))
	return fold === 'long' ? rows : [head, ...presentationView.cut(rows.slice(1), settings.shortRows() - 1, width, style)]
}

// A presented result shows complete failures followed by its blocks.
// In short mode, codemode calls render their compact sub-call list.
function result(
	item: Item & { type: 'tool-result' },
	out: string,
	width: number,
	max: number,
	style: Style | undefined,
	normal: Style | undefined,
): string[] {
	let rows = item.presentationError ? ansi.wrap(ansi.clean(item.presentationError), width) : []
	if ((item.isError && !toolPresentation.showsError(item.presentation)) || item.interrupted || !item.presentation)
		rows.push(...ansi.wrap(ansi.clean((item.isError ? '× ' : '') + out), width))
	if (item.presentation) {
		if (max !== Infinity && item.presentation.calls?.length) {
			rows.push(...callRows(item.presentation.calls, width, normal ?? style, shortCallLimit))
			return rows
		}
		let blocks = presentationView.lines(item.presentation, item.output, width, style)
		let back = style?.fg ? ansi.sgr({ fg: style.fg }) : '\x1b[39m'
		let color =
			item.isError && normal?.fg && !ansi.mono()
				? (r: string) => ansi.sgr({ fg: normal.fg! }) + r + back
				: (r: string) => r
		rows.push(...blocks.map(color))
	}
	return presentationView.cut(rows, max, width, style)
}

export const presentationView = { callRows, lines, cut, call, result }
