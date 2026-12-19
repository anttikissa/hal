// Hal's own colors: amber replies, cyan input and tinted tool cards on
// brown-black (task d3). Every other color derives from these values
// (src/client/theme-palette.ts). Copy this file to themes/<name>.ts,
// change them, then /theme <name>. Colors are OKLCH [lightness, chroma,
// hue]; a bare number is a hue.
import { palette, themePlugin } from '../src/client/theme-palette.ts'

export const look = palette({
	background: [0.15, 0.015, 85],
	vividness: 0.17,
	reply: 75,
	user: 215,
	read: 155,
	write: 320,
	message: 350,
})

// A theme is a plugin (tasks d3, 4c1): /theme selects it in plugins/theme.ts.
export default themePlugin(look)
