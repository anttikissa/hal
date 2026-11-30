// Running turns: the provider rounds from a prompt to the model's
// answer, their tools and questions, pausing, and recovering turns left
// unfinished on disk. A turn with no end record is unfinished; whichever
// process becomes host continues it (recover).
// Tasks: yq, xz, svt, 6eq, rqq, 81y.

import {
	blocks,
	type DoneEvent,
	type ErrorEvent,
	type ImageBlock,
	type Sender,
	type StreamEvent,
	type ToolCallBlock,
	type ToolResultBlock,
} from '../common/blocks.ts'
import { forms, type Answers, type Form } from '../common/forms.ts'
import type { Event } from '../common/protocol.ts'
import type { HistoryRecord } from '../common/replay.ts'
import { settings } from '../common/settings.ts'
import type { StateEvent } from '../common/states.ts'
import { approval } from './approval.ts'
import { contextTransitions } from './context-transitions.ts'
import { compact, type RetryState } from './compact.ts'
import { turnRecovery } from './turn-recovery.ts'
import { turnPolicy } from './turn-policy.ts'
import { diag } from './diag.ts'
import { commits } from './commits.ts'
import { history } from './history.ts'
import { models } from './models.ts'
import { provider, type ProviderRequest } from './provider.ts'
import { roundStream } from './round-stream.ts'
import { sessions } from './sessions.ts'
import { synthetic, type Reply } from './synthetic.ts'
import { tools } from './tools.ts'
import { host } from './host.ts'
import { prompts } from './prompts.ts'
import { jobs } from './jobs.ts'
import { slash } from './slash.ts'
import { stats } from './stats.ts'
import { status } from './status.ts'
import { subagents } from './subagents.ts'
import { autoclose } from './autoclose.ts'
import { toolOutput } from './tool-output.ts'
import { projectContext } from './project-context.ts'
// A running turn settles when runTurn returns (task hp).
// `rewait`: ends the current wait out of a failed round (a model switch).
// `unsafe`: calls flagged unsafeToStop that run (by id: input, since
// when), so a steer waits for them all to end (`steered`, prompts.submit)
// and a restart asks first (commands/restart.ts; task ker).
type Running = RetryState & {
	provider: string
	model?: string
	effort?: string
	controller: AbortController
	done?: Promise<void>
	rewait?: AbortController
	unsafe?: Map<string, { input: Record<string, unknown>; at: number }>
	steered?: true
}
// Asks the open turn's human a durable question: in history first,
// then shown; the turn stops running here and waits, blocked, for the
// first answer (reply), which runs it again. Nothing waits in memory:
// the question keeps the turn's usage so far. `call`: the tool call it
// asks approval for.
function ask(id: string, form: Form, call?: string): void {
	let problem = forms.invalid(form)
	if (problem) throw new Error(`bad question: ${problem}`)
	// A command's open question gives way: one question at a time.
	let open = forms.open(history.readSync(id))
	if (open?.from) slash.dismiss(id, open.id)
	let question = crypto.randomUUID().slice(0, 8)
	let usage = history.park(id)
	turns.state.running.delete(id)
	let record: Omit<HistoryRecord & { type: 'question' }, 'ts'> = { type: 'question', id: question, form }
	if (call !== undefined) record.call = call
	if (Object.keys(usage).length) record.usage = usage
	let { n, ts } = history.append(id, record)
	host.broadcast(id, { type: 'question', sessionId: id, id: question, form, n, ts })
	status.transition(id, { type: 'block', reason: 'question' })
}

// A message ran a turn parked on approval (prompts.submit; task 6q5):
// the held calls get final results, so the turn goes on with the
// message, and the approval stays open beside the turn as a question
// of /approve, which runs the call once when answered yes.
function release(id: string, calls: ToolCallBlock[], question: { id: string; form: Form; call?: string }): void {
	let results = calls.map((c) => approval.unrun(c, c.id === question.call))
	let r = history.results(id, results)
	host.broadcast(id, { type: 'tool-results', sessionId: id, results, n: r?.n, ts: r?.ts })
	slash.dismiss(id, question.id)
	slash.report(id, 'approve', question.call!, { ask: approval.later(question.form) })
}

