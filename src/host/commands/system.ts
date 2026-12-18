// /system: inspect exactly the assembled prompt the next provider call uses.
import type { SlashCommand } from '../commands.ts'
import { clock } from '../clock.ts'
import { promptCache } from '../prompt-cache.ts'
import { systemPrompt } from '../system-prompt.ts'

export const command: SlashCommand = {
	help: () =>
		'/system [vars]: show the expanded system prompt and its size in bytes; vars shows the template variables instead.',
	complete: (args) =>
		'vars'.startsWith(args) ? [{ value: 'vars', description: 'show the template variables for this session' }] : [],
	run(args, _answers, ctx) {
		if (args && args !== 'vars') return { error: 'usage: /system [vars]' }
		let {
			text,
			problems,
			vars = {},
		} = systemPrompt.inspect(
			promptCache.input(ctx.sessionId, { cwd: ctx.cwd, model: ctx.model, now: clock.now(), sessionId: ctx.sessionId }),
		)
		let broken = problems.length ? `SYSTEM.md is broken (${systemPrompt.file()}):\n${problems.join('\n')}` : ''
		if (args) {
			let table = Object.entries(vars)
				.map(
					([name, value]) =>
						`$${name.padEnd(20)} ${value.includes('\n') ? `(${Buffer.byteLength(value)} bytes)` : value}`,
				)
				.join('\n')
			return broken ? { error: `${broken}\n\n${table}` } : { say: table }
		}
		if (broken) return { error: broken }
		return { say: `Expanded prompt: ${Buffer.byteLength(text)} bytes\n\n${text}` }
	},
}
