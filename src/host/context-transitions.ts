// Lets /clear and /compact be asked for while work runs: the request is
// recorded and applied once the active exchange settles, not when the
// command's own tool call ends. The request and its completion are
// ordinary output records, durable in history.
// Tasks: jf, svt, rqq.
import { contextTransition, type ContextTransition } from '../common/context-transition.ts'
import { inbox } from '../common/inbox.ts'
import type { Sender } from '../common/blocks.ts'
import { compact } from './compact.ts'
import type { Reply } from './commands.ts'
import { history } from './history.ts'
import { replay } from '../common/replay.ts'
import { host } from './host.ts'
import { prompts } from './prompts.ts'
import { status } from './status.ts'
import { sessions } from './sessions.ts'
import { slash } from './slash.ts'
import { turns } from './turns.ts'

function pending(id: string): ContextTransition | undefined {
	return contextTransition.pending(history.readSync(id))
}

function output(
	id: string,
	text: string,
	fields: { transition?: ContextTransition; transitionDone?: string; transitionCancel?: string },
): void {
	let r = history.append(id, { type: 'output', text, ...fields })
	if (!fields.transitionDone && !fields.transition)
		host.broadcast(id, { type: 'output', sessionId: id, text, n: r.n, ts: r.ts })
}

function request(id: string, kind: 'clear' | 'compact', prompt: string, sender: Sender = {}, focus?: string): Reply {
	if (contextTransitions.pending(id)) return { error: 'a context transition is already pending; wait or press Escape' }
	if (kind === 'compact' && !turns.state.running.has(id) && !compact.anything(history.readSync(id)))
		return { say: 'nothing to compact' }
	let intent: ContextTransition = {
		id: crypto.randomUUID(),
		kind,
		sender: inbox.sender({ ...sender, advisory: undefined, delivery: undefined, summary: undefined }),
		...(kind === 'clear' && prompt.length && { prompt }),
		...(focus && { focus }),
	}
	contextTransitions.output(id, `/${kind} accepted; applying after active work settles.`, { transition: intent })
	let running = turns.state.running.get(id)
	let state = status.stateOf(id)
	if (!running) {
		if (kind === 'clear') contextTransitions.settle(id)
		if (kind === 'clear' && state.type !== 'idle') {
			history.append(id, { type: 'turn_end', status: 'completed', usage: {} })
			status.state.states.delete(id)
			host.broadcast(id, { type: 'state', sessionId: id, state: status.derive(id, history.readSync(id)) })
		}
		// An open question holds a tool call; compaction waits for its answer.
		if (kind === 'clear' || state.type !== 'blocked') contextTransitions.apply(id)
	} else if (kind === 'clear' && (state.type !== 'running' || state.phase !== 'tools')) running.controller.abort()
	if (kind === 'compact' && sender.origin === 'model') return { result: 'Resume the unfinished task now.' }
	if (kind === 'compact') return { result: running ? 'Context will compact after this round.' : 'Compacting context.' }
	return { result: running ? 'Context will clear after this round.' : 'Context cleared.' }
}

function cancel(id: string): void {
	let intent = contextTransitions.pending(id)
	if (intent && !intent.canceled) {
		contextTransitions.output(id, 'Automatic context continuation canceled.', { transitionCancel: intent.id })
		contextTransitions.state.compacting.get(id)?.controller.abort()
	}
}

// Writes the summary and the boundary in the background; a turn awaits
// it before its next request. A failure leaves the context unchanged.
function compacting(id: string, intent: ContextTransition): Promise<void> {
	let job = contextTransitions.state.compacting.get(id)
	if (job) return job.done
	let controller = new AbortController()
	// A host reset forgets the job; it then writes nothing.
	let mine = () => contextTransitions.state.compacting.get(id)?.controller === controller
	let done = (async () => {
		let text = '/compact applied.'
		try {
			await compact.run(id, intent.id, intent.focus, controller.signal)
		} catch (e: any) {
			text = '/compact failed.'
			if (mine() && !controller.signal.aborted)
				slash.output(id, `Compaction failed; the context is unchanged: ${e?.message ?? e}`, true)
		}
		if (!mine()) return
		if (contextTransitions.pending(id)?.id === intent.id)
			contextTransitions.output(id, controller.signal.aborted ? '/compact canceled.' : text, {
				transitionDone: intent.id,
			})
		contextTransitions.state.compacting.delete(id)
	})()
	contextTransitions.state.compacting.set(id, { done, controller })
	return done
}

