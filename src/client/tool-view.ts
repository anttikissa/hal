// Draws tool calls and their results in the terminal (tasks wm0, ghs,
// 4y4, hyt). A short view is settings.shortRows() rows, title included
// (bash-card.ts draws Bash's); a long view shows all rows. Pure.

import { bashResult } from '../common/bash-result.ts'
import { colors, type Style } from '../common/colors.ts'
import { diff, type DiffSource } from '../common/diff.ts'
import { settings } from '../common/settings.ts'
import { strings } from '../common/strings.ts'
import type { Verbosity } from '../common/card.ts'
import { titles } from '../common/titles.ts'
import { toolDetails } from '../common/tool-details.ts'
import type { Item as Keyed, Shown as Item } from '../common/transcript.ts'
import { ansi } from './ansi.ts'
import { bashCard } from './bash-card.ts'
import { diffView } from './diff-view.ts'
import { itemView, type Look } from './item-view.ts'
import { presentationView } from './tool-presentation.ts'
import { resolve } from 'path'

// Plain header text of a tool call (timestamp + title), for width sizing.
function titleText(item: Item & { type: 'tool' }, look: Look): string {
	let prefix = titles.stamp(item.ts, '')
	if (toolDetails.fullCommand(item.name, item.input)) return prefix + ansi.clean(String(item.input.command))
	let title = look.wait
		? ansi.clean(look.wait.map((p) => (typeof p === 'string' ? p : p.text)).join(''))
		: ansi.clean(
				look.result?.presentation?.title ??
					item.presentation?.title ??
					toolDetails.headline(item.name, item.input, look.result?.output, look.fold === 'long').text,
			)
	return prefix + title
}

// One resolved style for a tool call and its result, so a card never splits colors.
function cardStyle(item: Item & { type: 'tool' }, res?: Item & { type: 'tool-result' }): Style {
	let p = res?.presentation ?? item.presentation
	let readOnly = res?.readOnly ?? item.readOnly
	return itemView.toolStyle(toolDetails.look({ ...item, readOnly }, p), p)
}

// A result's style from its call's card style: same background, output or error text.
function resultStyle(base: Style | undefined, isError?: boolean): Style {
	let { fg, bg, output } = base ?? {}
	if (!fg || !bg) return { fg: (isError ? colors.error() : colors.log()).fg! }
	return { fg: isError ? colors.error().fg! : (output ?? colors.toolOutput(fg)), bg }
}

