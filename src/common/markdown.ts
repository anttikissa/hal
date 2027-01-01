// Markdown in model text (task fn): one parser for both clients, so the
// terminal and the web never disagree. It returns blocks of styled runs,
// never HTML; renderers draw runs as SGR or as elements.
//
// `streaming`: the text may still grow. Then the parser is kind to
// prefixes, so a streaming block never shrinks: a trailing line that
// could start a table or heading, or that ends in a marker whose
// meaning the next character decides, is held back, and a construct
// still open at the end is taken as open (its marker hidden, its style
// running to the end). Done text shows an unclosed marker as written.

export interface Run {
	text: string
	bold?: boolean
	italic?: boolean
	code?: boolean
	// A meter: █ blocks, at most one lower block, then ░ for the empty track.
	meter?: boolean
	href?: string
}
export type Style = Omit<Run, 'text'>
export type Line = { type: 'line'; kind: 'p' | 'h' | 'li' | 'quote'; marker: string; runs: Run[] }
// A code block keeps its fence lines as written; `close` is missing
// while the fence is still open.
export type Code = { type: 'code'; lang: string; open: string; lines: string[]; close?: string }
// Rows of cells of runs; the first row is the header.
export type Table = { type: 'table'; rows: Run[][][] }
export type Block = Line | Code | Table

const ENTITIES: Record<string, string> = { nbsp: '\u00a0', amp: '&', lt: '<', gt: '>', quot: '"' }
const WORD = /[\p{L}\p{N}]/u
const SEPARATOR = /^\s*\|?(\s*:?-+:?\s*\|)+\s*(:?-+:?\s*)?$/

