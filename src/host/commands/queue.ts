// /queue manages durable waiting messages (queued and pending steering).
// Tasks: jq, gr4, rqq.
import type { InboxItem } from '../../common/inbox.ts'
import { sendKeys } from '../../common/send-keys.ts'
import type { SlashCommand } from '../commands.ts'
import { host } from '../host.ts'
import { prompts } from '../prompts.ts'
import { queueEdits } from '../queue-edits.ts'
import { queueNext } from '../queue-next.ts'
import { slash } from '../slash.ts'
import { status } from '../status.ts'

const tagOf = (m: InboxItem) =>
	m.delivery === 'after-turn' ? '' : m.delivery === 'next-round' ? '(next round) ' : '(steering) '

// The web's × names an inbox id explicitly, so a queue that changed in
// between cannot shift the target. Bare drop takes the newest message:
// usually the one just queued by mistake. Other text after /queue is a prompt.
const dropPattern = /^drop(?:\s+(?:(\d+)|--id\s+(\S+)))?$/
function target(id: string, key: string, byId = false): { n: number; item?: InboxItem } {
	let waiting = status.inboxOf(id)
	let n = !byId && /^\d+$/.test(key) ? Number(key) : waiting.findIndex((m) => m.id === key) + 1
	return { n, item: n > 0 ? waiting[n - 1] : undefined }
}
const operations = ['next', 'now', 'drop', 'undo', 'clear', 'help']
function dropKey(id: string, drop: RegExpMatchArray): string {
	return drop[1] ?? drop[2] ?? String(status.inboxOf(id).length)
}

export const command: SlashCommand = {
	help: () =>
		[
			'/queue lists waiting messages.',
			`/queue <message> queues a message, like ${sendKeys.name('queue')}.`,
			`/queue next [n] soft-steers a running turn with the oldest or nth message, or runs it when idle (${sendKeys.name('soft-steer')} on an empty prompt).`,
			`/queue now [n] steers with the oldest or nth message (${sendKeys.name('steer')}).`,
			'/queue undo queues the message /queue next moved again, if the turn has not read it (Cmd-Z on an empty prompt).',
			'/queue drop [n] drops the nth message in the list, or the newest.',
			'/queue clear drops all queued messages.',
		].join('\n'),
	complete(args, ctx) {
		let numbered = args.match(/^(next|now|drop)\s+\d*$/)
		if (numbered)
			return status
				.inboxOf(ctx.sessionId)
				.flatMap((m, i) => (numbered[1] === 'drop' || m.delivery === 'after-turn' ? [`${numbered[1]} ${i + 1}`] : []))
				.filter((c) => c.startsWith(args))
		return operations.filter((o) => o.startsWith(args))
	},
	record(args, id) {
		let drop = args.match(dropPattern)
		if (drop) {
			let { n } = target(id, dropKey(id, drop), drop[2] !== undefined)
			return n > 0 ? `/queue drop ${n}` : undefined
		}
		let m = args.match(/^(next|now)\s+(\S+)$/)
		let n = m ? target(id, m[2]!).n : 0
		return n > 0 ? `/queue ${m![1]} ${n}` : undefined
	},
	run(args, _answers, ctx) {
		let id = ctx.sessionId
		let waiting = status.inboxOf(id)
		if (!args)
			return {
				say: waiting.length
					? waiting.map((m, i) => `${i + 1}. ${tagOf(m)}${m.text}`).join('\n')
					: 'The queue is empty.',
			}
		if (args === 'help') return { say: command.help!('') }
		if (args === 'clear') {
			let queued = waiting.filter((m) => m.delivery === 'after-turn')
			if (!queued.length) return { say: 'The queue is empty.' }
			queued.forEach((item, i) => slash.drop(id, item, i + 1))
			host.broadcast(id, { type: 'inbox', sessionId: id, inbox: status.inboxOf(id) })
			return {}
		}
		let drop = args.match(dropPattern)
		if (drop) {
			if (!waiting.length) return { error: 'The queue is empty.' }
			let key = dropKey(id, drop)
			let { n, item } = target(id, key, drop[2] !== undefined)
			if (!item)
				return {
					error:
						drop[2] === undefined
							? `There is no waiting message ${key}. There ${waiting.length === 1 ? 'is 1' : `are ${waiting.length}`}.`
							: 'That message is no longer queued: it was already delivered or dropped.',
				}
			if (item.id === queueEdits.held(id))
				return { error: 'That message is being edited; save or cancel the edit first.' }
			// The others keep their order.
			slash.drop(id, item, n)
			host.broadcast(id, { type: 'inbox', sessionId: id, inbox: status.inboxOf(id) })
			return {}
		}
		let early = args.match(/^(next|now)(?:\s+(\S+))?$/)
		if (early) {
			let item = early[2] === undefined ? undefined : target(id, early[2]).item
			if (early[2] !== undefined && !item)
				return { error: 'That message is no longer queued: it was already delivered or dropped.' }
			if (item && item.delivery !== 'after-turn') return { error: 'That message is already scheduled for this turn.' }
			return queueNext.send(id, early[1] === 'now', item?.id)
		}
		if (args === 'undo') return queueNext.undo(id)
		let refused = prompts.submit(id, args, undefined, 'queue')
		return refused ? { error: refused } : { say: 'Queued.' }
	},
}
