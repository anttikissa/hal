// The help row tells the user which keys work now. It is the chrome's
// last row (task p0) and always exactly one row, so the prompt never
// jumps when its text changes. In priority order it shows: the keys of
// an open question, the hint while editing the last prompt, tab
// completion's choices, else the key hints for the session's state
// (sendKeys.hints, shared with the web; then 'ctrl-r: reload' when a new
// commit is checked out) with '/keys: shortcuts' at the right. Keys are
// in the help key color, descriptions in its description color, as in
// the old Hal. Pure.

import { colors } from '../common/colors.ts'
import { forms, type FormState } from '../common/forms.ts'
import { sendKeys } from '../common/send-keys.ts'
import type { SessionState } from '../common/states.ts'
import { strings } from '../common/strings.ts'
import { ansi } from './ansi.ts'

export type Hint = [key: string, description: string]

// What the help row needs to know; the frame's View fits.
export type HelpInput = {
	prompt: { text: string }
	form?: FormState
	/** The hint while the last prompt is being edited. */
	editing?: string
	choices?: string[]
	transcript?: { state: SessionState; items?: readonly { type: string }[] }
	/** A new commit is checked out (task n1). */
	newCode?: boolean
	/** The host runs with --no-user. */
	noUser?: boolean
}

// The keys of an open question. Choices move with left and right and
// pick by an option's first letter (common/forms.ts step).
function question(st: FormState): Hint[] {
	let field = st.form.fields[st.focus]
	let out: Hint[] = []
	if (field?.type === 'choice' && field.options.length > 1) {
		out.push(['←/→', 'choose'])
		let initials = new Set(field.options.map((o) => o.toLowerCase()[0]))
		if (initials.size === field.options.length) out.push(['first letter', 'answer'])
	}
	if (st.form.fields.length > 1) out.push([field?.type === 'choice' && field.inline ? '↑/↓' : 'tab', 'next field'])
	return [
		...out,
		['enter', forms.enterAction(st)],
		st.form.noEscape ? ['ctrl-c', "sorry, I'll pass"] : ['esc', st.form.skip ? 'skip question' : 'pause'],
	]
}

// Hints painted: each key in the key color, its description dimmer.
function paint(hints: Hint[]): string {
	let h = colors.help()
	let key = ansi.sgr({ fg: h.key! })
	let desc = ansi.sgr({ fg: h.description! })
	return hints.map(([k, d]) => `${key}${k}${desc}: ${d}`).join(`${desc}, `)
}

// The painted row for a terminal `cols` wide; `resize` puts the prompt
// resize keys first among the state's hints (task 0nj).
function row(v: HelpInput, cols: number, resize = false): string {
	let width = ansi.inner(cols)
	let h = colors.help()
	let line = (text: string, fg = h.description!) =>
		ansi.PAD + ansi.sgr({ fg }) + strings.clipVisual(text, width) + ansi.UNCOLOR
	if (v.form)
		return line(forms.settleIn(v.form) ? 'Waiting for typing to stop' : helpRow.paint(helpRow.question(v.form)))
	if (v.editing) {
		let parts = /^(\[[^\]]+\]) (.*)$/.exec(v.editing)
		return parts
			? line(
					`${ansi.sgr({ fg: colors.warning().fg! })}${parts[1]} ${helpRow.paint(parts[2]!.split(', ').map((s) => s.split(': ') as Hint))}`,
				)
			: line(v.editing, colors.warning().fg!)
	}
	if (v.choices?.length) return line(ansi.clean(v.choices.join('  ')))
	let hints = sendKeys.hints(v.transcript?.state, v.prompt.text, v.transcript?.items)
	if (resize) hints = [['ctrl-=/-', 'resize prompt'], ...hints]
	let left = helpRow.paint(v.newCode ? [...hints, ['ctrl-r', 'reload']] : hints)
	if (v.noUser)
		left = `${ansi.sgr({ fg: colors.warning().fg! })}USER.md disabled${ansi.sgr({ fg: h.description! })}${left ? `; ${left}` : ''}`
	let right = helpRow.paint([['/keys', 'shortcuts']])
	let rw = strings.visLen(right)
	if (rw + 1 > width) return line(left)
	left = strings.clipVisual(left, width - rw - 1)
	return ansi.PAD + left + ' '.repeat(width - strings.visLen(left) - rw) + right + ansi.UNCOLOR
}

export const helpRow = { question, paint, row }