// A block id, <session>/<block> (old: <session>#<block>) or a bare session id (tasks d92, b4b, 2kh).
const ID = /^(?:(\d+-[a-z]{3})(?:[/#]([umartsq]\d+(?:\.\d+)?))?|#?([umartsq]\d+(?:\.\d+)?))(?![\w#])/
const ID_ALL = new RegExp(`${ID.source}$`)
const URL_HEAD = /^https?:\/\/[^\s<>"'`\\“”‘’]+/
const URL_IN = /https?:\/\/[^\s<>"'`\\“”‘’]+/g

function trimUrl(url: string, until = ''): string {
	if (until && url.includes(until)) url = url.slice(0, url.indexOf(until))
	while (url) {
		let last = url.at(-1)!
		if (/[.,;:!?]/.test(last)) url = url.slice(0, -1)
		else if (last === ')' && url.split('(').length < url.split(')').length) url = url.slice(0, -1)
		else if (last === ']' && url.split('[').length < url.split(']').length) url = url.slice(0, -1)
		else if (last === '}' && url.split('{').length < url.split('}').length) url = url.slice(0, -1)
		else break
	}
	return /^https?:\/\/./.test(url) ? url : ''
}

// Splits plain text into literal strings and http(s) URL parts.
function urlParts(text: string): (string | { href: string; text: string })[] {
	if (!text.includes('http://') && !text.includes('https://')) return text ? [text] : []
	let out: (string | { href: string; text: string })[] = [],
		from = 0
	for (let m of text.matchAll(URL_IN)) {
		if (WORD.test(text[m.index - 1] ?? '')) continue
		let href = trimUrl(m[0])
		if (!href) continue
		if (m.index > from) out.push(text.slice(from, m.index))
		out.push({ href, text: href })
		from = m.index + href.length
	}
	if (from < text.length) out.push(text.slice(from))
	return out
}

function same(a: Style, b: Style): boolean {
	return a.bold === b.bold && a.italic === b.italic && a.code === b.code && a.meter === b.meter && a.href === b.href
}

// The closer `until` at s[i]. A * that starts *** closes the italic
// inside ***bold italic***; _ never closes inside a word.
function closes(s: string, i: number, until: string): boolean {
	if (!s.startsWith(until, i) || (until !== ']' && /\s/.test(s[i - 1] ?? ' '))) return false
	if (until === '*') return s[i + 1] !== '*' || s[i + 2] === '*'
	if (until === '_') return !WORD.test(s[i + 1] ?? '')
	return true
}

// Emphasis opens after the start, a space or punctuation, before a non-space.
function opener(s: string, i: number): string | undefined {
	if (WORD.test(s[i - 1] ?? '')) return undefined
	let m = s.startsWith('**', i) ? '**' : s[i] === '*' || s[i] === '_' ? s[i]! : undefined
	if ((m === '*' || m === '_') && /^\.[\p{L}\p{N}]/u.test(s.slice(i + 1))) return undefined
	return m && /\S/.test(s[i + m.length] ?? ' ') ? m : undefined
}

type Scan = { runs: Run[]; end: number; closed: boolean }

// Runs from s[i] in style `st` until the closer `until`. Without a
// closer the scan fails, unless `open` (the text may still grow): then
// the style runs to the end.
function scan(s: string, i: number, st: Style, until: string, open: boolean): Scan | undefined {
	let runs: Run[] = []
	let add = (text: string, style: Style) => {
		let last = runs.at(-1)
		if (last && same(last, style)) last.text += text
		else if (text) runs.push({ ...style, text })
	}
	let join = (inner: Run[]) => inner.forEach((r) => add(r.text, r))
	while (i < s.length) {
		let c = s[i]!
		if (until && markdown.closes(s, i, until)) return { runs, end: i + until.length, closed: true }
		if (c === '\\' && /[\\`*_[\]()#|>&!/-]/.test(s[i + 1] ?? '')) {
			add(s[i + 1]!, st)
			i += 2
			continue
		}
		if (c === '`') {
			let n = /^`+/.exec(s.slice(i))![0].length
			let j = s.indexOf('`'.repeat(n), i + n)
			if (j < 0 && !open) add(s.slice(i, i + n), st)
			else {
				// A code span holding just an id links like bare text (task b4b);
				// http(s) URLs inside code spans link too.
				let text = s.slice(i + n, j < 0 ? undefined : j)
				let id = j >= 0 && markdown.state.links ? ID_ALL.exec(text) : null
				let href = id ? markdown.state.links!(id[1], id[2] ?? id[3]) : undefined
				if (href) add(text, { ...st, code: true, href })
				else
					for (let part of markdown.urlParts(text))
						add(typeof part === 'string' ? part : part.text, {
							...st,
							code: true,
							...(typeof part !== 'string' && { href: part.href }),
						})
			}
			i = j < 0 ? (open ? s.length : i + n) : j + n
			continue
		}
		let glob = s[i - 1] === '/' && /^[*_]+/.exec(s.slice(i))?.[0]
		if (glob && /^[\s\p{P}\p{S}]|^$/u.test(s.slice(i + glob.length))) {
			add(glob, st)
			i += glob.length
			continue
		}
		let m = markdown.opener(s, i)
		let inner = m && scan(s, i + m.length, { ...st, [m === '**' ? 'bold' : 'italic']: true }, m, open)
		if (inner) {
			join(inner.runs)
			i = inner.end
			continue
		}
		if (c === '[' && s[i - 1] !== '!' && /\S/.test(s[i + 1] ?? ' ')) {
			let label = scan(s, i + 1, { ...st, bold: true }, ']', open)
			let rest = label ? s.slice(label.end) : ''
			let url = /^\((https?:\/\/[^\s)]+|\/[\w-]+(?:\/[\w.-]+)*(?:#[a-z]?\d+(?:\.\d+)?)?)\)/.exec(rest)
			// Models using IDE prompts often write [file](file:///...); drop
			// the unusable file:// target and show only the readable label.
			let file = !url && /^\(file:\/\/[^\s)]+\)/.exec(rest)
			// While the text may grow, "](" and a partial http(s) or file://
			// address may still come.
			let maybe =
				open &&
				(!label?.closed ||
					rest === '' ||
					/^\((h(t(t(p(s?(:(\/(\/[^\s)]*)?)?)?)?)?)?)?|f(i(l(e(:(\/(\/[^\s)]*)?)?)?)?)?)?)?$/.test(rest))
			if (label && (url || file || maybe)) {
				if (file) {
					let plain = scan(s, i + 1, st, ']', open)!
					let isPath = !plain.runs.some((r) => /\s/.test(r.text))
					join(isPath ? plain.runs.map((r) => ({ ...r, code: true })) : plain.runs)
					i = label.end + file[0].length
					continue
				}
				let href = url?.[1]
				join(label.runs.map((r) => ({ ...r, href })))
				i = url ? label.end + url[0].length : s.length
				continue
			}
		}
		// A bare URL ends at whitespace, quotes/brackets, the enclosing closer,
		// or before sentence punctuation and unmatched closing brackets.
		let raw = c === 'h' && !WORD.test(s[i - 1] ?? '') ? URL_HEAD.exec(s.slice(i))?.[0] : undefined
		let bare = raw ? trimUrl(raw, until) : ''
		if (bare) {
			add(bare, { ...st, href: bare })
			i += bare.length
			continue
		}
		// A block id (task d92), t5 or <session>/t5, or a bare session id
		// (task b4b), where the resolver knows it: a link. Else text.
		let id =
			markdown.state.links &&
			(c === '#' || /[\dumartsq]/.test(c)) &&
			!WORD.test(s[i - 1] ?? '') &&
			!/[#/]/.test(s[i - 1] ?? '')
				? ID.exec(s.slice(i))
				: null
		let to = id ? markdown.state.links!(id[1], id[2] ?? id[3]) : undefined
		if (id && to) {
			add(id[0], { ...st, href: to })
			i += id[0].length
			continue
		}
		let meter = /[█▁-▇░]/.test(c) ? /^█*[▁-▇]?░*/.exec(s.slice(i))![0] : ''
		if (meter.length > 1) {
			add(meter, { ...st, meter: true })
			i += meter.length
			continue
		}
		let entity = c === '&' ? /^&(nbsp|amp|lt|gt|quot);/.exec(s.slice(i)) : null
		add(entity ? ENTITIES[entity[1]!]! : c, st)
		i += entity ? entity[0].length : 1
	}
	return until && !open ? undefined : { runs, end: i, closed: !until }
}

function inline(s: string, open = false): Run[] {
	return scan(s, 0, {}, '', open)!.runs
}

function line(s: string, open: boolean): Line {
	if (/^\s*&nbsp;\s*$/.test(s)) return { type: 'line', kind: 'p', marker: '', runs: [] }
	let h = /^#{1,6}(?:\s+|$)(.*)$/.exec(s)
	if (h) return { type: 'line', kind: 'h', marker: '', runs: inline(h[1]!, open).map((r) => ({ ...r, bold: true })) }
	let q = /^>\s?(.*)$/.exec(s)
	if (q) return { type: 'line', kind: 'quote', marker: '> ', runs: inline(q[1]!, open) }
	let li = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+)(.*)$/.exec(s)
	if (li) return { type: 'line', kind: 'li', marker: li[1]!, runs: inline(li[2]!, open) }
	return { type: 'line', kind: 'p', marker: '', runs: inline(s, open) }
}

function cells(row: string, open: boolean): Run[][] {
	return row
		.trim()
		.replace(/^\||\|$/g, '')
		.split('|')
		.map((c) =>
			c
				.trim()
				.split(/<br\s*\/?>/i)
				.flatMap((line, i) => [...(i ? [{ text: '\n' }] : []), ...inline(line, open)]),
		)
}

// `links`: where a block id in the text links (task d92), given the
// session it names (undefined: this one) and the id; undefined: text.
function parse(text: string, streaming = false, links?: Links): Block[] {
	markdown.state.links = links
	try {
		return blocks(text, streaming)
	} finally {
		markdown.state.links = undefined
	}
}

function blocks(text: string, streaming: boolean): Block[] {
	let lines = text.split('\n')
	let out: Block[] = []
	for (let i = 0; i < lines.length; i++) {
		let s = lines[i]!
		let tail = streaming && i === lines.length - 1
		let fence = /^\s*(`{3,})(.*)$/.exec(s)
		if (fence) {
			let end = new RegExp(`^\\s*${fence[1]}\`*\\s*$`)
			let j = i + 1
			while (j < lines.length && !end.test(lines[j]!)) j++
			out.push({ type: 'code', lang: fence[2]!.trim(), open: s, lines: lines.slice(i + 1, j), close: lines[j] })
			i = j
			continue
		}
		if (s.trimStart().startsWith('|')) {
			let j = i
			while (j < lines.length && lines[j]!.trimStart().startsWith('|')) j++
			// The last line may be half a row, and a lone first row may
			// yet get its separator: until the next line tells, they are
			// blank rows.
			let rows = lines.slice(i, streaming && j === lines.length ? j - 1 : j)
			let undecided =
				streaming && rows.length < 2 && (j === lines.length || (j === lines.length - 1 && lines[j] === ''))
			if (undecided) rows = []
			if (rows.length > 1 && SEPARATOR.test(rows[1]!))
				out.push({ type: 'table', rows: [rows[0]!, ...rows.slice(2)].map((r) => cells(r, false)) })
			else rows.forEach((r) => out.push(markdown.line(r, false)))
			for (let k = i + rows.length; k < j; k++) out.push(markdown.line('', false))
			i = j - 1
			continue
		}
		if (tail) {
			// Whether # heads a line, or what a trailing marker means,
			// is known only from the next character.
			if (/^#{1,6}$/.test(s)) s = ''
			s = s.replace(/(&[a-z]{0,5}|[*_[\\]+)$/, '')
		}
		out.push(markdown.line(s, tail))
	}
	return out
}

// Block-id links in the text of item `key` of `session` (task d92): an
// id of this session links when it is older than the item, the only
// blocks its writer could have seen; another session's when `known`,
// by default when it exists (state.sessions, task b4b). A bare session
// id links to the session.
function blockLinks(
	session: string,
	key: string,
	known: (session: string) => boolean = (s) => markdown.state.sessions.has(s),
) {
	let before = parseInt(key, 10)
	return (other: string | undefined, block?: string): string | undefined => {
		if (block === undefined) return other === session || known(other!) ? `/${other}` : undefined
		if (other !== undefined && other !== session) return known(other) ? `/${other}#${block}` : undefined
		return parseInt(block.slice(1), 10) < before ? `/${session}#${block}` : undefined
	}
}

export type Links = (session: string | undefined, block?: string) => string | undefined

export const markdown = {
	state: { links: undefined as Links | undefined, sessions: new Set<string>() },
	parse,
	blockLinks,
	line,
	inline,
	urlParts,
	closes,
	opener,
}
