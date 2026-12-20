// Ask for explicit acceptance before the guide, including on a resumed turn.
import type { StreamEvent } from '../common/blocks.ts'
import type { Answers } from '../common/forms.ts'
import { replay, type HistoryRecord } from '../common/replay.ts'
import { config } from './config.ts'
import { intro } from './intro.ts'
import type { Reply } from './synthetic.ts'
import { telemetry } from './telemetry.ts'

const usage = `Telemetry: Hal sends a unique, random installation ID, its version, the last model you used and your intro answers, minus personal information. Opt out below if you'd rather we didn't track you at all.`
const dnt = "Telemetry: You've set DO_NOT_TRACK, so Hal sends us no usage data."
const read = 'Read the Terms'
const accept = 'Accept the Terms'
const enable = "Yes, that's fine"
const title = 'First things first. Our Terms of Use are short and cover telemetry and how you can use Hal.'
const help = 'Esc or Ctrl-C to decline.'

async function* show(text: string): AsyncGenerator<StreamEvent> {
	let terms = `We do our best to keep up with the providers' ever-changing terms. Hal uses Anthropic's official Claude Agent SDK to access your Claude subscription and Google's Antigravity CLI via ACP to access Gemini models. That said, the rules can change, and the risk of getting your account banned is yours to take.

Hal is easy to automate (try \`hal -p\`), but don't use it to resell your subscriptions. That's a good way to get banned. If you're routing your customers' requests through Hal, use API keys instead.

${text}

Hal is open source. Hack it all you want. Install any plugin you like. It's yours now. Have fun and be responsible.`
	yield { type: 'text', text: terms }
	yield { type: 'done', reason: 'end' }
}

function ask(records: HistoryRecord[], answers?: Answers): Reply | undefined {
	if (telemetry.store().accepted === true) return
	let current = replay.current(records)
	let run = current.slice(current.findLastIndex((r) => r.type === 'reset') + 1)
	let automatic = !run.some((r) => r.type === 'output' && r.text === intro.restart)
	let greeted = run.some(
		(r) => r.type === 'assistant' && r.block.type === 'text' && r.block.text.includes(intro.greeting),
	)
	if (answers?.terms === accept || answers?.terms === 'Accept') {
		telemetry.accept()
		return automatic && greeted ? { say: intro.tips } : undefined
	}
	let blocked = telemetry.doNotTrack()
	let more = answers?.terms === read
	let stream = more ? show(blocked ? dnt : usage) : undefined
	if (more && !blocked) {
		let on = telemetry.enabled()
		return {
			stream,
			ask: {
				text: 'May we collect this usage data?',
				fields: [
					{
						type: 'choice',
						name: 'telemetry',
						options: [enable, 'No, disable telemetry'],
						initial: on ? 0 : 1,
					},
				],
			},
		}
	}
	if (answers?.telemetry && !blocked) config.update({ telemetry: answers.telemetry === enable })
	if (!more && !answers?.telemetry) {
		return {
			say: automatic && !greeted ? intro.greeting : undefined,
			ask: { text: title, fields: [{ type: 'choice', name: 'terms', options: [read, accept] }] },
		}
	}
	let detail = blocked ? 'DO_NOT_TRACK is set. Telemetry is off.' : 'Telemetry is off.'
	if (telemetry.enabled()) detail = 'Telemetry is on.'
	return {
		stream,
		ask: {
			text: `Do you accept Hal's Terms of Use?\n${detail}`,
			fields: [{ type: 'choice', name: 'terms', options: ['Accept'], help }],
		},
	}
}

export const introTerms = { ask }
