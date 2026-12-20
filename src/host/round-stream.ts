// One provider round of a running turn: the request built from the
// session's system prompt, history and native tool, and its stream with
// each native tool call expanded into Hal's tool calls. Compaction sends
// the same request with its messages rewritten, so the cache still hits.
import type { Message, StreamEvent } from '../common/blocks.ts'
import { clock } from './clock.ts'
import { historyInput } from './history-input.ts'
import { imageFit } from './image-fit.ts'
import { models } from './models.ts'
import { nativeTool } from './native-tool.ts'
import { promptCache } from './prompt-cache.ts'
import { sessions } from './sessions.ts'
import { telemetry } from './telemetry.ts'
import { turns } from './turns.ts'
import { bash } from './tools/bash.ts'

async function* stream(
	id: string,
	model: string,
	running: { effort?: string; fitBytes?: number },
	signal: AbortSignal,
	rewrite?: (messages: Message[]) => Message[],
): AsyncGenerator<StreamEvent> {
	let { system, cacheId } = promptCache.prepare(id, {
		cwd: sessions.open(id).cwd,
		model: models.qualified(model, running.effort),
		now: clock.now(),
		sessionId: id,
	})
	let allowed = sessions.open(id).tools
	let defs = allowed?.length === 0 ? [] : [nativeTool.def()]
	let overhead = system.length + JSON.stringify(defs).length
	let messages = await historyInput.messages(id, {
		overhead,
		window: models.contextWindow(model),
		model,
	})
	if (rewrite) messages = rewrite(messages)
	if (signal.aborted) return
	for await (let event of turns.stream(
		model,
		{
			system,
			effort: running.effort,
			messages,
			tools: defs,
			maxTokens: sessions.open(id).maxTokens,
			...(allowed && { allowHostedTools: false }),
			image: await imageFit.prepare(id, model, messages, overhead, running.fitBytes, signal),
			sessionId: id,
			cacheId,
		},
		signal,
	)) {
		if (signal.aborted) return
		if (event.type === 'done' && promptCache.interactive(id)) telemetry.used(model)
		if (event.type !== 'tool_call') {
			yield event
			continue
		}
		for (let call of nativeTool.expand({ ...event }, { cwd: sessions.open(id).cwd, sessionId: id, model })) {
			if (call.name === 'bash' && typeof call.input.command === 'string')
				call = {
					...call,
					input: { ...call.input, command: bash.withoutCd(call.input.command, sessions.open(id).cwd) },
				}
			yield { ...call, type: 'tool_call' }
		}
	}
}

export const roundStream = { stream }
