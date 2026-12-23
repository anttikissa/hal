// Turn completion and retry policy, shared by the turn loop (task jf).
import type { DoneEvent, ErrorEvent, ToolResultBlock, Usage } from '../common/blocks.ts'
import type { Event } from '../common/protocol.ts'
import type { HistoryRecord } from '../common/replay.ts'
import { states } from '../common/states.ts'
import { auth } from './auth.ts'
import { clock } from './clock.ts'
import { history } from './history.ts'
import { host } from './host.ts'
import { jobs } from './jobs.ts'
import { provider } from './provider.ts'
import { sessions } from './sessions.ts'
import { stats } from './stats.ts'
import { status } from './status.ts'
import { statusUsage } from './status-usage.ts'
import { turns } from './turns.ts'

// A round's end as the turn takes it: one cut off (max_tokens, or the
// context window) or refused is an error saying why, so none of its
// tool calls runs; any other end stands.
function stopped(done: DoneEvent): DoneEvent | ErrorEvent {
	if (done.reason === 'max_tokens') return { type: 'error', message: 'Response stopped: max_tokens' }
	if (done.reason === 'refusal')
		return { type: 'error', message: `Refused: ${done.explanation ?? 'the provider gave no explanation'}` }
	return done
}

// Why Hal, not the user, paused a turn: the round cap, or turns.stop's
// reason (resources, a closed tab), which the state holds until the turn
// records its end.
function pauseReason(id: string, capped: string | undefined): string | undefined {
	let state = status.stateOf(id)
	return capped ?? (state.type === 'paused' ? state.reason : undefined)
}

// What clients hear of the turn end just `recorded`, or why none was.
function endEvent(id: string, recorded: HistoryRecord | undefined, failure?: string): Event & { type: 'turn-end' } {
	if (recorded?.type !== 'turn_end')
		return { type: 'turn-end', sessionId: id, status: 'error', error: failure ?? 'turn end was not recorded' }
	let end: Event & { type: 'turn-end' } = { type: 'turn-end', sessionId: id, status: recorded.status, ts: recorded.ts }
	if (recorded.n !== undefined) end.n = recorded.n
	if (Object.keys(recorded.usage).length) end.usage = recorded.usage
	if (recorded.error !== undefined) end.error = recorded.error
	if (recorded.pauseReason !== undefined) end.pauseReason = recorded.pauseReason
	end.stats = stats.ended(id, recorded)
	return end
}

// Steering canceled or stopped a call (task ker): not a failure, but
// the model reads what happened.
function canceled(id: string): ToolResultBlock {
	return {
		type: 'tool_result',
		id,
		output: `Tool call did not run: canceled ${jobs.byMessage}.`,
		interrupted: 'canceled',
	}
}
// A steer stopped the call if it failed (a tool's own abort error, any
// wording) or is bash's stop line, built from the same `byMessage`; a
// call that finished despite the steer stays as it is.
function stoppedBy(result: ToolResultBlock, signal: AbortSignal): ToolResultBlock {
	if (signal.reason !== jobs.steered || !(result.isError || result.output.includes(jobs.byMessage))) return result
	let { isError, ...rest } = result
	return { ...rest, output: isError ? rest.output.replace(/^Error: /, '') : rest.output, interrupted: 'stopped' }
}

// The usage an unfinished turn had when it was last parked at a
// question, to go on from; none if it never was.
function parkedUsage(records: HistoryRecord[]): Usage {
	for (let i = records.length - 1; i >= 0; i--) {
		let r = records[i]!
		if (r.type === 'turn_end') break
		if (r.type === 'question' && r.usage) return r.usage
	}
	return {}
}

// Waits out a failed round (tasks/j1/states.md, Failures) and shows
// why: retrying at a time (temporary: at once, then backing off; rate
// limited: when the provider said, or at once when another account can
// take over), or blocked until the credentials file changes (a broken
// login). Ends early on Escape (`signal`); a wake or a model switch
// (the new model may not share the failure) retries at once.
async function waitOut(id: string, error: ErrorEvent, failures: number, outer: AbortSignal): Promise<void> {
	let running = turns.state.running.get(id)
	let rewait = new AbortController()
	if (running) running.rewait = rewait
	let signal = AbortSignal.any([outer, rewait.signal])
	try {
		await turnPolicy.waitFor(id, error, failures, signal)
	} finally {
		if (running?.rewait === rewait) delete running.rewait
	}
}

// What the model reads when a provider error cut its response off and
// the host retries: status, kind and the complete error (a rate limit's
// message only: the model can do nothing about it).
function retryNotice(error: ErrorEvent): string {
	let kind = [
		error.status && !error.message.includes(`${error.status}`) && `HTTP ${error.status}`,
		error.failure && { temporary: 'temporary', limited: 'rate limited', auth: 'login problem' }[error.failure],
	]
		.filter(Boolean)
		.join(', ')
	let body = error.failure !== 'limited' && error.body && !error.message.includes(error.body) ? `\n${error.body}` : ''
	return `Your response was cut off by an error${kind ? ` (${kind})` : ''}: ${error.message}${body}\nRetrying. Continue without repeating what you already wrote.`
}

