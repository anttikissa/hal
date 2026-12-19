// WarGames (1983): one green phosphor in several brightnesses on
// black, like a VT100. Only errors get another color.
import { palette, themePlugin } from '../src/client/theme-palette.ts'
import type { Look } from '../src/common/colors.ts'

export const look: Look = {
	...palette({
		background: [0.1, 0.01, 145],
		vividness: 0.18,
		reply: [0.86, 0.18, 145],
		user: [0.95, 0.12, 145],
		read: 145,
		write: 145,
		message: [0.8, 0.15, 145],
		neutral: 0.08,
	}),
	// Warnings and matches: bright green instead of yellow.
	yellow: [0.95, 0.1, 145],
	project: (base) => base(),
}

export default themePlugin(look)
