// SYNC lets a /sync review tab's model compare the files that differ
// between the user's computer and the host, propose a merged file, apply
// it after the user agrees and stop or resume syncing a file (task 79m).
// Requests go to the remote terminal through plugin-sync-session.ts; the
// review page under paths.fileDir() shows the diffs and both copies.
// `begin` gives /sync its plain list before the model starts.
import { mkdirSync, writeFileSync } from 'fs'
import { colors } from '../../common/colors.ts'
import { oklch } from '../../common/oklch.ts'
import type { SyncFile, SyncRequest } from '../../common/plugin-sync.ts'
import { settings } from '../../common/settings.ts'
import { configSync } from '../config-sync.ts'
import { paths } from '../paths.ts'
import { pluginSyncSession, type Step } from '../plugin-sync-session.ts'
import { textDiff } from '../text-diff.ts'
import type { Tool, ToolContext } from '../tools.ts'

type Entry = SyncFile & { proposal?: { text?: string }; synced?: true }
// `fresh`: compared by /sync and not yet given to the model.
type Review = { me: string; host: string; say: string; files: Map<string, Entry>; fresh?: true }
type Pick = 'local' | 'server' | 'both'

const inPrompt = true
const enableIf = '$sync_review'
const summary = 'compare, propose and apply synced files'
const help = `## SYNC

SYNC compare                     // each differing file: both computers' changes and the merge's conflicts
SYNC propose '<file>' { use: 'merge' }                        // the clean merge
SYNC propose '<file>' { use: 'merge', pick: ['local', 'server', 'both'] }   // the merge, each conflict resolved in order
SYNC propose '<file>' { use: 'local' }                        // the user's copy (server: the host's copy)
SYNC propose '<file>'            // any other text: the whole file
!!!START
<text>
!!END
SYNC propose '<file>' { absent: true }   // delete the file on both
SYNC apply '<file>'              // write the last proposal on both; only after the user says yes
SYNC ignore '<file>'             // stop syncing it on the user's computer
SYNC unignore '<file>'           // sync it again`

const parameters = {
	type: 'object',
	properties: {
		op: { type: 'string', enum: ['compare', 'propose', 'apply', 'ignore', 'unignore'] },
		file: { type: 'string' },
		text: { type: 'string' },
		absent: { type: 'boolean' },
		use: { type: 'string', enum: ['merge', 'local', 'server'] },
		pick: { type: 'array', items: { type: 'string', enum: ['local', 'server', 'both'] } },
	},
	required: ['op'],
	additionalProperties: false,
}

const syntax = {
	positional: ['op', 'file'],
	block: 'text',
	usage: ['SYNC compare', "SYNC propose '<file>' { use: 'merge' }", "SYNC apply '<file>'"],
}

// Per review session: the last comparison and its proposals.
const reviews = new Map<string, Review>()

function pageUrl(session: string): string {
	return `${settings.webUrl()}/file/sync-${session}/`
}

// `after` as a numbered diff from `before`, or `none` when equal.
function change(before: string | undefined, after: string | undefined, none: string): string {
	if (before === after) return none
	if (after === undefined) return 'Deleted the file.'
	return textDiff.text(before ?? '', after, Infinity, true)
}

// "+3 -1": the lines a diff adds and removes.
function counts(before: string | undefined, after: string | undefined): string {
	if (before === after) return 'no changes'
	if (after === undefined) return 'deleted'
	let rows = textDiff.text(before ?? '', after).split('\n')
	return `+${rows.filter((l) => l.startsWith('+')).length} -${rows.filter((l) => l.startsWith('-')).length}`
}

// Both changes merged from the shared version; undefined when a side has no file.
function merge(f: SyncFile): { text: string; conflicts: number } | undefined {
	if (f.client === undefined || f.server === undefined) return
	return f.file === 'config.ason'
		? configSync.combine(f.base, f.client, f.server)
		: textDiff.merge(f.base ?? '', f.client, f.server, f.file === 'USER.md' && f.base !== undefined)
}