// Runs a turn whose prompt or `continue` record is in history.
// `answers`: the fresh answer to its question, secrets included;
// `images`: the prompt's image blocks, for followers to show; `record`:
// the prompt's, whose number, command id and sender (of its first text)
// they are told.
function start(
	id: string,
	prompt?: string,
	answers?: Answers,
	images?: ImageBlock[],
	record?: { inbox?: string[]; n?: number; command?: string; sender?: Sender; ts?: string },
): void {
	let model = sessions.open(id).model
	let running: Running = { provider: '', controller: new AbortController() }
	let effort = target(running, model, sessions.open(id).effort)
	turns.state.running.set(id, running)
	let event: Event & { type: 'turn-start' } = { type: 'turn-start', sessionId: id, provider: running.provider, model }
	if (effort !== undefined) event.effort = effort
	if (prompt !== undefined && record?.ts !== undefined) event.ts = record.ts
	if (prompt !== undefined) event.prompt = prompt
	if (images?.length) event.images = images
	if (prompt !== undefined && record?.sender && Object.keys(record.sender).length) event.sender = record.sender
	if (prompt !== undefined && record?.n !== undefined) event.n = record.n
	if (prompt !== undefined && record?.command !== undefined) event.command = record.command
	if (record?.inbox?.length) event.inbox = record.inbox
	host.broadcast(id, event)
	running.done = turns.runTurn(id, model, running, answers).catch((e) => diag.log(`turn ${id}: ${e?.message ?? e}`))
}

// Pauses the session's turn: one running here stops and runTurn records
// it paused; one not running here (unfinished on disk) is paused on disk.
// A command's open question is dismissed instead: nothing ran.
function stop(id: string, reason?: string, closing = false): string | undefined {
	try {
		return pause(id, reason, closing)
	} finally {
		let running = turns.state.running.get(id)
		if (reason !== undefined && !closing && running) {
			delete running.steered
			running.controller.abort()
		}
	}
}

function pause(id: string, reason?: string, closing = false): string | undefined {
	let transition = contextTransitions.pending(id)
	contextTransitions.cancel(id)
	let records = history.readSync(id)
	let open = forms.open(records)
	if (!transition && !closing && open && !open.from && open.form.skip) {
		let refused = status.transition(id, { type: 'answer' })
		if (refused) return refused
		projectContext.answer(id, open.form, {})
		history.append(id, { type: 'answer', question: open.id, answers: {}, canceled: true })
		host.broadcast(id, { type: 'answer', sessionId: id, question: open.id, answers: {}, canceled: true })
		turns.start(id)
		return
	}
	if (closing && open && !open.from) {
		history.append(id, { type: 'answer', question: open.id, answers: {}, canceled: true })
		host.broadcast(id, { type: 'answer', sessionId: id, question: open.id, answers: {}, canceled: true })
	}
	if (open?.from) return void slash.dismiss(id, open.id)
	let event: StateEvent = { type: 'pause' }
	if (reason !== undefined) event.reason = reason
	let refused = status.transition(id, event)
	if (refused) return refused
	let running = turns.state.running.get(id)
	if (running) return void (delete running.steered, running.controller.abort())
	if (transition?.kind === 'clear') contextTransitions.settle(id)
	// A turn parked at a question has its usage so far there.
	let end: Omit<HistoryRecord & { type: 'turn_end' }, 'ts'> = {
		type: 'turn_end',
		status: 'paused',
		usage: forms.open(history.readSync(id))?.usage ?? {},
	}
	if (reason !== undefined) end.pauseReason = reason
	let recorded = history.append(id, end) as HistoryRecord & { type: 'turn_end' }
	let ended: Event = {
		type: 'turn-end',
		sessionId: id,
		status: 'paused',
		n: recorded.n,
		ts: recorded.ts,
		stats: stats.ended(id, recorded),
	}
	if (Object.keys(end.usage).length) ended.usage = end.usage
	host.broadcast(id, ended)
	contextTransitions.apply(id)
	subagents.report(id)
}

