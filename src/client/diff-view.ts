// Draws the shared semantic diff tones (common/diff.ts) in the terminal
// (task k8y).
import { colors, type Style } from '../common/colors.ts'
import { diff, type DiffStats, type DiffTone } from '../common/diff.ts'
import { ansi } from './ansi.ts'

function paint(text: string, tone: DiffTone | 'head', style?: Style, strike = false): string {
	if (tone === 'head' || ansi.mono()) return text
	let d = colors.diff()
	let fg = { add: d.addFg, del: d.removeFg, add2: d.add2Fg, del2: d.remove2Fg, dim: d.contextFg }[tone]!
	return (
		ansi.sgr({ fg }) +
		(strike && tone === 'del' ? `\x1b[9m${text}\x1b[29m` : text) +
		(style?.fg ? ansi.sgr({ fg: style.fg }) : '\x1b[39m')
	)
}

// An EDIT card's status after its title: "(+3 −2, lines 25–27, 1.2s)",
// or "(+3 −2, 1.2s)" when `lines` is false or empty.
function status(source: string | DiffStats, style?: Style, time?: string, lines = true): string {
	let s = typeof source === 'string' ? diff.stats(source) : source
	let counts = [
		s.added ? diffView.paint(`+${s.added}`, 'add', style) : '',
		s.removed ? diffView.paint(`−${s.removed}`, 'del', style) : '',
	]
		.filter(Boolean)
		.join(' ')
	if (!counts) return ''
	let tail = [lines ? s.lines : '', time].filter(Boolean).join(', ')
	return ansi.quiet('(', style) + counts + ansi.quiet(tail ? `, ${tail})` : ')', style)
}
export const diffView = { paint, status }
