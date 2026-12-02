// The one native tool providers see (task 3fv): `tool`, whose input is
// { cmd: string } in the grammar of common/call-text.ts; this module
// maps it onto the tools in src/host/tools/, whose modules own their
// call syntax (Tool.syntax). History keeps the resolved call with the
// original text, which replay sends back verbatim; the native call
// itself never runs: resolution happens as the call arrives (turns.ts)
// and a call that fails to resolve becomes an error result.

import { toolPresentations } from './tool-presentation.ts'
import { toolCard } from './tool-card.ts'
import { callText } from '../common/call-text.ts'
import type { ToolCallBlock } from '../common/blocks.ts'
import type { ToolDef } from './provider.ts'
import { type CallContext, type Tool, tools } from './tools.ts'
import { systemPrompt } from './system-prompt.ts'
import { quirks } from './quirks.ts'

const name = 'tool'

type Schema = {
	properties?: Record<string, { type?: string; description?: string; default?: unknown; items?: { type?: string } }>
	required?: string[]
}
const schema = (tool: Tool<unknown>) => tool.parameters as Schema

function def(): ToolDef {
	return {
		name,
		description: 'Call tool(s). You must use parallel calls for file reading and research.',
		inputSchema: {
			type: 'object',
			properties: {
				cmd: {
					type: 'string',
					description: `One or more of "<TOOL> <args...>" on separate lines, e.g. 'READ "src/main.ts:1-80"' or 'GREP "TODO" { in: "src" }'. HELP <TOOL> gives the exact syntax of one. Only wholly read-only work runs in parallel; any side-effectful call makes the whole round sequential. WAIT always runs last.`,
				},
			},
			required: ['cmd'],
			additionalProperties: false,
		},
	}
}

function find(id: string): Tool<unknown> {
	let tool = tools.all().find((t) => t.name === id)
	if (!tool)
		throw new Error(
			`unknown tool ${id.toUpperCase()} in tool's cmd; available: ${tools
				.all()
				.map((t) => t.name.toUpperCase())
				.join(', ')}. HELP lists them; shell commands go in BASH "..."`,
		)
	return tool
}

// Positional strings fill the tool's positional fields in order; an
// object argument supplies fields by name; a !!START block fills
// syntax.block (task 0nt). Every tool takes an optional
// purpose, as a comment or a description field; it becomes the description
// where the tool has one and is dropped elsewhere.
function generic(tool: Tool<unknown>, raw: string): Record<string, unknown> {
	let { values, purpose, unclosed, block } = callText.values(raw)
	let { properties = {}, required = [] } = schema(tool)
	let field = tool.syntax?.block
	let positional = (tool.syntax?.positional ?? required).filter((k) => block === undefined || k !== field)
	let input: Record<string, unknown> = {}
	let next = 0
	let usage = () => `Usage: ${nativeTool.usage(tool).join(' | ')}`
	if (block !== undefined) {
		if (!field) throw new Error(`${tool.name.toUpperCase()} takes no !!START block. ${usage()}`)
		input[field] = block
	}
	for (let value of values) {
		// [{ … }] stands for { … }.
		if (
			Array.isArray(value) &&
			value.length === 1 &&
			value[0] &&
			typeof value[0] === 'object' &&
			!Array.isArray(value[0])
		)
			value = value[0]
		if (value && typeof value === 'object' && !Array.isArray(value)) {
			for (let [field, v] of Object.entries(value)) {
				let alias = tool.syntax?.aliases?.[field]
				if (alias === null || (field === 'description' && !Object.hasOwn(properties, field))) continue
				let key = alias !== undefined && !Object.hasOwn(properties, field) ? alias : field
				if (!Object.hasOwn(properties, key))
					throw new Error(`${tool.name.toUpperCase()} has no field '${key}'. ${usage()}`)
				if (Object.hasOwn(input, key)) throw new Error(`${tool.name.toUpperCase()} got '${key}' twice. ${usage()}`)
				input[key] = v
			}
			continue
		}
		let key = positional[next]
		if (key === undefined)
			throw new Error(
				`${tool.name.toUpperCase()} takes ${positional.length} plain argument${positional.length === 1 ? '' : 's'}, got another: ${JSON.stringify(value)}. ${usage()}`,
			)
		// A list field takes every plain argument: WAIT "a" "b" { timeout }.
		if (properties[key]?.type === 'array') {
			input[key] = [...((input[key] as unknown[]) ?? []), ...[value].flat()]
			continue
		}
		next++
		if (Object.hasOwn(input, key)) throw new Error(`${tool.name.toUpperCase()} got '${key}' twice. ${usage()}`)
		input[key] = value
	}
	if (purpose && Object.hasOwn(properties, 'description') && input.description === undefined)
		input.description = purpose
	let missing = required.filter((k) => input[k] === undefined)
	if (missing.length)
		throw new Error(
			`${tool.name.toUpperCase()} is missing ${missing.join(', ')}${unclosed ? ' (an unclosed /* comment ran to its line end; close it with */)' : ''}. ${usage()}`,
		)
	return input
}