// Applies a pending compaction; resolves once it has ended.
async function compactPending(id: string): Promise<void> {
	contextTransitions.apply(id)
	await contextTransitions.state.compacting.get(id)?.done
}

// Answers calls left open by a crash in the current exchange. Like
// replay, a later prompt or continue closes earlier calls for good.
function settle(id: string): void {
	let records = history.readSync(id)
	let unanswered = new Set<string>()
	for (let r of records.slice(records.findLastIndex((r) => r.type === 'reset' || r.type === 'compact') + 1)) {
		if (r.type === 'assistant' && r.block.type === 'tool_call') unanswered.add(r.block.id)
		if (r.type === 'continue' || (r.type === 'user' && r.blocks.length)) unanswered.clear()
	}
	if (unanswered.size) {
		let results = [...unanswered].map((id) => ({
			type: 'tool_result' as const,
			id,
			output: 'No result: the host stopped while this call ran; it may or may not have run.',
			isError: true,
		}))
		let r = history.append(id, { type: 'user', blocks: results })
		host.broadcast(id, { type: 'tool-results', sessionId: id, results, n: r.n, ts: r.ts })
	}
}

// Called only after all dispatched work and its results have settled.
// Boundary and prompt carry the intent id: each crash gap resumes once.
// True when it took over what comes next; a compaction runs alongside.
function apply(id: string): boolean {
	let intent = contextTransitions.pending(id)
	if (!intent) return false
	if (intent.kind === 'rebase') {
		if (!turns.state.running.has(id)) contextTransitions.settle(id)
		let agent = (require('./rebase-agent.ts') as typeof import('./rebase-agent.ts')).rebaseAgent
		agent.apply(id, intent)
		return true
	}
	if (intent.kind === 'compact' && !intent.canceled) contextTransitions.settle(id)
	let records = history.readSync(id)
	let boundary = records.some((r) => (r.type === 'reset' || r.type === 'compact') && r.transition === intent.id)
	if (!boundary && intent.kind === 'compact' && !intent.canceled) {
		void contextTransitions.compacting(id, intent)
		return false
	}
	if (!boundary && intent.kind === 'clear') {
		compact.boundary(id, { type: 'reset', transition: intent.id })
		if (intent.prompt === undefined && sessions.open(id).model === 'hal/tool') {
			let { toolModel } = require('./tool-model.ts') as typeof import('./tool-model.ts')
			slash.output(id, toolModel.welcome, false, undefined, true)
		}
	}
	let record = records.find((r) => r.type === 'user' && r.command === intent.id)
	if (intent.kind === 'clear' && intent.prompt !== undefined && !intent.canceled && !record) {
		let blocks = [{ type: 'text' as const, text: intent.prompt, ...intent.sender, generatingCommand: 'clear' as const }]
		record = history.submit(id, blocks, intent.id)
	}
	if (record?.type === 'user' && !intent.canceled) host.broadcast(id, prompts.promptEvent(id, record))
	contextTransitions.output(id, `/${intent.kind} applied.`, { transitionDone: intent.id })
	if (record?.type === 'user' && !intent.canceled) {
		status.transition(id, { type: 'submit' })
		turns.start(id)
	}
	return true
}

// /clear undo and /compact undo: hide the latest boundary of that kind
// with a rebase, so the earlier context returns (task p3e).
function undo(id: string, kind: 'clear' | 'compact', sender: Sender = {}): Reply {
	if (sender.from) return { error: `Run /${kind} undo in this session, not from another session.` }
	let last = replay.current(history.readSync(id)).findLast((r) => r.type === 'reset' || r.type === 'compact')
	if (!last) return { error: 'Nothing to undo: the context has no /clear or /compact.' }
	let latest = last.type === 'reset' ? 'clear' : 'compact'
	if (latest !== kind) return { error: `The latest context boundary is a /${latest}; use /${latest} undo.` }
	let { rebasePlans } = require('./rebase-plans.ts') as typeof import('./rebase-plans.ts')
	rebasePlans.drop(id, [last.n!])
	return { result: `/${kind} undone; /rebase undo reverses this.` }
}

export const contextTransitions = {
	state: { compacting: new Map<string, { done: Promise<void>; controller: AbortController }>() },
	pending,
	output,
	request,
	cancel,
	compacting,
	compact: compactPending,
	settle,
	apply,
	undo,
}
