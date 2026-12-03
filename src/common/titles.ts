// What a block's header says (task hp): its local time and who wrote
// it, the same words in the terminal and on the web. Background
// command completion wording belongs here (task 778); stored labels stay intact.
// Tasks: rqq.

import type { Shown } from './transcript.ts'
import { bashResult } from './bash-result.ts'
import { card } from './card.ts'
import { forms } from './forms.ts'
import { summary } from './summary.ts'

// Names sent by the host's cached models.dev catalog; fall back to the
// complete id, never a guessed marketing name.
function modelName(id: string): string {
	return titles.names[id] ?? id
}

// The name where space is tight (task r7r): Claude and GPT only, the
// most used; 'Claude Opus 5.5' → 'Opus 5.5', 'GPT-6.1 Sol' → 'Sol 6.1'.
function shortName(id: string, name = titles.modelName(id)): string {
	return name.replace(/^Claude (?=\S)/, '').replace(/^GPT-([\d.]+) (Sol|Luna|Terra|Astra|Codex)$/, '$2 $1')
}

// '<name> <effort>', the effort left out at the model's default.
function modelLabel(id: string, effort?: string, full = false): string {
	let name = full ? titles.modelName(id) : titles.shortName(id)
	return effort && effort !== titles.defaults[id] ? `${name} ${effort}` : name
}

// Spawn slots left (task r92): 1–8 as a braille pile filled from the
// bottom, ⡀ … ⣿; above 8 the plain number; 0 nothing.
function budget(slots: number): string {
	return slots > 8 ? String(slots) : slots >= 1 ? '⡀⣀⣄⣤⣦⣶⣷⣿'[slots - 1]! : ''
}

function learn(event: { names: Record<string, string>; defaults?: Record<string, string> }): void {
	Object.assign(titles.names, event.names)
	Object.assign(titles.defaults, event.defaults)
}

// Local HH:MM of an ISO time: 'Yesterday, Oct 2, HH:MM' yesterday,
// 'Oct 2, HH:MM' before, 'Oct 2, 2025, HH:MM' in another year; '' without
// one. Memoized per minute string until the next full repaint: midnight
// alone rewrites no scrollback (which would clear the terminal), but a
// repaint that clears it anyway (Ctrl-L, a tab switch, the first key of
// a new day) forgets the memo, so its headers are dated. A long
// history's headers share few parses (the startup budget, kn).
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const times = new Map<string, string>()
let timesDay = new Date().toDateString()
function forgetTimes(): void {
	times.clear()
	timesDay = new Date().toDateString()
}
// The memo was made on an earlier day: some headers lack their date.
function stale(): boolean {
	return timesDay !== new Date().toDateString()
}
function time(ts: string | undefined): string {
	titles.track?.()
	if (ts === undefined) return ''
	let key = ts.endsWith('Z') ? ts.slice(0, 16) : ts
	let hit = times.get(key)
	if (hit !== undefined) return hit
	let now = new Date()
	let d = new Date(ts)
	let t = Number.isNaN(d.getTime())
		? ''
		: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
	if (t && d.toDateString() !== now.toDateString()) {
		let day = `${months[d.getMonth()]} ${d.getDate()}`
		if (d.getFullYear() !== now.getFullYear()) day += `, ${d.getFullYear()}`
		let yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString()
		t = `${d.toDateString() === yesterday ? 'Yesterday, ' : ''}${day}, ${t}`
	}
	times.set(key, t)
	return t
}

// Exact local HH:MM:SS (plus end time and duration when known) for hover tooltips.
function exactTime(ts: string | undefined, ms?: number): string | undefined {
	if (!ts) return undefined
	let d = new Date(ts)
	if (Number.isNaN(d.getTime())) return undefined
	let clock = (x: Date) =>
		`${String(x.getHours()).padStart(2, '0')}:${String(x.getMinutes()).padStart(2, '0')}:${String(x.getSeconds()).padStart(2, '0')}`
	let start = clock(d)
	let now = new Date()
	let prefix = ''
	if (d.toDateString() !== now.toDateString()) {
		let day = `${months[d.getMonth()]} ${d.getDate()}`
		if (d.getFullYear() !== now.getFullYear()) day += `, ${d.getFullYear()}`
		let yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString()
		prefix = `${d.toDateString() === yesterday ? 'Yesterday, ' : ''}${day}, `
	}
	if (ms === undefined || ms < 0) return `${prefix}${start}`
	let dur = ms < 1000 ? `${Math.round(ms)}ms` : bashResult.duration(ms)!
	let end = clock(new Date(d.getTime() + ms))
	return end !== start ? `${prefix}${start} - ${end} (${dur})` : `${prefix}${start} (${dur})`
}