// The internal call a call text stands for. Throws with what is wrong.
// `ctx`: the session it serves, when known (task pf2). Strict syntax
// first; only its failure reaches quirks (task hq6).
function resolve(text: unknown, ctx?: CallContext): { name: string; input: Record<string, unknown> } {
	return quirks.resolve(text, ctx, (text) => nativeTool.strict(text, ctx))
}

// Marker lines mean block syntax, which only the generic grammar reads;
// EDIT has its own.
function strict(text: unknown, ctx?: CallContext): { name: string; input: Record<string, unknown> } {
	let parsed = callText.parse(text)
	let tool = nativeTool.find(parsed.name)
	let custom =
		tool.syntax?.resolve && (tool.name === 'edit' || tool.name === 'compact' || !callText.hasMarker(parsed.raw))
	let resolved = custom
		? tool.syntax!.resolve!(parsed.raw, ctx)
		: { name: tool.name, input: nativeTool.generic(tool, parsed.raw) }
	if (parsed.purpose && schema(tool).properties?.description)
		resolved.input.description = [resolved.input.description, parsed.purpose].filter(Boolean).join(' ')
	return resolved
}

// A provider's native call as history keeps it: the internal call plus
// the text, or unchanged when it does not resolve (tools.run then
// reports why).
function arrived(call: ToolCallBlock, ctx?: CallContext): ToolCallBlock {
	let texts = call.name === name && call.cmd === undefined ? [call.input.cmd] : topLevel(call)
	for (let text of texts)
		try {
			let { name: tool, input } = nativeTool.resolve(text, ctx)
			call = { type: 'tool_call', id: call.id, name: tool, input, cmd: text as string }
			break
		} catch {}
	return toolPresentations.attach(call, call)
}

// A Hal tool called at the top level with { cmd } means the same call
// through `tool` (seen: compact, read_entry; task gtw). Readings in
// order: the text as a call, the name before it, the text as one string.
// Tested once, then the tests were deleted. If you change this code,
// first write tests for: compact { cmd: prose }, compact { cmd:
// 'COMPACT "s"' }, read_entry { cmd: 'a/1' }, bash { command } unchanged,
// unknown names unchanged.
function topLevel(call: ToolCallBlock): string[] {
	let id = call.name.toLowerCase()
	let cmd = call.input.cmd
	if (call.name === name || call.cmd !== undefined || typeof cmd !== 'string' || Object.keys(call.input).length !== 1)
		return []
	if (!isTool(id)) return []
	if (new RegExp(`^\\s*${id}\\b`, 'i').test(cmd)) return [cmd]
	return [`${id.toUpperCase()} ${cmd}`, `${id.toUpperCase()} ${JSON.stringify(cmd)}`]
}

function isTool(name: string): boolean {
	return tools.all().some((t) => t.name === name)
}

function multiple(text: string, ctx?: CallContext) {
	return callText.split(text, isTool).map((cmd) => ({ ...nativeTool.resolve(cmd, ctx), cmd }))
}

function expand(call: ToolCallBlock, ctx?: CallContext): ToolCallBlock[] {
	if (call.name !== name || call.cmd !== undefined || typeof call.input.cmd !== 'string')
		return [nativeTool.arrived(call, ctx)]
	try {
		let commands = callText.split(quirks.joined(call.input.cmd, ctx) ?? call.input.cmd, isTool)
		if (commands.length < 2) return [nativeTool.arrived(call, ctx)]
		let resolved = commands.map((cmd) => ({ ...nativeTool.resolve(cmd, ctx), cmd }))
		return resolved.map((resolved, i) => {
			let member: ToolCallBlock = {
				type: 'tool_call',
				id: i ? crypto.randomUUID() : call.id,
				...resolved,
				sequence: call.id,
			}
			return toolPresentations.attach(member, member)
		})
	} catch {
		return [nativeTool.arrived(call, ctx)]
	}
}

// HELP's tool list follows a multi-line usage (EDIT) with an empty row so it
// stands out; markers must start their lines, so it is never indented.
function shown(tool: Tool<unknown>, interactive = false): string[] {
	let lines = usage(tool, interactive),
		name = tool.name.toUpperCase()
	return lines.every((u) => u === name || u.startsWith(`${name} `)) ? lines : [...lines, '']
}

