// Both clients render the same read-only conversation in the intro's theme picker.
import { colors } from './colors.ts'
import type { Oklch } from './oklch.ts'
import type { Item } from './transcript.ts'

export type Sample = { fg: Oklch; bg?: Oklch; canvas: Oklch; title: Oklch; quiet: Oklch; output: Oklch; hint: Oklch }

const captions: Record<string, string> = {
	1: '← Your prompts look like this.',
	2: '← Model thinking.',
	3: '← A read-only tool call.',
	5: '← A tool call with possible side effects.',
	7: '← A message from another session.',
	8: '← A message to another session.',
	10: '← This is how Hal speaks to you.',
}

function items(ts?: string): Item[] {
	return [
		{ key: '1', ts, type: 'prompt', text: 'Why does the ship think there are seven people aboard?' },
		{ key: '2', ts, type: 'thinking', text: "Six crew members. Seven heartbeats. Let's check the sensors." },
		{ key: '3', ts, type: 'tool', id: 'manifest', name: 'read', input: { path: 'crew-manifest.txt' } },
		{ key: '4', ts, type: 'tool-result', id: 'manifest', output: 'Six humans. No passengers.' },
		{
			key: '5',
			ts,
			type: 'tool',
			id: 'scan',
			name: 'bash',
			input: { description: 'Save the latest thermal scan', command: 'thermal-scan --save thermal-scan.png' },
		},
		{
			key: '6',
			ts,
			type: 'tool-result',
			id: 'scan',
			output: '[exit 0]\nSaved thermal-scan.png. Seven heat signatures detected.',
		},
		{
			key: '7',
			ts,
			type: 'prompt',
			from: 'Engineering',
			label: 'tab 3 · Engineering',
			text: 'I found something moving in the ventilation ducts.',
		},
		{
			key: '8',
			ts,
			type: 'tool',
			id: 'reply',
			name: 'send',
			input: { to: '3', description: 'Check the ducts', text: 'Roger. Check the ducts.' },
		},
		{ key: '9', ts, type: 'tool-result', id: 'reply', output: 'Sent to tab 3 · Engineering: it started a turn' },
		{
			key: '10',
			ts,
			type: 'text',
			text: "Good news. It's a cat.\n\nBad news. Nobody brought a cat.\n\n...anyway, we were picking a color theme?",
		},
	]
}

function styles(): Sample[] {
	let canvas = colors.page().canvas ?? colors.screen
	return [
		colors.user(),
		colors.thinking(),
		colors.toolRead(),
		colors.toolBash(),
		colors.message(),
		colors.toolSend(),
		colors.assistant(),
	].map((s) => {
		let fg = s.fg!
		return {
			fg,
			bg: s.bg,
			title: s.title ?? colors.title(fg),
			canvas,
			hint: colors.help().description!,
			quiet: colors.quiet(fg, s.bg ?? colors.screen),
			output: s.output ?? colors.toolOutput(fg),
		}
	})
}

export const themeSamples = { items, styles, captions }