// The merge's conflict blocks, numbered, with their line numbers.
function conflicts(text: string): string {
	let out: string[] = [],
		n = 0
	text.split('\n').forEach((line, i) => {
		if (line.startsWith('<<<<<<< ')) out.push(`Conflict ${++n} (line ${i + 1}):`)
		if (n && out.length && !out.at(-1)!.startsWith('>>>>>>> ')) out.push(line)
	})
	return out.join('\n')
}

// `text` (a merge with markers) with conflict i resolved as `pick[i]`.
function resolve(text: string, pick: Pick[]): string {
	let out: string[] = [],
		local: string[] = [],
		server: string[] = [],
		at: 'local' | 'server' | undefined,
		n = 0
	let lines = text.split('\n')
	let total = lines.filter((l) => l.startsWith('<<<<<<< ')).length
	if (total !== pick.length) throw new Error(`pick has ${pick.length} choices; the merge has ${total} conflicts.`)
	for (let line of lines) {
		if (line.startsWith('<<<<<<< ')) at = 'local'
		else if (at === 'local' && line === '=======') at = 'server'
		else if (at === 'server' && line.startsWith('>>>>>>> ')) {
			let p = pick[n++]
			out.push(...(p === 'local' ? local : p === 'server' ? server : [...local, ...server]))
			local = []
			server = []
			at = undefined
		} else if (at) (at === 'local' ? local : server).push(line)
		else out.push(line)
	}
	return out.join('\n')
}

function describe(r: Review, f: SyncFile): string {
	let m = merge(f)
	let shared =
		f.base === undefined
			? [`No shared version. ${r.host}'s copy to ${r.me}'s:`, change(f.server, f.client, 'Same.')]
			: [
					`${r.me} (the user's computer, local) changed since the shared version:`,
					change(f.base, f.client, 'Nothing.'),
					`${r.host} (the host, server) changed since the shared version:`,
					change(f.base, f.server, 'Nothing.'),
				]
	let status = !m
		? ''
		: !m.conflicts
			? `Merges cleanly: { use: 'merge' }.`
			: f.file === 'config.ason'
				? `Merges; on ${m.conflicts} setting(s) changed on both, ${r.me}'s value stays: { use: 'merge' }.`
				: `Merge has ${m.conflicts} conflict(s); resolve with { use: 'merge', pick: [...] }:\n${conflicts(m.text)}`
	return [`## ${f.file}`, ...shared, status].filter(Boolean).join('\n')
}

// The review page: the data as JSON and the script that renders it.
function writePage(session: string, r: Review): void {
	let d = colors.diff()
	let vars = [
		['add', d.addFg!],
		['del', d.removeFg!],
		['add2', d.add2Fg!],
		['del2', d.remove2Fg!],
		['context', d.contextFg!],
		['warn', colors.yellow],
	]
		.map(([name, c]) => `--${name}: ${oklch.toCss(c as typeof colors.yellow)};`)
		.join(' ')
	let data = JSON.stringify({ me: r.me, host: r.host, files: [...r.files.values()] }).replace(/</g, '\\u003c')
	let dir = `${paths.fileDir()}/sync-${session}`
	mkdirSync(dir, { recursive: true })
	writeFileSync(`${dir}/index.html`, PAGE.replace('/*VARS*/', vars).replace('/*DATA*/', data), { mode: 0o600 })
}

async function ask(session: string, a: SyncRequest, signal?: AbortSignal): Promise<Step> {
	let step = await pluginSyncSession.request(session, a, signal)
	if (step.failed) throw new Error(step.say)
	return step
}

// Compares through the terminal and writes the page.
async function compare(session: string, signal?: AbortSignal): Promise<Review> {
	let step = await ask(session, { op: 'compare' }, signal)
	let r: Review = {
		me: step.me ?? "the user's computer",
		host: step.host ?? 'the host',
		say: step.say,
		files: new Map(),
	}
	for (let f of step.files ?? []) r.files.set(f.file, f)
	reviews.set(session, r)
	if (r.files.size) writePage(session, r)
	return r
}