// Line up trailing `// comments` of usage lines in one column.
function align(lines: string[]): string[] {
	let split = lines.map((u) => /^(.*?\S)\s+(\/\/ .*)$/.exec(u))
	let width = Math.max(0, ...split.map((m) => m?.[1]!.length ?? 0)) + 3
	return lines.map((u, i) => (split[i] ? split[i]![1]!.padEnd(width) + split[i]![2] : u))
}

// Exact syntax lines, from the module or its schema. Interactive sessions
// also see where the purpose comment goes, for tools that keep it (task 2bq).
function usage(tool: Tool<unknown>, interactive = false): string[] {
	if (interactive) {
		let lines = usage(tool),
			name = tool.name.toUpperCase()
		let keeps = Object.hasOwn(schema(tool).properties ?? {}, 'description') || toolCard.has(tool)
		if (!keeps || lines.some((u) => u.includes('/*'))) return lines
		return lines.map((u) => (u === name || u.startsWith(`${name} `) ? u.replace(name, `${name} /* <purpose> */`) : u))
	}
	if (tool.syntax?.usage) return tool.syntax.usage
	let { properties = {}, required = [] } = schema(tool)
	let positional = tool.syntax?.positional ?? required
	let rest = Object.keys(properties).filter((k) => !positional.includes(k) && k !== 'description')
	let args = positional.map((k) => (required.includes(k) ? `'<${k}>'` : `'<${k}>'?`))
	if (rest.length) {
		let fields = rest.map((k) => (required.includes(k) ? k : `${k}?`)).join(', ')
		args.push(rest.some((k) => required.includes(k)) ? `{ ${fields} }` : `{ ${fields} }?`)
	}
	return [[tool.name.toUpperCase(), ...args].join(' ')]
}

// HELP for one tool: description, syntax, every documented field. A field
// without a description is internal, e.g. one a tool's own parser fills.
function help(tool: Tool<unknown>, interactive = false): string {
	let { properties = {}, required = [] } = schema(tool)
	let fields = Object.entries(properties)
		.filter(([, p]) => p.description)
		.map(([key, p]) => {
			let type = p.type === 'array' ? `${p.items?.type ?? 'value'} list` : (p.type ?? 'value')
			let text = p.description
			let extra = `${required.includes(key) ? ', required' : ''}${p.default !== undefined ? `, default ${JSON.stringify(p.default)}` : ''}`
			return `  ${key} (${type}${extra})${text ? `: ${text}` : ''}`
		})
	return [
		`${tool.name.toUpperCase()}: ${tool.description ?? tool.summary ?? ''}`,
		'',
		'Usage:',
		...align(usage(tool, interactive)).map((u) => `  ${u}`),
		...(fields.length ? ['', 'Fields:', ...fields] : []),
	].join('\n')
}

// A tool's help as this session sees it: a function help fills in the
// session's prompt variables; purpose comments after a tool name are
// taught only to interactive sessions (task 2bq).
function guide(tool: Tool<unknown>, interactive: boolean, vars: Record<string, string>): string {
	let help = typeof tool.help === 'function' ? tool.help(vars) : (tool.help ?? '')
	return interactive ? help : help.replace(/^([\t ]*[A-Z][A-Z_]*) \/\*.*?\*\//gm, '$1')
}

// The system prompt's $tools (task 5t3): the help of each tool with
// inPrompt, then an Other tools line for each other tool with a summary
// (HELP has none: the prompt names it); the model learns the rest with
// HELP. `allowed`: the tools this session may call; a tool whose enableIf
// fails is left out. Each guide renders on its own, so a $name it shows
// stays as written.
function guides(
	allowed?: string[],
	interactive = true,
	vars: Record<string, string> = {},
	problems?: string[],
): string {
	let shown = tools
		.all()
		.filter(
			(t) => (!allowed || allowed.includes(t.name)) && (!t.enableIf || systemPrompt.holds(t.enableIf, vars, problems)),
		)
	let sections = shown
		.filter((t) => t.inPrompt)
		.sort((a, b) => (a.name === 'eval' ? -1 : b.name === 'eval' ? 1 : 0))
		.map((t) => systemPrompt.template(nativeTool.guide(t, interactive, vars), problems))
	let others = shown.flatMap((t) => {
		let summary = t.summary ?? t.syntax?.summary
		return !t.inPrompt && summary ? [`\t${t.name.toUpperCase()} ${summary}`] : []
	})
	if (others.length) sections.push(`## Other tools\n${others.join('\n')}`)
	return sections.join('\n\n')
}

export const nativeTool = {
	name,
	def,
	find,
	generic,
	resolve,
	strict,
	arrived,
	multiple,
	expand,
	usage,
	shown,
	align,
	help,
	guide,
	guides,
}
