// The intro shows the same card colors that each shipped theme uses.
import type { Look } from './colors.ts'
import type { Oklch } from './oklch.ts'

const samples = {
	user: 'You: Why did the clock jump ahead an hour?',
	thinking: 'Thinking: Let me check the date and time zone.',
	toolRead: 'read: This tool reads or analyzes information without changing anything.',
	calendar: 'calendar: March 29, 2026 in Helsinki.',
	toolBash: 'bash: This tool can change files or have other side effects.',
	message: 'From Calendar: The clocks go forward on the last Sunday in March.',
	assistant: 'Hal: Daylight saving time began at 03:00.',
}
type Cards = Record<keyof typeof samples, { fg: Oklch; bg: Oklch }>
const palettes: Record<string, Cards> = {
	deckard: {
		user: { fg: [0.876, 0.065, 198], bg: [0.296, 0.043, 228] },
		thinking: { fg: [0.825, 0.107, 303], bg: [0.247, 0.081, 303] },
		assistant: { fg: [0.809, 0.145, 66], bg: [0.265, 0.07, 43] },
		toolRead: { fg: [0.785, 0.082, 155], bg: [0.245, 0.03, 173] },
		toolBash: { fg: [0.749, 0.137, 291], bg: [0.241, 0.078, 286] },
		message: { fg: [0.766, 0.176, 345], bg: [0.258, 0.086, 338] },
		calendar: { fg: [0.802, 0.083, 233], bg: [0.251, 0.046, 251] },
	},
	hal: {
		user: { fg: [0.859, 0.123, 212], bg: [0.286, 0.052, 220] },
		thinking: { fg: [0.832, 0.084, 258], bg: [0.236, 0.05, 261] },
		assistant: { fg: [0.869, 0.134, 82], bg: [0.248, 0.044, 76] },
		toolRead: { fg: [0.772, 0.132, 158], bg: [0.227, 0.042, 156] },
		toolBash: { fg: [0.77, 0.146, 317], bg: [0.232, 0.062, 315] },
		message: { fg: [0.765, 0.162, 353], bg: [0.234, 0.071, 351] },
		calendar: { fg: [0.773, 0.118, 253], bg: [0.242, 0.053, 255] },
	},
	nostromo: {
		user: { fg: [0.888, 0.166, 138], bg: [0.281, 0.057, 141] },
		thinking: { fg: [0.848, 0.078, 89], bg: [0.258, 0.03, 91] },
		assistant: { fg: [0.845, 0.152, 80], bg: [0.269, 0.05, 68] },
		toolRead: { fg: [0.784, 0.115, 126], bg: [0.235, 0.041, 132] },
		toolBash: { fg: [0.734, 0.119, 51], bg: [0.237, 0.047, 50] },
		message: { fg: [0.781, 0.13, 35], bg: [0.239, 0.052, 27] },
		calendar: { fg: [0.777, 0.069, 209], bg: [0.242, 0.032, 206] },
	},
	'solarized-night': {
		user: { fg: [0.838, 0.107, 194], bg: [0.326, 0.056, 209] },
		thinking: { fg: [0.814, 0.096, 282], bg: [0.278, 0.048, 263] },
		assistant: { fg: [0.929, 0.084, 88], bg: [0.307, 0.03, 100] },
		toolRead: { fg: [0.79, 0.125, 123], bg: [0.271, 0.034, 163] },
		toolBash: { fg: [0.766, 0.094, 326], bg: [0.267, 0.034, 311] },
		message: { fg: [0.778, 0.134, 10], bg: [0.268, 0.05, 351] },
		calendar: { fg: [0.771, 0.109, 242], bg: [0.287, 0.06, 240] },
	},
	wopr: {
		user: { fg: [0.941, 0.116, 140], bg: [0.313, 0.077, 147] },
		thinking: { fg: [0.818, 0.133, 151], bg: [0.244, 0.051, 153] },
		assistant: { fg: [0.896, 0.216, 142], bg: [0.281, 0.075, 144] },
		toolRead: { fg: [0.738, 0.127, 144], bg: [0.208, 0.043, 148] },
		toolBash: { fg: [0.771, 0.113, 129], bg: [0.228, 0.039, 128] },
		message: { fg: [0.906, 0.152, 119], bg: [0.262, 0.049, 121] },
		calendar: { fg: [0.778, 0.111, 161], bg: [0.235, 0.04, 170] },
	},
	'fury-road': {
		user: { fg: [0.813, 0.122, 55], bg: [0.273, 0.046, 49] },
		thinking: { fg: [0.824, 0.088, 257], bg: [0.27, 0.053, 256] },
		assistant: { fg: [0.931, 0.064, 208], bg: [0.29, 0.051, 228] },
		toolRead: { fg: [0.787, 0.091, 171], bg: [0.252, 0.034, 198] },
		toolBash: { fg: [0.753, 0.096, 349], bg: [0.26, 0.045, 339] },
		message: { fg: [0.883, 0.116, 82], bg: [0.281, 0.052, 75] },
		calendar: { fg: [0.764, 0.108, 259], bg: [0.257, 0.06, 259] },
	},
}

function preview(name: string) {
	let cards = palettes[name]
	return cards && Object.hasOwn(palettes, name)
		? (Object.keys(samples) as (keyof Cards)[]).map((key) => ({
				text: samples[key],
				italic: key === 'thinking',
				...cards[key],
			}))
		: []
}
function apply(name: string, look: Look): Look {
	let p = palettes[name]!
	return {
		...look,
		user: () => p.user,
		thinking: (base) => ({ ...look.thinking?.(base), ...p.thinking }),
		assistant: (base) => ({ ...look.assistant?.(base), ...p.assistant }),
		toolRead: () => p.toolRead,
		toolBash: () => p.toolBash,
		message: () => p.message,
		cardHue: (base, hue) => (hue === 250 ? p.calendar : (look.cardHue?.(base, hue) ?? base(hue))),
	}
}
export const themeCards = { preview, apply }
