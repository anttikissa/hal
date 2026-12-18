// /sync (tasks b81, 79m): open this terminal's sync review tab.
import type { SlashCommand } from '../commands.ts'

export const command: SlashCommand = {
	help: () =>
		"/sync: review USER.md and portable plugins that differ between this remote terminal's home and the host. A new tab on this tab's model summarizes the changes, links a page with the diffs and both copies, and writes nothing until you agree in the chat.",
	run: (_args, _answers, ctx) =>
		(require('../plugin-sync-session.ts') as typeof import('../plugin-sync-session.ts')).pluginSyncSession.open(
			ctx.sessionId,
			ctx.cwd,
		),
}
