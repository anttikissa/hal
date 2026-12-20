// Ask for explicit acceptance before the guide, including on a resumed turn.
import type { StreamEvent } from '../common/blocks.ts'
import type { Answers } from '../common/forms.ts'
import { config } from './config.ts'
import type { Reply } from './synthetic.ts'
import { telemetry } from './telemetry.ts'

const terms = `Use Hal at your own risk. What you do with it is your business and your responsibility. Hal's authors take no responsibility for it.

Anthropic, OpenAI, Google and others have their own rules, especially for subscriptions. Hal does its best to play by them. It's up to you to do the same.

As of December 2026, Hal uses Anthropic's Claude Agent SDK for Claude subscriptions. It talks to Google's Antigravity CLI through the Agent Client Protocol (agy acp).

Don't route your customers' requests through your personal subscription. That's a good way to get banned. Automatic account rotation on Google AI plans is a gray area, so we've disabled it by default to be on the safe side.`

const usage = `Hal sends a unique, cryptographically random installation ID, Hal's commit and the last model you used. No fingerprint. No email. The first time you finish /intro, Hal also sends your preset choices. Your name, language preferences, keys and anything you type stay out of these reports.

This helps us count active installations, see which models and settings people prefer and check how many installations a security bug affects.`

const dnt = "You've set DO_NOT_TRACK. Hal sends no usage data to anyone except the providers you choose to use."
const read = 'Read the Terms'
const accept = 'Accept the Terms'
const disable = 'Disable telemetry'
const title = 'First things first. Our Terms of Use are short and cover telemetry and how you can use Hal.'
const help = 'Esc or Ctrl-C to decline.'

async function* show(text: string): AsyncGenerator<StreamEvent> {
	yield { type: 'text', text: `${terms}\n\n${text}` }
	yield { type: 'done', reason: 'end' }
}

function ask(answers?: Answers): Reply | undefined {
	if (telemetry.store().accepted === true) return
	if (answers?.terms === accept || answers?.terms === 'Accept') {
		telemetry.accept()
		return
	}
	let blocked = telemetry.doNotTrack()
	let more = answers?.terms === read
	let stream = more ? show(blocked ? dnt : usage) : undefined
	if (more && !blocked) {
		let on = telemetry.enabled()
		return {
			stream,
			ask: {
				text: "Usage telemetry\nHal respects DO_NOT_TRACK. If you had it set, we wouldn't even be asking.",
				fields: [
					{
						type: 'choice',
						name: 'telemetry',
						options: [disable, on ? 'Keep telemetry enabled' : 'Enable telemetry'],
						initial: on ? 1 : 0,
					},
				],
			},
		}
	}
	if (answers?.telemetry && !blocked) config.update({ telemetry: answers.telemetry !== disable })
	if (!more && !answers?.telemetry) {
		return { ask: { text: title, fields: [{ type: 'choice', name: 'terms', options: [read, accept] }] } }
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
