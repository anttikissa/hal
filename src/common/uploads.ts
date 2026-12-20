// Attachments on their way to the host (task zc), for terminal and web
// alike. Starting one puts a placeholder in the prompt, found wherever
// typing has moved it; the host's `attached` answer turns it into the
// marker, a refusal into an error text. The placeholder is the final
// marker from the start, [image/<name>] or [paste/<name>] (.txt, .md, .csv…), the name
// chosen here (tasks qy, 31); clients only draw it differently while it
// is in flight (inFlight). A submit while a session has uploads pending
// waits and goes when the last one lands.

import { attachments } from './attachments.ts'
import type { Delivery, Event } from './protocol.ts'
import { settings } from './settings.ts'

type Upload = { sessionId: string; placeholder: string; name: string }
export type Settled = Omit<Upload, 'name'> & { text: string; error?: string; resume?: { delivery: Delivery } }
type Spot = { text: string; cursor: number; anchor?: number }

function createState() {
	// `pending`: by attach command id; `waiting`: sessions whose submit
	// waits for their uploads, and how it delivers.
	return { pending: new Map<string, Upload>(), waiting: new Map<string, Delivery>() }
}

// Registers upload `id` (the attach command's id) of session
// `sessionId`: the placeholder that stands for it until the host answers.
// `from`: the file's own name, whose text extension the name keeps.
function begin(sessionId: string, id: string, mediaType: string, from = ''): string {
	let name = attachments.newName(mediaType, from)
	let placeholder = attachments.named(name)
	uploads.state.pending.set(id, { sessionId, placeholder, name })
	return placeholder
}

// Space newly inserted attachments, not ordinary pasted text. The caret
// lands after the trailing space so immediate typing stays separated.
function pad(text: string, before: string): string {
	let pending = [...uploads.state.pending.values()]
	let first = pending.some((u) => text.startsWith(u.placeholder))
	let last = pending.some((u) => text.endsWith(u.placeholder))
	return (first && /\S$/.test(before) ? ' ' : '') + text + (last ? ' ' : '')
}

function name(id: string): string | undefined {
	return uploads.state.pending.get(id)?.name
}

// The attach command carrying `bytes`, with the name begin() chose.
function command(sessionId: string, id: string, mediaType: string, bytes: Uint8Array): object {
	let name = uploads.state.pending.get(id)?.name
	return { type: 'attach', id, sessionId, mediaType, data: uploads.base64(bytes), ...(name ? { name } : {}) }
}

// The error text for something too large to send (the host would refuse
// it, and one message that big may break the connection), or undefined.
function tooBig(size: number, mediaType?: string): string | undefined {
	let max = attachments.limit(mediaType)
	if (size <= max) return undefined
	let mb = (n: number) => `${+(n / 1024 / 1024).toFixed(1)} MB`
	return `[upload failed: ${mb(size)}, ${mb(size - max)} over the ${mb(max)} limit]`
}

// Whether `marker` stands for an upload the host has not answered yet.
function inFlight(marker: string): boolean {
	return [...uploads.state.pending.values()].some((u) => u.placeholder === marker)
}

function pending(sessionId: string): boolean {
	return [...uploads.state.pending.values()].some((u) => u.sessionId === sessionId)
}

// Enter while `sessionId` uploads: remembered, sent by the last settle.
function wait(sessionId: string, delivery: Delivery = 'steer'): void {
	uploads.state.waiting.set(sessionId, delivery)
}

// The upload `event` answers, if any: what its placeholder becomes, and
// `resume` when a waiting submit may now go. A failure drops the wait.
function settle(event: Event): Settled | undefined {
	let id = event.type === 'attached' ? event.command : event.type === 'rejected' ? event.id : undefined
	let up = id === undefined ? undefined : uploads.state.pending.get(id)
	if (!up) return undefined
	uploads.state.pending.delete(id!)
	let st = uploads.state
	if (event.type === 'rejected') {
		st.waiting.delete(up.sessionId)
		return {
			sessionId: up.sessionId,
			placeholder: up.placeholder,
			text: `[upload failed: ${event.reason}]`,
			error: event.reason,
		}
	}
	let done: Settled = {
		sessionId: up.sessionId,
		placeholder: up.placeholder,
		text: (event as Event & { type: 'attached' }).marker,
	}
	let delivery = st.waiting.get(up.sessionId)
	if (delivery !== undefined && !uploads.pending(up.sessionId)) {
		st.waiting.delete(up.sessionId)
		done.resume = { delivery }
	}
	return done
}

// `p` with the first `from` replaced by `to`; the caret and the
// selection's other end keep their place in the text around it.
function swap<P extends Spot>(p: P, from: string, to: string): P {
	let at = p.text.indexOf(from)
	if (at < 0) return p
	let move = (n: number) => (n <= at ? n : n >= at + from.length ? n + to.length - from.length : at + to.length)
	let out = { ...p, text: p.text.slice(0, at) + to + p.text.slice(at + from.length), cursor: move(p.cursor) }
	if (p.anchor !== undefined) out.anchor = move(p.anchor)
	return out
}

// A paste this long (after cleaning) becomes a text attachment.
function long(text: string): boolean {
	return text.split('\n').length > settings.pasteLines()
}

// Base64 of `bytes`, in chunks small enough for String.fromCharCode.
function base64(bytes: Uint8Array): string {
	let out = ''
	for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
	return btoa(out)
}

function reset(): void {
	uploads.state = createState()
}

export const uploads = {
	state: createState(),
	begin,
	name,
	pad,
	command,
	tooBig,
	inFlight,
	pending,
	wait,
	settle,
	swap,
	long,
	base64,
	reset,
}