function resultTime(call: string | undefined, result: string | undefined): string {
	let time = titles.time(result)
	return time === titles.time(call) ? '' : time
}

// A one-row block's text behind its time: '10:52 Paused.'.
function stamp(ts: string | undefined, text: string): string {
	let t = titles.time(ts)
	return t ? `${t} ${text}` : text
}

// A turn end's row: '10:52 Paused.', '10:52 Tab closed.'.
function ended(ts: string | undefined, status: string, reason?: string): string {
	if (reason === 'tab closed') return stamp(ts, 'Tab closed.')
	let why = reason ? `: ${reason.replace(/\.$/, '')}` : ''
	return stamp(ts, `${status[0]!.toUpperCase()}${status.slice(1)}${why}.`)
}

// 'who (a, b)': a sender and its tags, or the sender alone.
function tagged(who: string, tags: (string | false | undefined)[]): string {
	let list = tags.filter((t) => t)
	return list.length ? `${who} (${list.join(', ')})` : who
}

// A recorded tabs.label without middle dots; a short card address
// retains the send-time tab and id, while details also keep the name.
function address(label: string, short = false): string {
	let [first, id, ...name] = label.split(' · ')
	if (!id) return label
	let who = /^tab \d+$/.test(first!) ? `${first} (${id})` : first!
	let rest = /^tab \d+$/.test(first!) ? name : [id, ...name]
	return !short && rest.length ? `${who}, ${rest.join(', ')}` : who
}

function messageHead(item: Shown & { type: 'prompt' }): string {
	return titles.compact(item) ?? titles.who(item) ?? ''
}

// "tab 2 · 12-xyz · Name" → ['12-xyz', 'tab 2']: the session, then its tab.
function sender(label: string): [string, string | undefined] {
	let [first, id] = label.split(' · ')
	return /^tab \d+$/.test(first!) && id ? [id, first] : [first!, undefined]
}

// Receipts describe model delivery, not transport acknowledgement of normal prompts.
function receipt(item: Shown): 0 | 1 | 2 {
	return item.type === 'prompt' &&
		!bashResult.background(item) &&
		(item.delivery === 'next-round' || item.delivery === 'after-turn' || item.queuedAt)
		? item.waiting
			? 1
			: 2
		: 0
}

function senderParts(item: Shown, text: string): (string | { href: string; text: string })[] {
	let from = (item.type === 'prompt' || item.type === 'command') && item.from
	let at = from && !bashResult.background(item) ? text.indexOf(from) : -1
	return from && at >= 0
		? [text.slice(0, at), { href: `/${encodeURIComponent(from)}`, text: from }, text.slice(at + from.length)]
		: [text]
}

// Who wrote `item`, or undefined for an item without a header.
function who(item: Shown): string | undefined {
	let label = titles.author(item)
	let notes = [
		item.originSession !== undefined && `in ${item.originSession}`,
		...((item.type === 'output' && item.commit?.tags) || []),
	].filter(Boolean)
	return label !== undefined && notes.length ? `${label} (${notes.join('; ')})` : label
}