// A call's rows. Its result's status and the activity cell sit at the
// right of the first row (frame.ref), which look.headerWidth leaves.
// A command shown whole (/help), short, is its one row.
function call(item: Item & { type: 'tool' }, width: number, fold: Verbosity, look: Look): string[] {
	let { command } = item.input
	let prefix = titles.stamp(item.ts, '')
	let hw = look.headerWidth ?? width
	let style = look.style ?? toolView.cardStyle(item, look.result)
	if (toolDetails.fullCommand(item.name, item.input)) {
		if (fold === 'short')
			return [ansi.heading(strings.expandTabs(strings.clipVisual(prefix + ansi.clean(String(command)), hw)), style)]
		return [String(command), ...toolDetails.lines(item.name, item.input)].flatMap((line, i) =>
			ansi.wrap(line, width).map((row) => (i ? bashCard.paint(row, style) : ansi.heading(row, style))),
		)
	}
	let title = look.wait
		? ansi.clean(look.wait.map((p) => (typeof p === 'string' ? p : p.text)).join(''))
		: ansi.clean(
				look.result?.presentation?.title ??
					item.presentation?.title ??
					toolDetails.headline(item.name, item.input, look.result?.output, fold === 'long').text,
			)
	let head = ansi.heading(
		toolView.linked([toolView.unsafe(strings.clipVisual(prefix + title, hw), item, hw)], look.wait)[0]!,
		style,
	)
	if (item.presentation || item.presentationError || look.result?.presentation || look.result?.presentationError) {
		let rows = presentationView.call(item, head, width, fold, look.result, style)
		toolView.heads.set(item, rows.length)
		return rows
	}
	let bash = item.name === 'bash'
	if (fold === 'long') {
		let rows = toolView.linked(ansi.wrap(prefix + title, hw), look.wait)
		rows[0] = toolView.unsafe(rows[0]!, item, hw)
		let partial = item.partial?.replace(/\n$/, '')
		if (partial && look.streamRows !== undefined) partial = partial.split('\n').slice(-look.streamRows).join('\n')
		let details = toolDetails.lines(item.name, item.input)
		if (item.name === 'send' && details.length)
			return [
				...rows.map((row) => ansi.heading(row, style)),
				'',
				...ansi.wrap(ansi.clean(details.join('\n')), width).map(ansi.links),
			]
		if (
			bash &&
			!(typeof item.input.description === 'string' && item.input.description.trim()) &&
			typeof command === 'string' &&
			!command.includes('\n')
		)
			details = details.slice(1)
		return [
			...rows,
			...details.flatMap((line) => ansi.wrap(ansi.clean(line), width)),
			...(partial ? ansi.wrap(ansi.clean(partial), width) : []),
		].map((row, i) => (i < rows.length ? ansi.heading(row, style) : bashCard.paint(row, style)))
	}
	// Running output takes the rows its short result will, so the card
	// keeps its height when the call finishes (task 4y4).
	let n = settings.shortRows()
	let top = [head]
	if (bash) {
		let ms = look.now === undefined || !item.ts ? Infinity : look.now - Date.parse(item.ts)
		let described = typeof item.input.description === 'string' && item.input.description.trim() !== ''
		let shown = described || (typeof command === 'string' && command.trim().includes('\n')) ? command : undefined
		top = bashCard.head(head, shown, width, hw, n, ms, style)
		let commandRows = typeof command === 'string' ? command.split('\n').length : 0
		// Declared files and other details while a row stays for output.
		for (let line of toolDetails.lines(item.name, item.input).slice(commandRows))
			if (top.length < n - 1)
				top.push(bashCard.paint(strings.expandTabs(strings.clipVisual(ansi.clean(line), width)), style))
	}
	toolView.heads.set(item, top.length)
	let room = n - top.length
	let live =
		room > 0 && item.partial
			? item.partial
					.replace(/\n$/, '')
					.split('\n')
					.slice(-room)
					.flatMap((line) => ansi.wrap(ansi.clean(line), width, false))
					.slice(-room)
			: []
	return [...top, ...live.map((row) => bashCard.paint(row, style))]
}

