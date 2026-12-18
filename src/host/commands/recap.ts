// /recap recalls a session's goal, progress and blockers (recap.ts).
import type { SlashCommand } from '../commands.ts'
import { recap } from '../recap.ts'
import { sessions } from '../sessions.ts'
import { tabs } from '../tabs.ts'

export const command: SlashCommand = {
	help: () =>
		"/recap [tab number|name|session id|all]: recall the goal, progress and blockers in at most 400 characters per session, using this tab's model. Runs in the background without interrupting any turn; all lists other open tabs. Automatic recaps on return after 24 idle hours can be enabled with /config sessionRecap true.",
	async run(args, _answers, ctx) {
		let ids = recap.targets(args, ctx.sessionId)
		let model = sessions.open(ctx.sessionId).model
		let lines = await Promise.all(
			ids.map(async (id) => {
				let text = await recap.summary(id, undefined, model).catch((e) => `failed: ${String(e)}`)
				return `Recap: ${args ? `${tabs.label(id)}: ` : ''}${text}`
			}),
		)
		return { say: lines.join('\n') || 'No other open tabs.' }
	},
}
