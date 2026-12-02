// help: exact call syntax, collected from the tool modules themselves
// (nativeTool.help), never from a separate list (task 3fv).

import { nativeTool } from '../native-tool.ts'
import { promptCache } from '../prompt-cache.ts'
import { systemPrompt } from '../system-prompt.ts'
import { type Tool, type ToolContext, tools } from '../tools.ts'

// Configuration: true puts the whole help in the system prompt; false
// leaves HELP out of the tool list (the prompt names it).
const inPrompt = false
const help = `## HELP

Explain a tool: its syntax, fields, defaults and units. Without a name, list every tool with its syntax.
HELP '<TOOL>'?`

const parameters = { type: 'object', properties: { name: { type: 'string' } } }

const syntax = { positional: ['name'], usage: ["HELP '<TOOL>'?"] }

async function run(input: Record<string, unknown>, ctx: ToolContext): Promise<string> {
	if (input.name !== undefined && typeof input.name !== 'string')
		throw new Error('name must be a tool name, e.g. HELP EDIT')
	// Purpose comments are taught only to interactive sessions (task 2bq).
	let interactive = promptCache.interactive(ctx.sessionId)
	if (input.name) {
		let found = nativeTool.find(input.name.toLowerCase())
		if (!found.help) return nativeTool.help(found, interactive)
		let problems: string[] = []
		let vars = systemPrompt.vars(promptCache.input(ctx.sessionId, { interactive }))
		let text = systemPrompt.template(nativeTool.guide(found, interactive, vars), problems)
		if (problems.length) throw new Error(`HELP ${found.name.toUpperCase()}: ${problems.join('; ')}`)
		return text
	}
	let lines = tools.allowed(ctx.sessionId).flatMap((t) => nativeTool.shown(t, interactive))
	return [
		`Syntax: <TOOL> ${interactive ? '/* <purpose> */? ' : ''}<args>...`,
		'',
		'<args> are JS string or object literals; a !!START ... !!END block holds raw text. ? marks optional.',
		...(interactive ? ["Hal shows <purpose> to the user as the call's title."] : []),
		'Run HELP <TOOL> for details.',
		'',
		'Tools:',
		'',
		...nativeTool.align(lines),
	].join('\n')
}

export const tool: Tool = { name: 'help', inPrompt, help, readOnly: true, parameters, syntax, run }