// Runs one turn and always ends it. A turn is every provider round from
// the prompt to the model's answer: while a round ends asking for tools,
// the host runs them, records their results and starts the next round.
// Blocks and results are in history before followers hear of them, and
// there is one turn end, with the usage of all rounds. Provider input is
// read from history inside the recorded stream, so a failure to build
// it ends the turn too.
//
// A tool call is recorded before it runs and its result after, so a
// host that dies in between leaves an unanswered call: the next host
// continues the turn, telling the model it may or may not have run, and
// never runs it again (replay.ts).
//
// A round that fails in a way the host can fix (error.failure,
// provider.ts) is tried again within the turn: retrying at a time, or
// blocked on a login; only the user's Escape stops that.
//
// A synthetic model (synthetic.ts) or a dangerous tool call (approval.ts,
// one question at a time, before any call runs) may park the turn at a
// question; run again, it runs the held calls or declines them. A parked
// turn's usage so far is in its question and carried on.
//
// A turn never spirals: after settings.maxRounds() finished rounds it
// pauses with a reason, and continuing gives it as many again. A round
// cut off at max_tokens or refused runs none of its calls and ends the
// turn in error (stopped).
// Points `running` at `model`; returns its effort.
function target(running: Running, model: string, selected?: string): string | undefined {
	running.provider = blocks.parseModelId(model)?.provider ?? model
	running.model = model
	let effort = models.effort(model, selected)
	if (effort !== undefined) running.effort = effort
	else delete running.effort
	return effort
}

