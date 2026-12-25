// Conversation blocks and stream events that fit every provider, so the
// rest of Hal never depends on one provider's API. How they map
// onto Anthropic Messages, OpenAI Responses and Chat Completions is
// recorded in tasks/7f/mapping.md. These types are both the wire format
// (protocol events) and the persisted one (history records), so a field
// change requires converting older histories before readers open them.
// Tasks: 7f, rqq.

import type { ToolPresentation } from './tool-presentation.ts'

export type ToolDisplay = { presentation?: ToolPresentation; presentationError?: string }

export type TextBlock = { type: 'text'; text: string; naming?: true; hosted?: true }

// `signature` is opaque and only meaningful to `provider`, the provider
// that produced it; others must not send it back. History keeps it in
// the session blob `signatureBlob` instead (task s1).
export type ThinkingBlock = {
	type: 'thinking'
	text: string
	signature?: string
	signatureBlob?: string
	provider?: string
}

// `cmd`: the native tool's call text this internal call came from (task
// aks); replay sends that back instead of name and input.
export type ToolCallBlock = ToolDisplay & {
	type: 'tool_call'
	id: string
	name: string
	input: Record<string, unknown>
	cmd?: string
	sequence?: string
}

// `ms`: the call's wall time (task wm0); records before it have none.
// `interrupted`: a new user message canceled the call before it started
// or stopped it running (task ker); not a failure.
// `diff`: a numbered diff of what the call changed (EDIT), for display;
// providers never see it.
// `commits`: commits the call made for its own session (task 179), each
// shown as its own card after the result; providers never see them.
export type ToolResultBlock = ToolDisplay & {
	type: 'tool_result'
	readOnly?: boolean
	id: string
	output: string
	outputBlob?: string
	isError?: boolean
	image?: ImageBlock
	images?: ImageBlock[]
	diff?: string
	ms?: number
	interrupted?: 'canceled' | 'stopped'
	commits?: CommitBlock[]
}

// A commit (task 179): paths relative to the repository root; a binary
// file counts -1 lines; `lines` are those commits.committed gave.
export type CommitBlock = {
	hash: string
	short: string
	subject: string
	amend?: true
	files: { path: string; added: number; removed: number }[]
	lines?: string[]
	tags?: string[]
}

// An attached image (task 2a): a reference to the session's blob, never
// its bytes; providers read those when they build a request. `bytes`:
// its decoded size, for display. `width`, `height`: as displayed, in
// pixels; clients reserve the picture's space with them (task tzg).
export type ImageBlock = {
	type: 'image'
	blob: string
	mediaType: string
	bytes?: number
	width?: number
	height?: number
}

// Who sent a prompt's text (task rj): `from` is the session that sent
// it, `label` names it for people and the model (tab, id and name as
// they were then); none, the human. Advisory is independent of timing:
// automatic reports and deliberate sends retain their existing provenance.
// Delivery records a busy message's scheduling tier, not an idle prompt.
// `summary`: one line for the user, heading the message folded.
// queuedAt: original inbox receipt time, retained after queue delivery.
// afterQuestion: a human's queued text delivered while a <question> was open.
// call: the model's tool call that ran a command (rebase keeps it open).
export type Sender = {
	interactive?: boolean
	queuedAt?: string
	afterQuestion?: true
	from?: string
	label?: string
	advisory?: true
	delivery?: 'now' | 'next-round' | 'after-turn'
	summary?: string
	report?: 'question' | 'summary'
	origin?: 'model'
	call?: string
	generatingCommand?: 'clear' | 'compact'
}

// A prompt's text, saying who sent it.
export type UserText = TextBlock & Sender

export type UserBlock = UserText | ToolResultBlock | ImageBlock
// A tool the provider ran itself: shown as a finished tool card, never
// executed by Hal. Replay tells its input and output in a user-side note.
// `signature`: the provider's own blocks for it (search page content),
// opaque and sent back only to `provider`, like a thinking signature.
export type HostedToolBlock = ToolDisplay & {
	type: 'hosted_tool'
	id: string
	name: string
	input: Record<string, unknown>
	output: string
	isError?: boolean
	ms?: number
	signature?: string
	signatureBlob?: string
	provider?: string
}
export type AssistantBlock = TextBlock | ThinkingBlock | ToolCallBlock | HostedToolBlock
// A hosted tool reaches providers only as its signature; others skip it.
export type ReplayBlock = AssistantBlock

