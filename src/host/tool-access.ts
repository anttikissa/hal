// Keep nested calls, live colors and prompt editing on the same read-only decision.
import type { ToolCallBlock, ToolResultBlock } from '../common/blocks.ts'
import { toolPresentation } from '../common/tool-presentation.ts'
import type { SubCall } from './eval-card.ts'
import type { EvalRunState } from './eval-sdk.ts'
import { tools, type ToolContext } from './tools.ts'

function track(call: ToolCallBlock, ctx: ToolContext) {
	if (call.name !== 'bash' && call.name !== 'eval') return
	let declared = call.input.readOnly
	if (declared !== undefined && typeof declared !== 'boolean') throw new Error('readOnly must be a boolean')
	let effect = false
	let warning: string | undefined
	let parent = ctx.onEffect
	ctx.onEffect = (reason, declaredBy) => {
		let name = declared ? call.name.toUpperCase() : declaredBy
		if (effect && (!name || warning)) return
		if (name)
			warning = `You incorrectly declared ${name} read-only: ${reason}. Check for side effects before declaring future calls read-only.`
		parent?.(reason, name)
		if (!effect && call.name === 'eval') ctx.onOutput?.(toolPresentation.access(false))
		effect = true
	}
	if (declared && !tools.readOnly(call.name, call.input)) ctx.onEffect('BASH declared file changes')
	return (result: ToolResultBlock) => {
		if (result.commits?.length) ctx.onEffect?.(`${call.name.toUpperCase()} made a commit`)
		result.readOnly = !effect && (declared === true || result.presentation?.readOnly === true)
		if (result.presentation) result.presentation.readOnly = result.readOnly
		if (warning && !parent) result.output += `\n\n${warning}`
	}
}

async function nested(call: ToolCallBlock, ctx: ToolContext, state: EvalRunState, entry: SubCall, maxChars: number) {
	if (!entry.readOnly) ctx.onEffect?.(`it called ${call.name.toUpperCase()} without a read-only guarantee`)
	state.calls.push(entry)
	state.onSubCall?.({ op: 'start', call: entry })
	let reads = (state.reads ??= new Set())
	let wait = entry.readOnly ? state.writer : Promise.all([state.writer, ...reads])
	let gate = Promise.withResolvers<void>()
	if (entry.readOnly) reads.add(gate.promise)
	else state.writer = gate.promise
	if (wait) await wait
	let start = performance.now()
	try {
		return await tools.run(call, {
			...ctx,
			onEffect(reason, declaredBy) {
				entry.readOnly = false
				ctx.onEffect?.(reason, declaredBy)
			},
			onOutput: undefined,
			holdOutput: undefined,
			maxChars,
			maxLines: Infinity,
		})
	} finally {
		entry.ms = Math.round(performance.now() - start)
		reads.delete(gate.promise)
		gate.resolve()
	}
}

export const toolAccess = { track, nested }
