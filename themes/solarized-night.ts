// Solarized Night: blue-black ink, muted cyan and warm paper light.
import { palette, themePlugin } from '../src/client/theme-palette.ts'

export const look = palette({
	background: [0.16, 0.025, 220],
	vividness: 0.075,
	reply: [0.82, 0.035, 90],
	user: [0.76, 0.07, 225],
	read: [0.78, 0.075, 145],
	write: [0.77, 0.08, 330],
	message: [0.8, 0.085, 85],
	neutral: 0.01,
})

export default themePlugin(look)