// /sync's first, plain comparison: one line per file, then the page link.
async function begin(session: string): Promise<{ text: string; differs: boolean }> {
	let r = await compare(session)
	r.fresh = true
	if (!r.files.size) return { text: r.say || `Synced files match ${r.host}.`, differs: false }
	let rows = [...r.files.values()].map((f) => {
		let m = merge(f)
		let sides =
			f.base === undefined
				? `no shared version, copies differ ${counts(f.server, f.client)}`
				: `${r.me} ${counts(f.base, f.client)}, ${r.host} ${counts(f.base, f.server)}`
		let state = !m ? '' : m.conflicts && f.file !== 'config.ason' ? `, ${m.conflicts} conflict(s)` : ', merges cleanly'
		return `- ${f.file}: ${sides}${state}`
	})
	return {
		text: [`Files that differ between ${r.me} and ${r.host}:`, ...rows, r.say, `Diffs: ${pageUrl(session)}`]
			.filter(Boolean)
			.join('\n'),
		differs: true,
	}
}

async function run(input: Record<string, unknown>, ctx: ToolContext): Promise<string> {
	let op = input.op,
		file = input.file
	if (op !== 'compare' && typeof file !== 'string') throw new Error(`SYNC ${op} needs a file: SYNC ${op} '<file>'`)
	if (op === 'compare') {
		let r = reviews.get(ctx.sessionId)
		if (r?.fresh) delete r.fresh
		else r = await compare(ctx.sessionId, ctx.signal)
		if (!r.files.size) return r.say || `Synced files match ${r.host}.`
		return [`Page: ${pageUrl(ctx.sessionId)}`, r.say, ...[...r.files.values()].map((f) => describe(r, f))]
			.filter(Boolean)
			.join('\n\n')
	}
	if (op === 'ignore' || op === 'unignore')
		return (await ask(ctx.sessionId, { op, file: file as string }, ctx.signal)).say
	let r = reviews.get(ctx.sessionId)
	let f = r?.files.get(file as string)
	if (!r || !f) throw new Error(`${file} is not in this review's last comparison. Run SYNC compare.`)
	if (op === 'propose') {
		let text: string | undefined
		if (input.absent === true) text = undefined
		else if (input.use === 'local' || input.use === 'server') {
			text = input.use === 'local' ? f.client : f.server
			if (text === undefined)
				throw new Error(`The ${input.use} side has no ${f.file}; use { absent: true } to delete it.`)
		} else if (input.use === 'merge') {
			let m = merge(f)
			if (!m)
				throw new Error(
					`One side has no ${f.file}, so there is no merge. Use { use: 'local' }, { use: 'server' } or { absent: true }.`,
				)
			let pick = Array.isArray(input.pick) ? (input.pick as Pick[]) : []
			text = m.conflicts && f.file !== 'config.ason' ? resolve(m.text, pick) : m.text
		} else if (typeof input.text === 'string') {
			text = input.text
			// A block drops the last newline; keep it when the copies have one.
			if (!text.endsWith('\n') && [f.client, f.server].some((t) => t?.endsWith('\n'))) text += '\n'
		} else
			throw new Error(
				`Give { use: 'merge' | 'local' | 'server' }, the whole file in a !!START block, or { absent: true }.`,
			)
		f.proposal = text === undefined ? {} : { text }
		delete f.synced
		writePage(ctx.sessionId, r)
		return [
			`Proposed. Page: ${pageUrl(ctx.sessionId)}?view=result`,
			`${r.me} will change:`,
			change(f.client, text, 'Nothing.'),
			`${r.host} will change:`,
			change(f.server, text, 'Nothing.'),
		].join('\n')
	}
	if (op === 'apply') {
		if (!f.proposal) throw new Error(`Nothing proposed for ${f.file}. SYNC propose it and get the user's yes first.`)
		let step = await ask(
			ctx.sessionId,
			{ op: 'apply', file: f.file, ...(f.proposal.text !== undefined && { text: f.proposal.text }) },
			ctx.signal,
		)
		f.synced = true
		writePage(ctx.sessionId, r)
		return step.say
	}
	throw new Error(`Unknown SYNC operation '${op}'. Use compare, propose, apply, ignore or unignore.`)
}

