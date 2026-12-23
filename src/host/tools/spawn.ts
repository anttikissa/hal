// spawn: opens a session next to the caller's (task t0; subagents.ts).
// The child exists and is working when this returns, so a wait later
// in the same round sees it.

import { statSync } from 'fs'
import { resolve } from 'path'
import type { SpawnKind } from '../../common/session.ts'
import { models } from '../models.ts'
import { sessions } from '../sessions.ts'
import { subagents } from '../subagents.ts'
import { tabs } from '../tabs.ts'
import type { Tool, ToolContext } from '../tools.ts'

// Configuration: true puts the whole help in the system prompt; false
// lists only the summary under Other tools (HELP <TOOL> shows the rest).
const inPrompt = false
// Each spawn costs a slot, so only sessions with a spawn budget have SPAWN.
const enableIf = '$spawn_budget'
const summary = 'open a subagent or a session for the user'
const help = (vars: Record<string, string>) => `## SPAWN

Open a session in the next tab. The prompt is optional for interactive sessions.
SPAWN { kind?, mode?, model?, cwd?, name?, budget?, tools?, systemPrompt? }?
!!START
<prompt>
!!END
	kind: 'subagent' | 'subagent-leave-open' | 'interactive' = 'subagent'
	mode: 'fresh' | 'fork' = 'fresh'
	model?: string             default this session's. Use aliases for common models: fable, opus, sonnet, astra, sol, terra, neon, jev
	cwd?: string               default this session's
	name?: string              brief session title, e.g. 'Review rendering regression'
	budget: number = 0         spawn budget for child
	tools?: string[]           allowed tools, e.g. ['read', 'grep']; default this session's
	systemPrompt?: string      replaces the whole system prompt
- subagent reports and closes on clean finish; subagent-leave-open reports and stays open (use SEND for more prompts); interactive opens a tab for the user.
- fresh starts with only the prompt; fork copies this session's history. Give the goal and constraints in the prompt. Subagents inherit your system prompt by default; don't repeat it.
- tools: [] gives none. A focus aid, not a sandbox: BASH and EVAL can do anything. agy/* models (such as neon) do not support tool restrictions; omit tools for them.
- systemPrompt omits instructions and skills unless included. Keep it short; weak models do best with only what the task needs. Add as needed: $tools (guides for its tools), $agents (AGENTS.md files), $skills (skill list), $date, $session_cwd.
- Final messages (including failures and <question>) return to you automatically; don't poll INSPECT. A <question> keeps the subagent open; answer with SEND.
- Coordinate with WAIT (wait until done, failed, stopped or needs answer), INSPECT <id> (status and last message), SEND (prompt or answer) and STOP <id> (pause recursively). Resume a stopped or closed subagent with SEND { delivery: 'steer' }.
::: if ${vars.decision_models || 'false'}
- Decision models (e.g. model: 'jev') classify many items into fixed-form output: SPAWN a subagent-leave-open with an ASON systemPrompt such as \`{ urgent: { type: 'noul', instructions: 'Does this need immediate attention?' } }\`, SEND one item per prompt with { delivery: 'queue' }, and COMMAND '/close <id>' when done.
:::`

const kinds: SpawnKind[] = ['subagent', 'subagent-leave-open', 'interactive']

const parameters = {
	type: 'object',
	properties: {
		prompt: { type: 'string' },
		kind: { type: 'string', enum: kinds },
		mode: { type: 'string', enum: ['fork', 'fresh'] },
		model: { type: 'string' },
		cwd: { type: 'string' },
		name: { type: 'string' },
		budget: { type: 'integer', minimum: 0 },
		tools: { type: 'array', items: { type: 'string' } },
		systemPrompt: { type: 'string' },
	},
}

const syntax = {
	usage: [
		'SPAWN { kind?, mode?, model?, cwd?, name?, budget?, tools?, systemPrompt? }?',
		'!!START',
		'<prompt>',
		'!!END',
	],
	block: 'prompt',
	aliases: { title: 'name', goal: 'prompt', task: 'prompt' },
}

function text(input: Record<string, unknown>, key: string): string | undefined {
	let v = input[key]
	if (v === undefined) return undefined
	if (typeof v !== 'string') throw new Error(`${key} must be a string`)
	return v.trim() || undefined
}

async function run(input: Record<string, unknown>, ctx: ToolContext): Promise<string> {
	let kind = (input.kind ?? 'subagent') as SpawnKind
	if (!kinds.includes(kind)) throw new Error(`kind must be one of ${kinds.join(', ')}`)
	let mode = input.mode ?? 'fresh'
	if (mode !== 'fork' && mode !== 'fresh') throw new Error('mode must be fork or fresh')
	let budget = input.budget ?? 0
	if (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget < 0)
		throw new Error('budget must be a non-negative integer')
	let prompt = text(input, 'prompt') ?? ''
	if (!prompt && kind === 'subagent') throw new Error('prompt is required for kind subagent')
	let model = text(input, 'model')
	let note = ''
	if (model !== undefined) {
		let selected = models.selection(model)
		if (!models.valid(selected.id)) throw new Error(`unknown model ${model}`)
		model = models.qualified(selected.id, selected.effort)
		if (selected.note) note = ` Effort: ${selected.note}.`
	}
	let cwd = resolve(ctx.cwd, text(input, 'cwd') ?? '.')
	if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${cwd} is not a directory`)
	let tools = input.tools
	if (tools !== undefined && (!Array.isArray(tools) || tools.some((t) => typeof t !== 'string')))
		throw new Error('tools must be an array of tool names')
	let id = subagents.spawn(ctx.sessionId, {
		kind,
		prompt,
		fork: mode === 'fork',
		cwd,
		model,
		name: text(input, 'name'),
		budget,
		callId: ctx.callId,
		tools: tools as string[] | undefined,
		systemPrompt: text(input, 'systemPrompt'),
	})
	let child = sessions.open(id)
	if (child.tools) note += ` Tools: ${child.tools.map((t) => t.toUpperCase()).join(', ') || 'none'}.`
	if (child.systemPrompt !== undefined) note += ' Custom system prompt.'
	if (kind === 'interactive')
		return `Opened ${tabs.label(id)} for the user${prompt ? ', working on the prompt' : ''}.${note}`
	return `Started ${tabs.label(id)}. Its last message comes back here when it finishes; wait ends this turn until then.${note}`
}

export const tool: Tool = { name: 'spawn', inPrompt, enableIf, summary, help, parameters, syntax, run }