// A result's rows: `call` the id of the bash call it answers (its output
// is a bash display), `tool` the call's name when drawn under it. A
// whole command's result (look.full) draws nothing under its short call;
// apart, its header row stays, for its time, link and status.
function result(
	item: Item & { type: 'tool-result' },
	width: number,
	fold: Verbosity,
	look: Look,
	session: string | undefined,
	call: string | undefined,
	tool: string | undefined,
): string[] {
	if (tool === 'send' && toolDetails.confirmation(item)) return []
	// A canceled call's note to the model: the title says "(canceled)".
	let out =
		item.interrupted === 'canceled'
			? ''
			: call
				? bashResult.display(item.output, !!item.interrupted, item.id)
				: bashResult.trim(item.output)
	let style = look.style ?? itemView.itemStyle(item, tool)
	let stamp = tool ? titles.resultTime(look.call?.ts, item.ts) : ''
	let inset = stamp ? strings.visLen(stamp) + 1 : 0
	let outputWidth = Math.max(1, width - inset)
	if (
		tool &&
		((fold === 'short' && look.full) || (!out && !item.isError && !item.presentation && !item.presentationError))
	)
		return []
	if (tool && (item.presentation || item.presentationError)) {
		let max = fold === 'long' ? Infinity : settings.shortRows() - (look.head ?? 1)
		let normal = look.baseStyle
			? toolView.resultStyle(look.baseStyle, false)
			: itemView.itemStyle({ ...item, isError: false }, tool)
		return presentationView
			.result(item, out, outputWidth, max, style, normal)
			.map((row, i) => (stamp ? (i ? ' '.repeat(inset) : `${stamp} `) : '') + row)
	}
	// Apart from its call, a result leads with a "Result of:" row, which
	// counts toward its short rows like a call's title; frame.itemRows
	// puts its status and its call's link there.
	let title = !tool && look.call?.title ? `Result of: ${ansi.clean(look.call.title)}` : undefined
	let status = stamp ? toolView.resultStatus(item, !!call, style, undefined, false, Math.floor(width / 2)) : ''
	let head = title && ansi.heading(strings.clipVisual(titles.stamp(item.ts, title), look.headerWidth ?? width), style)
	let max = look.full
		? Infinity
		: fold === 'long'
			? toolView.openRows
			: settings.shortRows() - (tool ? (look.head ?? 1) : head ? 1 : 0)
	if (look.streamRows !== undefined) max = Math.min(max, Math.max(1, look.streamRows - 1))
	if (max <= 0) return head ? [head] : []
	// An attached EDIT result shows its diff in diff colors; running
	// output apart from its call (task 5gn), its last lines.
	let painted = tool && item.diff,
		lines = (painted || out).split('\n'),
		tones: ReturnType<typeof diff.tone>[] = []
	if ((item as { live?: boolean }).live && max !== Infinity) lines = lines.slice(-max)
	let live = (item as { live?: boolean }).live
	let rows: string[] = [],
		used = 0
	while (!live && used < lines.length && rows.length <= max) {
		let line = lines[used++]!,
			wrapped = ansi.wrap(line.slice(0, (max + 1) * outputWidth * 4), outputWidth, false)
		if (fold === 'short' && !line.trim()) continue
		rows.push(...wrapped)
		tones.push(...wrapped.map(() => diff.tone(line)))
	}
	let shown = live
		? lines
				.flatMap((line) => ansi.wrap(line.slice(-Math.max(1, max) * outputWidth * 4), outputWidth, false))
				.slice(-max)
		: rows.slice(0, max)
	let rest = lines.slice(used).filter((line) => fold !== 'short' || line.trim()),
		rowsOf = (line: string) =>
			rest.length > 1e4
				? Math.max(1, Math.ceil(strings.visLen(line) / outputWidth))
				: ansi.wrap(line, outputWidth, false).length
	let more = live ? 0 : rows.length - shown.length + rest.reduce((n, line) => n + rowsOf(line), 0)
	let res = shown.map((l, i) => {
		let prefix = !i && item.isError ? '× ' : ''
		if (stamp) prefix = (i ? ' '.repeat(inset) : `${stamp} `) + prefix
		// Apart from its call, a result is its own block: it leads with its time.
		if (!i && !tool && !title) prefix = titles.stamp(item.ts, prefix)
		let text = strings.clipVisual(prefix + l, width)
		let line = painted ? diffView.paint(text, tones[i]!, style) : tool || look.call ? text : ansi.quiet(text, style)
		return !i && status ? itemView.right(line, status, width) : line
	})
	if (more) {
		let marker = ansi.quiet(
			`… ${more} more lines${fold === 'long' ? ` in ${toolView.fullAt(item.output, session, (item as Partial<Keyed>).key)}` : ''}`,
			style,
		)
		let last = res.at(-1)!
		// A short card keeps its rows: the marker cuts its last row, unless
		// that row holds the status.
		let short = fold === 'short' && !(res.length === 1 && (status || (!head && (look.headerWidth ?? width) < width)))
		if (short || strings.visLen(last) + 2 + strings.visLen(marker) <= width)
			res[res.length - 1] = itemView.right(last, marker, width)
		else res.push(marker)
	}
	if (head) res.unshift(head)
	return res
}

// A flagged call's title row with an italic "unsafe to stop" in the
// title's own color, never red (task ker); clipped to make room.
function unsafe(row: string, item: Item & { type: 'tool' }, width: number): string {
	let label = 'unsafe to stop'
	if (!toolDetails.unsafe(item.name, item.input) || width < 3 * label.length) return row
	return `${strings.clipVisual(row, width - label.length - 2)}  \x1b[3m${label}\x1b[23m`
}

