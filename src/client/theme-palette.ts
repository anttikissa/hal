// Building blocks for theme plugins: themePlugin applies a look of field
// overrides on the base; palette builds a full look from a few base
// values, so a theme names only what makes it different.
import { colors, DERIVED, type Look, type Style } from '../common/colors.ts'
import type { Oklch } from '../common/oklch.ts'
import { render } from './render.ts'
import type { Plugin } from '../host/plugins.ts'

// A hue at the shared text lightness and vividness, or a whole color.
type Color = number | Oklch
export type Palette = {
	background: Oklch
	cardLightness?: number
	// Chroma of colored text; card tints get a third of it.
	vividness: number
	// Hal's replies, links, the update hint and the project colors.
	reply: Color
	// The user's messages and the prompt.
	user: Color
	// Read-only tools and the active tab.
	read: Color
	// Tools with side effects, forks and background jobs.
	write: Color
	// Messages between sessions.
	message: Color
	// Hue of error text; red (29) when unset.
	error?: number
	// Chroma of the grays (questions, status, hints), in the background's
	// hue; 0 keeps them gray.
	neutral?: number
}

export function palette(p: Palette): Look {
	const textL = 0.84
	const cardL = p.cardLightness ?? p.background[0] + 0.05
	const text = (c: Color): Oklch => (typeof c === 'number' ? [textL, p.vividness, c] : c)
	// A card is tinted in its text's hue, always enough to tell cards apart.
	const tint = (fg: Oklch): Oklch => [cardL, Math.max(0.035, fg[1] * 0.3), fg[2]]
	const card = (c: Color): Style => ({ fg: text(c), bg: tint(text(c)) })
	// Info, warning and error cards: code a step brighter than the text,
	// links on a slightly lighter background.
	const notice = (fg: Oklch, chroma: number): Style => ({
		fg,
		bg: [cardL, chroma, fg[2]],
		code: [Math.min(0.95, fg[0] + 0.08), fg[1] * 0.8, fg[2]],
		linkBg: [cardL + 0.05, chroma * 1.2, fg[2]],
	})
	const r = text(p.reply)
	const look: Look = {
		screen: p.background,
		fgL: textL,
		fgC: p.vividness,
		bgL: cardL,
		bgC: p.vividness * 0.3,
		// Titles: brighter than their text, a little less vivid.
		title: (_base, fg) => [Math.min(0.96, fg[0] + 0.08), fg[1] * 0.6, fg[2]],
		// A percentage used: green when little is used, through yellow, to red.
		heat: (_base, used) => [0.78, 0.14, 145 - 1.2 * Math.max(0, Math.min(100, used))],
		assistant: () => ({
			fg: r,
			cursor: r,
			cursorIdle: [0.6, r[1] * 0.25, r[2]],
			bold: [0.93, r[1] * 0.7, r[2]],
			code: [0.88, r[1] * 0.6, r[2]],
			linkFg: [0.9, r[1], r[2]],
			linkBg: [cardL + 0.08, r[1] * 0.35, r[2]],
		}),
		user: () => card(p.user),
		message: () => card(p.message),
		fork: () => card(p.write),
		info: () => notice([0.74, r[1] * 0.35, r[2]], r[1] * 0.15),
		// Errors: a more vivid red than the shared one, so they stand out.
		error: () => notice([0.71, 0.22, p.error ?? 29], p.vividness * 0.45),
		warning: () => notice(colors.yellow, p.vividness * 0.3),
		tab: (base) => ({ ...base(), activeFg: text(p.read), jobsFg: text(p.write) }),
		help: (base) => ({ ...base(), update: r }),
		popup: (base) => ({ ...base(), dangerFg: r }),
		popupMatch: () => ({ fg: colors.yellow }),
		halHome: () => ({ fg: r }),
		// Project colors: eight hues 45° apart, one of them the reply's;
		// more chroma would darken blue below readable.
		project: () =>
			Object.fromEntries(
				[...Array(8)].map((_, i) => [`p${i}`, [0.78, Math.min(0.22, p.vividness * 1.3), r[2] + (i - 3) * 45]]),
			),
		projectTint: () =>
			Object.fromEntries(Object.entries(colors.project()).map(([k, c]) => [`${k}Bg`, tint([0, p.vividness, c![2]])])),
		page: (base) => ({
			...base(),
			canvas: [p.background[0] - 0.02, p.background[1], p.background[2]],
			match: colors.yellow,
		}),
		toolRead: () => card(p.read),
		toolBash: () => card(p.write),
	}
	// Tint every built-in gray; the theme's own colors (its background)
	// stay as given.
	const neutral = p.neutral
	if (neutral) {
		const tinted = (s: Style): Style =>
			Object.fromEntries(
				Object.entries(s).map(([k, c]) => [k, Array.isArray(c) && c[1] < 0.005 ? [c[0], neutral, p.background[2]] : c]),
			)
		for (const [key, value] of Object.entries(colors)) {
			if (typeof value !== 'function' || (DERIVED as readonly string[]).includes(key)) continue
			const own = (look as any)[key]
			;(look as any)[key] = (base: () => Style) => (own ? own(() => tinted(base())) : tinted(base()))
		}
	}
	return look
}
export function themePlugin(look: Look) {
	return (plugin: Plugin) => {
		for (const [key, value] of Object.entries(look)) {
			if (typeof value === 'function') plugin.around(colors, key as never, value as never)
			else plugin.set(colors, key as never, value as never)
		}
		render.request('theme applied')
		return () => render.request('theme removed')
	}
}
