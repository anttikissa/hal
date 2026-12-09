// The text the model reads in provider input rebuilt from history
// (replay.ts): prompt headers and framing, a call as native-tool text,
// and what it is told of hosted calls or calls with no result.

import type { HostedToolBlock, ToolCallBlock, UserText } from './blocks.ts'
import { ason } from './ason.ts'
import { titles } from './titles.ts'
import { usageWindows } from './usage-windows.ts'
import type { TurnStatus } from './replay.ts'

// Providers see one tool, `tool` (task 3fv): a call goes back as the
// text the model wrote (an unresolved one as its cmd), and a call from
// before the one native tool as the equivalent NAME { fields } text.
function asNative(b: ToolCallBlock): ToolCallBlock {
	let text =
		b.cmd ??
		(b.name === 'tool' && typeof b.input.cmd === 'string'
			? b.input.cmd
			: `${b.name.toUpperCase()} ${ason.stringify(b.input, 'short')}`)
	return { type: 'tool_call', id: b.id, name: 'tool', input: { cmd: text } }
}

// Told on the user side: as assistant text the model copied it and
// faked searches it never ran (session 49-woo).
function hosted(b: HostedToolBlock): string {
	let ran = b.isError ? 'failed' : 'ran'
	return `<hal-note>Your ${b.name} ${ran} on the provider: ${ason.stringify(b.input, 'short')}\n${b.output}</hal-note>`
}

// A prompt text as the model reads it, below its header: a next-round
// message also says it needn't drop its work for it.
function framed(b: UserText, timeZone?: string): string {
	let text =
		b.queuedAt === undefined
			? b.text
			: `<hal-note>Message was queued at ${timeZone ? usageWindows.iso(b.queuedAt, timeZone) : b.queuedAt}, ${b.afterQuestion ? 'before your question. Take it as the answer if it fits; ask again only if it leaves the choice open.' : 'take that into account when reading it.'}</hal-note>\n${b.text}`
	return b.advisory ? `${replayText.nextRoundNotice}\n${text}` : text
}

// A prompt text's kind letter, as the transcript shows it (task 9p).
function letter(b: UserText): string {
	return b.from === undefined ? (b.origin === 'model' ? 's' : 'u') : b.label?.startsWith('bash ') ? 's' : 'm'
}

// The transcript header's tags for a prompt text (task c2t); none for a plain prompt.
function tags(b: UserText, timeZone?: string): string[] {
	return [
		b.from !== undefined
			? `message from ${titles.address(b.label ?? b.from)}`
			: b.origin === 'model'
				? 'Hal'
				: undefined,
		b.generatingCommand && `/${b.generatingCommand} continuation`,
		b.delivery === 'now' && 'steering',
		b.delivery === 'next-round' && !b.advisory && 'soft-steering',
		b.queuedAt !== undefined && `queued at ${replayText.parts(b.queuedAt, timeZone).time}`,
		b.advisory && 'next round',
	].filter((t): t is string => !!t)
}

const clockFormatters = new Map<string, Intl.DateTimeFormat>()
function clockFormatter(timeZone: string): Intl.DateTimeFormat | undefined {
	let cached = clockFormatters.get(timeZone)
	if (cached) return cached
	try {
		let fmt = new Intl.DateTimeFormat('en-US', {
			timeZone,
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			hourCycle: 'h23',
		})
		if (clockFormatters.size > 64) clockFormatters.clear()
		clockFormatters.set(timeZone, fmt)
		return fmt
	} catch {
		return undefined
	}
}

function parts(ts: string, timeZone?: string): { day: string; time: string } {
	let d = new Date(ts)
	let fmt = timeZone ? clockFormatter(timeZone) : undefined
	if (!fmt) {
		let two = (n: number) => String(n).padStart(2, '0')
		return {
			day: `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`,
			time: `${two(d.getHours())}:${two(d.getMinutes())}`,
		}
	}
	let list = fmt.formatToParts(d)
	let get = (type: Intl.DateTimeFormatPartTypes) => list.find((p) => p.type === type)?.value ?? ''
	return {
		day: `${get('year')}-${get('month')}-${get('day')}`,
		time: `${get('hour')}:${get('minute')}`,
	}
}

// Local wall-clock HH:MM of an ISO timestamp, as YYYY-MM-DD HH:MM if
// its date differs from that of `prev`, the last stamped prompt's (or
// there is none), so a stamp past midnight isn't read as a stale date.
function clock(ts: string, prev?: string, timeZone?: string): string {
	let now = replayText.parts(ts, timeZone)
	let prevDay = prev === undefined ? undefined : replayText.parts(prev, timeZone).day
	return prevDay === now.day ? now.time : `${now.day} ${now.time}`
}

// Stateful header builder for replay (task c2t): tracks the last stamped
// calendar day across timezone changes so a stamp whose rendered date
// differs always includes YYYY-MM-DD.
function stamper() {
	let stampedDay: string | undefined
	return (ts: string, id: string, tags: (string | undefined)[] = [], wrote: string[] = [], timeZone?: string) => {
		let list = [...tags.filter((t): t is string => !!t), ...(wrote.length ? [`you wrote ${wrote.join(' ')}`] : [])]
		let { day, time } = replayText.parts(ts, timeZone)
		let stamp = stampedDay === day ? time : `${day} ${time}`
		stampedDay = day
		return `[${stamp}${id ? ` ${id}` : ''}${list.map((t) => `; ${t}`).join('')}]`
	}
}

// What the model is told about a call with no recorded result. A host
// that went away, or a pause, may have cut it off mid-run.
function missingResult(status: TurnStatus | undefined): string {
	if (status === 'interrupted' || status === 'paused')
		return 'No result: the turn was interrupted, so this tool call may or may not have run.'
	return `Tool call did not run: the turn ${status ?? 'ended'}.`
}

export const replayText = {
	// Told with a next-round message delivered while the model works.
	nextRoundNotice:
		'<hal-note>Another session sent this while you were working. No need to stop your task for it.</hal-note>',
	asNative,
	hosted,
	framed,
	letter,
	tags,
	parts,
	clock,
	stamper,
	missingResult,
}
