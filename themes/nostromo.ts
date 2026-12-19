// Alien (1979): amber text, green phosphor for you, brown-black screen.
import { palette, themePlugin } from '../src/client/theme-palette.ts'

export const look = palette({
	background: [0.15, 0.015, 85],
	vividness: 0.17,
	reply: 75,
	user: [0.87, 0.2, 145],
	read: [0.89, 0.17, 120],
	write: 40,
	message: [0.85, 0.14, 170],
	neutral: 0.04,
})

export default themePlugin(look)