export const tool: Tool = { name: 'sync', inPrompt, enableIf, summary, help, parameters, syntax, run }
export const syncTool = { begin, resolve }

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Sync — Hal</title>
<style>
@font-face { font-family: 'IBM Plex Mono'; src: url('/fonts/IBMPlexMono-Light.woff2') format('woff2'); font-weight: 300; font-display: swap; }
@font-face { font-family: 'IBM Plex Mono'; src: url('/fonts/IBMPlexMono-Medium.woff2') format('woff2'); font-weight: 500; font-display: swap; }
:where(*) { touch-action: manipulation; box-sizing: border-box; }
:root {
	color-scheme: dark;
	--canvas: oklch(0.13 0 0); --card: oklch(0.2 0 0); --text: oklch(0.78 0 0); --bright: oklch(0.95 0 0);
	--quiet: oklch(0.68 0 0); --border: oklch(0.68 0 0); --current-fg: oklch(0.98 0 0); --current-bg: oklch(0.42 0 0);
	/*VARS*/
}
html, body { margin: 0; background: var(--canvas); color: var(--text); }
body, button { font: 300 14px/1.5 'IBM Plex Mono', monospace; font-synthesis: none; }
main { max-width: 60rem; margin: 0 auto; padding: 1lh 2ch 3lh; }
h1, h2, h3 { font: inherit; margin: 0; }
h1 { color: var(--bright); margin-bottom: 0.5lh; }
h2 { color: var(--bright); font-weight: 500; margin: 1.5lh 0 0.5lh; }
h3 { margin: 0.75lh 0 0.25lh; }
p { margin: 0 0 0.5lh; }
button {
	color: var(--text); background: var(--card); border: 1px solid var(--border);
	border-radius: 0; padding: 0.25lh 1.5ch; min-height: 44px; cursor: pointer;
}
button:focus { outline: none; }
button:focus-visible { border-color: var(--bright); color: var(--bright); }
@media (forced-colors: active) { button:focus-visible { outline: 1px solid CanvasText; outline-offset: 2px; } }
button[aria-pressed='true'] { color: var(--current-fg); background: var(--current-bg); border-color: var(--current-bg); }
button[aria-pressed='true']:focus-visible { border-color: var(--bright); }
.views { display: flex; flex-wrap: wrap; gap: 1ch; position: sticky; top: 0; background: var(--canvas); padding: 0.5lh 0; }
.box { background: var(--card); padding: 0.5lh 1.5ch; }
pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; }
.row { display: grid; grid-template-columns: 5ch 2ch 1fr; }
.n { color: var(--quiet); text-align: right; padding-right: 1ch; }
.add { color: var(--add); } .del { color: var(--del); } .add2 { color: var(--add2); } .del2 { color: var(--del2); }
.ctx { color: var(--context); } .same { color: var(--quiet); } .warn { color: var(--warn); }
@media (max-width: 40rem) {
	main { padding: 0.5lh 1ch 2lh; }
	.box { padding-inline: 1ch; }
	.views button { flex: 1 1 40%; padding-inline: 0.5ch; }
	.row { grid-template-columns: 4ch 2ch 1fr; }
}
</style>
</head>
<body>
<main>
<h1 id="title"></h1>
<div class="views" id="views" role="group" aria-label="View"></div>
<div id="panel"></div>
</main>
<script>
const D = /*DATA*/
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const split = t => t === undefined ? [] : t.replace(/\\n$/, '').split('\\n')

// Line diff of a against b: rows of [mark, line number, text]. The
// common ends are trimmed before the LCS table.
function diff(a, b) {
	let s = 0
	while (s < a.length && s < b.length && a[s] === b[s]) s++
	let ea = a.length, eb = b.length
	while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb-- }
	let x = a.slice(s, ea), y = b.slice(s, eb), m = x.length, n = y.length
	let L = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1))
	for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--)
		L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
	let out = a.slice(0, s).map((t, k) => [' ', k + 1, t]), i = 0, j = 0
	while (i < m || j < n) {
		if (i < m && j < n && x[i] === y[j]) { out.push([' ', s + j + 1, x[i]]); i++; j++ }
		else if (j < n && (i === m || L[i][j + 1] >= L[i + 1][j])) { out.push(['+', s + j + 1, y[j]]); j++ }
		else { out.push(['-', s + i + 1, x[i]]); i++ }
	}
	return out.concat(a.slice(ea).map((t, k) => [' ', eb + k + 1, t]))
}