// `cache`: an earlier request's input ended after this many of the
// message's blocks; a provider may mark it for prompt caching (task g5j).
export type Message = ({ role: 'user'; blocks: UserBlock[] } | { role: 'assistant'; blocks: ReplayBlock[] }) & {
	cache?: number
}

// Token counts. Cumulative: each usage event overwrites what it carries.
export type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }

export type StopReason = 'end' | 'tool_use' | 'max_tokens' | 'refusal'

// `explanation`: why the provider refused, if it said.
export type DoneEvent = { type: 'done'; reason: StopReason; explanation?: string }
export type ErrorEvent = {
	type: 'error'
	message: string
	status?: number
	body?: string
	// Set when the caller aborted; the turn was canceled, not failed.
	canceled?: boolean
	// What fixes the failure (tasks/j1/states.md, Failures): time
	// (temporary), time or another account (limited), a login (auth).
	// Absent: nothing the host can do; the turn ends in error.
	failure?: 'temporary' | 'limited' | 'auth'
	// When to try again (epoch ms), if the provider said.
	retryAt?: number
	// The rate-limited account (email, else name) and when its limit lifts
	// (epoch ms), when another account may take over at once.
	limited?: { account: string; until: number }
}

// A stream ends with exactly one terminal event: done or error.
export type StreamEvent =
	| { type: 'text'; text: string; naming?: true }
	| { type: 'thinking'; text: string }
	// Closes the current thinking block (or makes an empty one).
	| { type: 'signature'; value: string }
	| ({ type: 'tool_call' } & Omit<ToolCallBlock, 'type'>)
	| (HostedToolBlock & { ts?: string })
	// `account`: the credentials' label that served the request;
	// `context`: live context occupancy when reported apart from cumulative usage.
	| { type: 'usage'; usage: Usage; context?: number; account?: string }
	| DoneEvent
	| ErrorEvent

// An assistant turn folded from stream events.
export type Turn = {
	provider: string
	blocks: AssistantBlock[]
	usage: Usage
	context?: number
	account?: string
	end?: DoneEvent | ErrorEvent
}

function newTurn(provider: string): Turn {
	return { provider, blocks: [], usage: {} }
}

// Fold one event into the turn, merging consecutive deltas of a kind.
// A signature closes its thinking block.
function apply(turn: Turn, event: StreamEvent): void {
	let last = turn.blocks.at(-1)
	switch (event.type) {
		case 'text':
			if (last?.type === 'text') last.text += event.text
			else turn.blocks.push({ type: 'text', text: event.text, ...(event.naming && { naming: true }) })
			break
		case 'thinking':
			if (last?.type === 'thinking' && last.signature === undefined) last.text += event.text
			else turn.blocks.push({ type: 'thinking', text: event.text })
			break
		case 'signature':
			if (last?.type === 'thinking' && last.signature === undefined)
				Object.assign(last, { signature: event.value, provider: turn.provider })
			else turn.blocks.push({ type: 'thinking', text: '', signature: event.value, provider: turn.provider })
			break
		case 'tool_call':
			turn.blocks.push({
				type: 'tool_call',
				id: event.id,
				name: event.name,
				input: event.input,
				...(event.cmd !== undefined && { cmd: event.cmd }),
				...(event.sequence !== undefined && { sequence: event.sequence }),
				...(event.presentation !== undefined && { presentation: event.presentation }),
				...(event.presentationError !== undefined && { presentationError: event.presentationError }),
			})
			break
		case 'hosted_tool': {
			let { ts: _ts, ...block } = event
			turn.blocks.push(block.signature ? { ...block, provider: turn.provider } : block)
			break
		}
		case 'usage':
			for (let [k, v] of Object.entries(event.usage)) if (v !== undefined) turn.usage[k as keyof Usage] = v
			if (event.context !== undefined) turn.context = event.context
			if (event.account) turn.account = event.account
			break
		default:
			turn.end = event
	}
}

function collect(events: Iterable<StreamEvent>, provider: string): Turn {
	let turn = blocks.newTurn(provider)
	for (let e of events) blocks.apply(turn, e)
	return turn
}

// "provider/model", split on the first slash: the model part may
// contain slashes itself (openrouter/anthropic/claude-...).
function parseModelId(id: string): { provider: string; model: string } | undefined {
	let slash = id.indexOf('/')
	if (slash <= 0 || slash === id.length - 1) return undefined
	return { provider: id.slice(0, slash), model: id.slice(slash + 1) }
}

function resultImages(result: ToolResultBlock): ImageBlock[] {
	return [...(result.image ? [result.image] : []), ...(result.images ?? [])]
}

export const blocks = { newTurn, apply, collect, parseModelId, resultImages }
