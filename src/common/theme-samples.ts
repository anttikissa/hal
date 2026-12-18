// Sample cards the intro's theme question shows, one per card kind, so
// the user sees how each theme colors them. styles() reads the colors
// in effect: the host applies each theme in turn (theme.samples).
import { colors, type Style } from './colors.ts'
import type { Oklch } from './oklch.ts'

export type Sample = { text: string; fg: Oklch; bg: Oklch; italic?: true }

// A plugin tool's hue (colors.cardHue): blue.
const BLUE = 250

const list: { style: () => Style; text: string; italic?: true }[] = [
	{ style: () => colors.user(), text: 'You: Your prompts look like this.' },
	{ style: () => colors.thinking(), text: 'Thinking: This is how the model thinks.', italic: true },
	{ style: () => colors.toolRead(), text: 'read: This is a "safe" tool call that usually reads or analyzes.' },
	{ style: () => colors.cardHue(BLUE), text: 'calendar: Plugin tools have their own colors.' },
	{
		style: () => colors.toolBash(),
		text: 'bash: This color indicates that the tool call might have done some side effects.',
	},
	{ style: () => colors.message(), text: 'From another tab: Messages between tabs look like this.' },
	{ style: () => colors.assistant(), text: 'Hal: My replies look like this.' },
]

// The samples in the current colors; a card with no background of its
// own sits on the page's.
function styles(): Sample[] {
	let canvas = colors.page().canvas ?? colors.screen
	return list.map((s) => {
		let st = s.style()
		return { text: s.text, fg: st.fg!, bg: st.bg ?? canvas, ...(s.italic && { italic: s.italic }) }
	})
}

export const themeSamples = { styles }
