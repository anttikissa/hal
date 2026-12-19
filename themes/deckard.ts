// Blade Runner (1982): blue-black night, hot pink neon for Hal, neon
// cyan for you, amber warnings.
import { palette, themePlugin } from '../src/client/theme-palette.ts'

export const look = palette({
	background: [0.15, 0.035, 275],
	vividness: 0.2,
	reply: [0.74, 0.22, 350],
	user: [0.87, 0.15, 200],
	read: 245,
	write: 15,
	message: 60,
	neutral: 0.05,
})

export default themePlugin(look)