// Changed rows with 2 lines of context; c picks the computer's colors.
function rows(a, b, c) {
	let d = diff(split(a), split(b)), keep = d.map(() => false)
	d.forEach((r, k) => { if (r[0] !== ' ') for (let q = Math.max(0, k - 2); q <= Math.min(d.length - 1, k + 2); q++) keep[q] = true })
	let out = '', gap = false
	d.forEach((r, k) => {
		if (!keep[k]) { gap = true; return }
		if (gap && out) out += '<div class="row same"><span></span><span></span><span>…</span></div>'
		gap = false
		let cls = r[0] === '+' ? 'add' + c : r[0] === '-' ? 'del' + c : 'ctx'
		out += '<div class="row ' + cls + '"><span class="n">' + r[1] + '</span><span>' + r[0] + '</span><span>' + esc(r[2] || ' ') + '</span></div>'
	})
	return '<pre>' + out + '</pre>'
}
function changed(before, after, c) {
	if (before === after) return '<p class="same">No changes.</p>'
	if (after === undefined) return '<p class="del' + c + '">Deleted the file.</p>'
	return rows(before, after, c)
}
function file(t) {
	if (t === undefined) return '<p class="same">No file.</p>'
	return '<pre>' + split(t).map((l, k) => '<div class="row"><span class="n">' + (k + 1) + '</span><span></span><span>' + esc(l || ' ') + '</span></div>').join('') + '</pre>'
}

const VIEWS = [['changes', 'Changes'], ['result', 'After sync'], ['me', D.me + ' copy'], ['host', D.host + ' copy']]
function render() {
	let view = new URLSearchParams(location.search).get('view')
	if (!VIEWS.some(v => v[0] === view)) view = 'changes'
	document.getElementById('views').innerHTML = VIEWS.map(([k, label]) =>
		'<button data-view="' + k + '" aria-pressed="' + (k === view) + '">' + esc(label) + '</button>').join('')
	document.getElementById('panel').innerHTML = D.files.map(f => {
		let body
		if (view === 'changes' && f.base === undefined)
			body = '<h3>No shared version. Lines only in ' + esc(D.host) + ' (-) and only in ' + esc(D.me) + ' (+)</h3><div class="box">' +
				changed(f.server, f.client, '') + '</div>'
		else if (view === 'changes')
			body = '<h3 class="add">' + esc(D.me) + ' (your computer) changed</h3><div class="box">' + changed(f.base, f.client, '') + '</div>' +
				'<h3 class="add2">' + esc(D.host) + ' changed</h3><div class="box">' + changed(f.base, f.server, '2') + '</div>'
		else if (view === 'result')
			body = !f.proposal ? '<p class="warn">No proposal yet. Answer the questions in the chat.</p>'
				: (f.synced ? '<p class="add">Synced. Both computers have this file. Earlier versions stay in history.</p>' : '<p class="warn">Proposed. Say yes in the chat to apply it.</p>') +
				'<h3 class="add">' + esc(D.me) + ' will change</h3><div class="box">' + changed(f.client, f.proposal.text, '', '') + '</div>' +
				'<h3 class="add2">' + esc(D.host) + ' will change</h3><div class="box">' + changed(f.server, f.proposal.text, '2', '') + '</div>' +
				'<h3>Result</h3><div class="box">' + file(f.proposal.text) + '</div>'
		else body = '<div class="box">' + file(view === 'me' ? f.client : f.server) + '</div>'
		return '<h2>' + esc(f.file) + '</h2>' + body
	}).join('')
}
document.getElementById('title').textContent = 'Sync — ' + D.me + ' and ' + D.host
document.addEventListener('click', e => {
	let b = e.target.closest('button[data-view]')
	if (!b) return
	history.pushState(null, '', '?view=' + b.dataset.view)
	render()
})
addEventListener('popstate', render)
render()
</script>
</body>
</html>
`
