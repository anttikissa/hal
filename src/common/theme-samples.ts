// Sample cards the intro's theme question shows, one per card kind, so
// the user sees how each theme colors them. styles() reads the colors
// in effect: the host applies each theme in turn (theme.samples).
import { colors, type Style } from './colors.ts'
import type { Oklch } from './oklch.ts'

export type Sample = { text: string; fg: Oklch; bg?: Oklch; italic?: true }

const list: { style: () => Style; text: string; italic?: true }[] = [
	{ style: () => colors.user(), text: 'You\nWhy does the ship think there are seven people aboard?' },
	{
		style: () => colors.thinking(),
		text: "Thinking\nSix crew members. Seven heartbeats. Let's check the sensors.",
		italic: true,
	},
	{ style: () => colors.toolRead(), text: 'READ crew-manifest.txt\nSix humans. No passengers.' },
	{
		style: () => colors.toolBash(),
		text: 'BASH Save the latest thermal scan\nSaved thermal-scan.png. Seven heat signatures detected.',
	},
	{
		style: () => colors.message(),
		text: 'From Engineering (tab 3)\nI found something moving in the ventilation ducts.',
	},
	{ style: () => colors.assistant(), text: "Hal\nGood news. It's a cat.\nBad news. Nobody brought a cat." },
]

function styles(): Sample[] {
	return list.map((s) => {
		let st = s.style()
		return { text: s.text, fg: st.fg!, bg: st.bg, ...(s.italic && { italic: s.italic }) }
	})
}

export const themeSamples = { styles }
