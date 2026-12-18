// Sample cards the intro's theme question shows, one per card kind, so
// the user sees how each theme colors them. Colors come from the theme
// itself: the terminal reads `colors`, the web its classes.
import { colors, type Style } from './colors.ts'

// A plugin tool's hue (colors.cardHue): blue.
const BLUE = 250

const list: { cls: string; style: () => Style; text: string; italic?: true }[] = [
	{ cls: 'user', style: () => colors.user(), text: 'You: Your prompts look like this.' },
	{ cls: 'thinking', style: () => colors.thinking(), text: 'Thinking: This is how the model thinks.', italic: true },
	{
		cls: 'tool-read',
		style: () => colors.toolRead(),
		text: 'read: This is a "safe" tool call that usually reads or analyzes.',
	},
	{ cls: `tool-hue-${BLUE}`, style: () => colors.cardHue(BLUE), text: 'calendar: Plugin tools have their own colors.' },
	{
		cls: 'tool-bash',
		style: () => colors.toolBash(),
		text: 'bash: This color indicates that the tool call might have done some side effects.',
	},
	{ cls: 'message', style: () => colors.message(), text: 'From another tab: Messages between tabs look like this.' },
	{ cls: 'assistant', style: () => colors.assistant(), text: 'Hal: My replies look like this.' },
]

export const themeSamples = { list }
