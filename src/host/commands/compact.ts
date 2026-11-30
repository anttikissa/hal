// /compact summarizes the context with the session's model; undo restores
// the prior context (tasks fgr, p3e).
import type { SlashCommand } from '../commands.ts'
import { contextTransitions } from '../context-transitions.ts'

export const command: SlashCommand = {
	help: () =>
		'/compact [focus]: summarize the context with the current model after active work settles; the latest requests and work stay verbatim. Full history stays; Escape cancels. Optional focus guides the summary.\n/compact undo: restore the context the latest compaction summarized, keeping later work; /rebase undo reverses it.',
	complete: (args) => ['undo'].filter((s) => s.startsWith(args)),
	run: (args, _answers, ctx) => {
		if (args.trim() === 'undo') return contextTransitions.undo(ctx.sessionId, 'compact', ctx.sender)
		return contextTransitions.request(ctx.sessionId, 'compact', '', ctx.sender, args.trim() || undefined)
	},
}
