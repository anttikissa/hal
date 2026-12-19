// Fury Road: copper dust against the blue of a desert night.
import { palette, themePlugin } from '../src/client/theme-palette.ts'

export const look = palette({
	background: [0.13, 0.018, 245],
	vividness: 0.09,
	reply: [0.82, 0.045, 235],
	user: [0.8, 0.095, 50],
	read: [0.79, 0.08, 170],
	write: [0.78, 0.09, 325],
	message: [0.84, 0.11, 75],
	neutral: 0.01,
})

export default themePlugin(look)