// Keeps a failed attempt with the provider's complete reply, so it can
// be diagnosed later. A reply already shown in this run of failures
// (a retry into the same error) adds nothing.
function keepFailure(id: string, text: string): void {
	let records = history.readSync(id)
	for (let i = records.length - 1; i >= 0; i--) {
		let r = records[i]!
		if (r.type !== 'rate_limit' && !(r.type === 'output' && r.error)) break
		if (r.text === text) return
	}
	let r = history.append(id, { type: 'output', text, error: true })
	host.broadcast(id, { type: 'output', sessionId: id, text, error: true, ts: r.ts, n: r.n })
}

// Raw 429 reply from a non-rotating provider, carried to the follow-up wait card.
const limitBodies = new WeakMap<object, string>()

// Notes a rate limit in a short line, not as an error: Hal goes on by
// itself. The provider's reply is stored beside it. A limit already noted
// in this run of failures adds nothing: the status line shows each new
// deadline.
function noteLimit(id: string, model: string, error: ErrorEvent, at: number): void {
	let running = turns.state.running.get(id)
	let name = running?.provider ?? model.split('/')[0]!
	let { account, until } = error.limited ?? { account: undefined, until: at }
	// Non-rotating providers immediately re-check the same account to build the
	// wait message; keep the raw reply for that card instead of emitting two.
	if (account && at <= clock.now() && provider.state.providers[name]?.rotateAccounts === false) {
		if (running) limitBodies.set(running, history.errorText(error))
		return
	}
	let records = history.readSync(id)
	for (let i = records.length - 1; i >= 0; i--) {
		let r = records[i]!
		if (r.type !== 'rate_limit' && !(r.type === 'output' && r.error)) break
		if (r.type === 'rate_limit' && r.provider === name && r.model === model && r.account === account) return
	}
	let left = until - clock.now()
	let text = `Rate limited${left > 0 ? ` for ${states.duration(left)}` : ''}: ${model}`
	if (!account) text += `\n${error.message}`
	else {
		text += ` on ${account}.`
		if (provider.state.providers[name]?.rotateAccounts !== false) text += ' Trying another account.'
	}
	let body = (running && limitBodies.get(running)) ?? history.errorText(error)
	if (running) limitBodies.delete(running)
	let r = history.append(id, {
		type: 'rate_limit',
		provider: name,
		model,
		...(account && { account }),
		until: new Date(until).toISOString(),
		text,
		...(!text.includes(body) && { body }),
	})
	host.broadcast(id, { type: 'output', sessionId: id, text, ts: r.ts, n: r.n })
}

async function waitFor(id: string, error: ErrorEvent, failures: number, signal: AbortSignal): Promise<void> {
	// Partial output can be followed by usage/bookkeeping, not only an assistant record.
	if (
		history.readSync(id).findLast((r) => r.type === 'assistant' || r.type === 'user' || r.type === 'continue')?.type ===
		'assistant'
	)
		history.append(id, { type: 'continue', reason: turnPolicy.retryNotice(error) })
	let model = sessions.open(id).model
	let at = error.retryAt ?? clock.now() + turnPolicy.backoffMs(failures)
	if (error.failure === 'limited') turnPolicy.noteLimit(id, model, error, at)
	else turnPolicy.keepFailure(id, `${model}: ${history.errorText(error)}`)
	if (error.failure === 'auth' && error.retryAt === undefined) {
		status.transition(id, { type: 'block', reason: `log in: ${error.message}` })
		await auth.changed(signal)
		return
	}
	status.transition(id, { type: 'retry', at: new Date(at).toISOString(), reason: error.message })
	if (error.failure !== 'limited' || at <= clock.now()) return clock.until(at, signal)
	void statusUsage.recheck(turns.state.running.get(id)?.provider ?? '')
	// A new account can lift quota before the old account's reset time.
	let waiting = new AbortController()
	let either = AbortSignal.any([signal, waiting.signal])
	try {
		await Promise.race([clock.until(at, either), auth.changed(either)])
	} finally {
		waiting.abort()
	}
}

// The wait before the next try after `failures` failed rounds in a
// row: none at first, then doubling up to half a minute.
function backoffMs(failures: number): number {
	return failures === 0 ? 0 : Math.min(1000 * 2 ** (failures - 1), 30_000)
}

// A provider that runs its own tools retries only a rate limit or an
// immediate account rotation: the failed round did not run tools.
function mayRetry(name: string, error: ErrorEvent): boolean {
	return (
		!provider.state.providers[name]?.noAutoRetry ||
		error.failure === 'limited' ||
		(error.failure === 'auth' && error.retryAt !== undefined)
	)
}

export const turnPolicy = {
	mayRetry,
	stopped,
	pauseReason,
	endEvent,
	canceled,
	stoppedBy,
	parkedUsage,
	waitOut,
	keepFailure,
	noteLimit,
	waitFor,
	retryNotice,
	backoffMs,
}