// `rows` with each linked part (toolDetails.waiting) linked to the web
// app where it first appears whole.
function linked(rows: string[], parts?: (string | { href: string; text: string })[]): string[] {
	for (let p of parts ?? []) {
		if (typeof p === 'string') continue
		let whole = new RegExp(`(?<![\\w#-])${p.text}(?![\\w-])`)
		let i = rows.findIndex((row) => whole.test(row))
		if (i >= 0) rows[i] = rows[i]!.replace(whole, `\x1b]8;;${ansi.webUrl(p.href)}\x07${p.text}${ansi.LINK_OFF}`)
	}
	return rows
}

// `text` in the exit color, then back to `style`'s.
function exitColor(text: string, style: Style | undefined): string {
	if (ansi.mono()) return text
	if (text === 'exit 0') return ansi.quiet(text, style)
	return (
		ansi.sgr({ fg: text === 'exit 1' ? colors.exit().neutralFg! : colors.exit().fg! }) +
		text +
		(style?.fg ? ansi.sgr({ fg: style.fg }) : '\x1b[39m')
	)
}

// The status after a tool card's title (task wm0), quiet: a nonzero
// exit in the exit color, then the output's `lines` when the card hides
// them all, then the time, out of `limit` when the call has one
// (1.4s / 900s); '' with none of them.
function status(
	exit: string | undefined,
	time: string | undefined,
	style: Style | undefined,
	limit?: string,
	lines = 0,
): string {
	if (limit && time !== '') time = `${time ?? '0s'} / ${limit}`
	let rest = [lines ? `${lines} line${lines === 1 ? '' : 's'}` : '', time].filter(Boolean).join(', ')
	if (!exit && !rest) return ''
	if (!exit) return ansi.quiet(`(${rest})`, style)
	return ansi.quiet('(', style) + toolView.exitColor(exit, style) + ansi.quiet(rest ? `, ${rest})` : ')', style)
}

// A finished call's status from its result; `bash`: a bash call's.
// Steering's "(canceled)" or "(stopped, 50.2s)" is quiet: no failure.
// `hidden`: its card shows no output, so the status counts its lines.
// `room`: columns available for a diff status before omitting line ranges.
function resultStatus(
	item: DiffSource & { ms?: number; interrupted?: 'canceled' | 'stopped' },
	bash: boolean,
	style: Style | undefined,
	limit?: string,
	hidden = false,
	room?: number,
): string {
	let text = bashResult.interrupted(item)
	if (text) return ansi.quiet(`(${text})`, style)
	let stats = diff.resultStats(item)
	if (stats) {
		let time = bashResult.duration(item.ms)
		let full = diffView.status(stats, style, time, true)
		if (room === undefined || !stats.lines || strings.visLen(full) <= room) return full
		return diffView.status(stats, style, time, false)
	}
	let out = hidden ? (bash ? bashResult.display(item.output) : bashResult.trim(item.output)).replace(/\n$/, '') : ''
	return toolView.status(
		bashResult.failure(item, bash),
		bashResult.duration(item.ms),
		style,
		limit,
		out ? out.split('\n').length : 0,
	)
}

// Where an open result's whole output is: the file its cut note names,
// else its line in the session's history file.
function fullAt(output: string, session: string | undefined, key = ''): string {
	let cut = /cat (\S+)\]\s*$/.exec(output)?.[1]
	if (cut) return cut
	let path = `${toolView.home}/sessions/${session ?? '?'}/history.asonl`
	if (process.env.HOME && path.startsWith(process.env.HOME + '/')) path = '~' + path.slice(process.env.HOME.length)
	return `${path} line ${/^\d+/.exec(key)?.[0] ?? '?'}`
}

export const toolView = {
	// Rows of an open result before its cut marker.
	openRows: 200,
	// A short call's rows before its output, for its result (frame.ts).
	heads: new WeakMap<object, number>(),
	// The Hal home for paths shown; main.ts sets hal --home.
	home: resolve(import.meta.dir, '../..'),
	cardStyle,
	resultStyle,
	titleText,
	call,
	result,
	unsafe,
	linked,
	exitColor,
	status,
	resultStatus,
	fullAt,
}