function author(item: Shown): string | undefined {
	switch (item.type) {
		case 'prompt': {
			let call = bashResult.background(item)
			let delivery = [
				item.edited && 'edited; /edit undo to go back',
				item.generatingCommand && `/${item.generatingCommand} continuation`,
				item.delivery === 'now' && 'steering',
				item.delivery === 'next-round' && 'next round',
				item.queuedAt ? `queued at ${titles.time(item.queuedAt)}` : item.delivery === 'after-turn' && 'queued',
			]
			if (call) return `Output of ${/^\d+$/.test(call) ? `t${call}` : call}`
			if (item.from === undefined) return tagged(item.origin === 'model' ? 'Hal' : 'You', delivery)
			let [id, tab] = sender(item.label ?? item.from)
			return tagged(`From ${item.from || id}`, [
				tab,
				item.report === 'question' ? 'question' : item.report === 'summary' ? 'done' : undefined,
				...delivery,
			])
		}
		// Another session's command is headed as the prompt it was sent
		// as; the human's by itself, over what it said (none alone).
		case 'command':
			return item.from !== undefined
				? `Command from ${item.label ?? item.from}`
				: item.output === undefined
					? undefined
					: item.text
		// The reply's header names model and effort (task r7r).
		case 'thinking':
			return 'Thinking'
		case 'text':
			return tagged('Hal', [
				item.synthetic ? 'synthetic' : item.model && titles.modelLabel(item.model, item.effort),
				!item.interrupted &&
					!item.naming &&
					(summary.asks(item.text) ? 'question' : summary.extract(item.text) ? 'done' : undefined),
			])
		case 'output':
			return item.commit ? (item.commit.amend ? 'Amended' : 'Committed') : item.error ? 'Error' : undefined
	}
}

function preview(text: string): string {
	return (
		text
			.match(/\S[^\r\n]*/)?.[0]
			?.replace(/\s+/g, ' ')
			.trim() ?? ''
	)
}

function compact(item: Shown): string | undefined {
	if (item.type !== 'prompt' && item.type !== 'text') return undefined
	let who = titles.who(item)
	let text = titles.preview(item.type === 'prompt' ? item.summary || card.text(item) : card.text(item))
	return text ? `${who}: ${text}` : who
}

// The text lines a closed card's compact title leaves out.
function hidden(item: Shown): number {
	if (item.type !== 'prompt' && item.type !== 'text') return 0
	let text = card.text(item).trim()
	let n = text ? text.split('\n').length : 0
	return item.type === 'prompt' && item.summary ? n : Math.max(0, n - 1)
}

// '10:52 Hal (Opus 5.5)', '10:52 Run this command? …' for a question;
// undefined for an item without a header.
function title(item: Shown): string | undefined {
	if (item.type === 'question') return stamp(item.ts, forms.title(item.form))
	if (item.type === 'output' && !item.commit && !item.error) return titles.time(item.ts) || undefined
	let w = item.type === 'prompt' && item.report && item.summary ? titles.compact(item) : titles.who(item)
	if (w === undefined) return undefined
	let t = titles.time((item as { ts?: string }).ts)
	return t ? `${t} ${w}` : w
}

// The kind letter of a block id (task 9p): who produced the block.
// u the user typed it; m another session sent it; a assistant text; r
// thinking; t a tool call or its result; q a question, Hal's or the
// intro's; s Hal's own output (command output, notices, background job
// results).
function letter(item: Shown): string {
	switch (item.type) {
		case 'prompt':
			return item.from === undefined
				? item.origin === 'model'
					? 's'
					: 'u'
				: item.label?.startsWith('bash ')
					? 's'
					: 'm'
		case 'image':
			return 'u'
		case 'command':
			return item.from === undefined ? 'u' : 'm'
		case 'text':
			return 'a'
		case 'thinking':
			return 'r'
		case 'tool':
		case 'tool-result':
			return 't'
		case 'question':
			return 'q'
		default:
			return 's'
	}
}

// The block id `item` shows, 't19': its letter, then its key (the
// record's history line number, task w5).
function blockId(item: Shown & { key: string }): string {
	return titles.letter(item) + item.key
}

export const titles = {
	names: {} as Record<string, string>,
	// The web's day signal: a time read inside a reactive scope re-runs
	// when forgetTimes re-dates the headers.
	track: undefined as (() => unknown) | undefined,
	defaults: {} as Record<string, string>,
	modelName,
	shortName,
	modelLabel,
	budget,
	learn,
	time,
	exactTime,
	forgetTimes,
	stale,
	resultTime,
	stamp,
	ended,
	address,
	receipt,
	messageHead,
	senderParts,
	preview,
	compact,
	hidden,
	author,
	who,
	title,
	letter,
	blockId,
}