async function runTurn(id: string, model: string, running: Running, answers?: Answers): Promise<void> {
	let { signal } = running.controller
	let records = history.readSync(id)
	history.carry(id, running.provider, turnPolicy.parkedUsage(records))
	let held = approval.held(records)
	// Its approval still open: a message ran the turn, not an answer.
	let open = forms.open(records)
	if (held && approval.releasable(open)) {
		turns.release(id, held.calls, open!)
		held = undefined
	}
	// The scripted reply of the round, read once its stream ended: a
	// stream may settle what to ask while it runs (task b81).
	let replied: Reply | undefined
	async function* stream(): AsyncGenerator<StreamEvent> {
		let scripted = synthetic.find(model)
		if (!scripted) return yield* roundStream.stream(id, model, running, signal)
		let reply = (replied = scripted(history.readSync(id), answers, id))
		answers = undefined
		yield* reply.stream ?? synthetic.paced(reply.say, signal)
	}
	let last: DoneEvent | ErrorEvent | undefined
	let failure: string | undefined
	// Failed rounds in a row, for the backoff.
	let failures = 0
	// Finished rounds, and why Hal paused the turn if it did.
	let rounds = 0
	let capped: string | undefined
	try {
		await projectContext.enter(id)
		while (true) {
			let transition = contextTransitions.pending(id)
			if (transition?.kind === 'clear') {
				last = transition.canceled ? undefined : { type: 'done', reason: 'end' }
				break
			}
			if (transition?.kind === 'rebase') {
				let stop = (require('./rebase-agent.ts') as typeof import('./rebase-agent.ts')).rebaseAgent.apply(
					id,
					transition,
				)
				if (stop) {
					last = stop === 'done' ? { type: 'done', reason: 'end' } : undefined
					break
				}
			}
			if (transition?.kind === 'compact') await contextTransitions.compact(id)
			// Aborted work has settled. A steer left a fresh controller
			// (prompts.submit): go on with it. Escape aborted the current one.
			if (signal.aborted) {
				last = undefined
				if (running.controller.signal.aborted) break
				signal = running.controller.signal
			}
			let ask = projectContext.question(sessions.open(id).cwd, id)
			if (ask) return turns.ask(id, ask)
			await projectContext.ready()
			if (signal.aborted) continue
			let calls: ToolCallBlock[]
			let decided = held?.decided ?? new Map<string, boolean>()
			if (held) {
				calls = held.calls
				held = undefined
			} else {
				if (rounds >= settings.maxRounds()) {
					capped = `it ran ${rounds} rounds, the most one turn may (maxRounds)`
					last = undefined
					break
				}
				// Each round asks the session's model: a /model switch counts
				// from the next request, even inside a turn.
				let now = sessions.open(id)
				target(running, (model = now.model), now.effort)
				let round = blocks.newTurn(running.provider)
				last = undefined
				prompts.steer(id)
				status.transition(id, { type: 'request' })
				for await (let event of history.record(id, running.provider, stream(), running, signal)) {
					blocks.apply(round, event)
					if (event.type === 'done' || event.type === 'error') {
						last = event
						break
					}
					if (signal.aborted) break
					status.transition(id, { type: 'stream' })
					let n = history.streaming(id)
					let ts = history.started(id)
					host.broadcast(id, {
						type: 'stream',
						sessionId: id,
						event,
						model: running.model,
						effort: running.effort,
						...(n !== undefined && { n }),
						...(ts !== undefined && { ts }),
					})
				}
				let interrupted = history.interrupted(id)
				if (interrupted) host.broadcast(id, { type: 'assistant-interrupted', sessionId: id, record: interrupted })
				if (Object.keys(round.usage).length || round.context)
					host.broadcast(id, { type: 'turn-stats', sessionId: id, stats: stats.round(id, round.usage, round.context) })
				if (last?.type === 'error' && !signal.aborted && turnPolicy.mayRetry(running.provider, last)) {
					if (await compact.retry(id, last, running)) continue
					if (last.failure && !last.canceled) {
						host.broadcast(id, { type: 'turn-stats', sessionId: id, stats: stats.of(id) })
						await turnPolicy.waitOut(id, last, failures++, signal)
						if (turns.state.running.get(id) !== running) return
						continue
					}
				}
				if (signal.aborted) {
					let clear = contextTransitions.pending(id)?.kind === 'clear'
					if (clear || signal.reason === jobs.steered) {
						let results = round.blocks
							.filter((b) => b.type === 'tool_call')
							.map((b) =>
								clear
									? {
											type: 'tool_result' as const,
											id: b.id,
											output: 'Tool call did not run: clear accepted before dispatch.',
											isError: true,
										}
									: turnPolicy.canceled(b.id),
							)
						if (results.length) {
							let r = history.results(id, results)
							host.broadcast(id, { type: 'tool-results', sessionId: id, results, n: r?.n, ts: r?.ts })
						}
					}
					continue
				}
				if (last?.type === 'done') {
					failures = 0
					rounds++
					delete running.pruned
					delete running.fitBytes
					delete running.fitTries
					last = turnPolicy.stopped(last)
				}
				if (replied?.ask && last?.type === 'done' && !signal.aborted) return turns.ask(id, replied.ask)
				if (replied?.pause && last?.type === 'done' && !signal.aborted) [capped, last] = [replied.pause, undefined]
				if (capped) break
				calls = round.blocks.filter((b) => b.type === 'tool_call')
				if (last?.type !== 'done') break
				// A finished answer with steering waiting: the model hears it.
				if (!calls.length) {
					if (contextTransitions.pending(id)) continue
					if (signal.aborted || !status.inboxOf(id).some((m) => m.delivery !== 'after-turn')) break
					continue
				}
			}
			if (signal.aborted) continue
			let cwd = sessions.open(id).cwd
			for (let call of calls) {
				let form = decided.has(call.id) ? undefined : approval.form(call, cwd, id)
				if (form) return turns.ask(id, form, call.id)
			}
			status.transition(id, { type: 'tools' })
			let ending = false
			let ctx = { cwd, signal, sessionId: id, model, endTurn: () => (ending = true) }
			// Scheduling preserves result order and runs WAIT last (tools.round).
			let runOne = async (call: ToolCallBlock): Promise<ToolResultBlock> => {
				if (signal.aborted && signal.reason === jobs.steered) return turnPolicy.canceled(call.id)
				if (signal.aborted || contextTransitions.pending(id)?.kind === 'clear')
					return {
						type: 'tool_result',
						id: call.id,
						output: `Tool call did not run: ${jobs.why(signal)} before dispatch.`,
						isError: true,
					}
				let done = approval.result(id, call, decided)
				if (done) return done
				status.transition(id, { type: 'tools', call: call.id, at: new Date().toISOString() })
				let stream = tools.streams(call) ? toolOutput.start(id, call.id) : undefined
				if (tools.unsafe(call)) (running.unsafe ??= new Map()).set(call.id, { input: call.input, at: Date.now() })
				try {
					return turnPolicy.stoppedBy(
						await tools.run(call, stream ? { ...ctx, onOutput: stream.onOutput, holdOutput: stream.hold } : ctx),
						signal,
					)
				} finally {
					stream?.stop()
					running.unsafe?.delete(call.id)
					if (!running.unsafe?.size) delete running.unsafe
					// A steer that waited for the flagged calls interrupts once none runs.
					if (running.steered && !running.unsafe) {
						delete running.steered
						prompts.interrupt(running)
					}
				}
			}
			let results = await tools.round(calls, ctx, runOne)
			if (turns.state.running.get(id) !== running) return
			let made = commits.take(results)
			if (contextTransitions.pending(id)?.kind === 'rebase') {
				let { stop } = (require('./rebase-agent.ts') as typeof import('./rebase-agent.ts')).rebaseAgent.results(
					id,
					results,
				)
				commits.cards(id, made)
				if (stop) {
					last = stop === 'done' ? { type: 'done', reason: 'end' } : undefined
					break
				}
			} else {
				let r = history.results(id, results)
				host.broadcast(id, { type: 'tool-results', sessionId: id, results, n: r?.n, ts: r?.ts })
				commits.cards(id, made)
			}
			if (signal.aborted) continue
			// A wait: the turn ends, done, unless steering waits to be read.
			if (ending && !status.inboxOf(id).some((m) => m.delivery !== 'after-turn')) {
				last = { type: 'done', reason: 'tool_use' }
				break
			}
		}
	} catch (e: any) {
		failure = String(e?.message ?? e)
	}
	// A reset host has forgotten this turn; don't write into its successor.
	if (turns.state.running.get(id) !== running) return
	turns.state.running.delete(id)
	let pauseReason = turnPolicy.pauseReason(id, capped)
	let recorded: ReturnType<typeof history.readSync>[number] | undefined
	try {
		if (contextTransitions.pending(id)?.kind === 'clear') contextTransitions.settle(id)
		history.end(id, failure !== undefined ? { type: 'error', message: failure } : last, pauseReason)
		recorded = history.readSync(id).at(-1)
	} catch (e: any) {
		failure ??= String(e?.message ?? e)
	}
	let end = turnPolicy.endEvent(id, recorded, failure)
	host.broadcast(id, end)
	// Paused already, unless anything but the user aborted it.
	if (end.status === 'paused') status.transition(id, { type: 'pause', reason: pauseReason })
	else
		status.transition(id, end.status === 'error' ? { type: 'end', error: end.error ?? 'turn failed' } : { type: 'end' })
	// After the turn's own records, so what it starts lands below them.
	if (end.status === 'paused' && capped !== undefined) replied?.after?.()
	if (contextTransitions.apply(id)) return
	subagents.report(id)
	if (end.status === 'completed') {
		prompts.next(id)
		autoclose.finished(id)
	}
}

export const turns = {
	state: {
		running: new Map<string, Running>(),
	},
	stream: (model: string, input: Omit<ProviderRequest, 'model'>, signal?: AbortSignal): AsyncIterable<StreamEvent> =>
		provider.stream(model, input, signal),
	ask,
	release,
	start,
	stop,
	recover: () => turnRecovery.recover(),
	runTurn,
}
