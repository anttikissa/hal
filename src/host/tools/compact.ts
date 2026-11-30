// Lets the model ask for compaction: Hal summarizes the context with the
// session's model at the next round boundary (task fgr).
import { contextTransitions } from '../context-transitions.ts'
import type { Tool, ToolContext } from '../tools.ts'

// Configuration: true puts the whole help in the system prompt; false
// lists only the summary under Other tools (HELP <TOOL> shows the rest).
const inPrompt = false
const summary = 'call it alone when context is large; Hal summarizes'
const help = `## COMPACT

Call it alone when context is large. It takes no arguments.
COMPACT
- Hal summarizes the context before the next round; the latest requests and work stay verbatim. Full history and /compact undo remain.`

const parameters = { type: 'object', properties: {} }

// Any text or block after COMPACT is ignored: Hal writes the summary.
const syntax = {
	usage: ['COMPACT'],
	block: 'text',
	resolve: () => ({ name: 'compact', input: {} }),
}

async function run(_input: Record<string, unknown>, ctx: ToolContext): Promise<string> {
	if (ctx.signal.aborted) throw new Error('turn stopped')
	let reply = contextTransitions.request(ctx.sessionId, 'compact', '', { origin: 'model' })
	if (reply.error) throw new Error(reply.error)
	return reply.result ?? reply.say ?? 'Context will compact after this round.'
}

export const tool: Tool = { name: 'compact', inPrompt, summary, help, parameters, syntax, run }
