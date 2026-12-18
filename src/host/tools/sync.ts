// SYNC lets a /sync review tab's model compare the files that differ
// between the user's computer and the host, propose a merged file, apply
// it after the user agrees and stop or resume syncing a file (task 79m).
// Requests go to the remote terminal through plugin-sync-session.ts; the
// review page under paths.fileDir() shows the diffs and both copies.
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
type Review = { me: string; host: string; files: Map<string, Entry> }

const inPrompt = true
const enableIf = '$sync_review'
const summary = 'compare, propose and apply synced files'
const help = `## SYNC

SYNC compare                     // each differing file: both computers' changes, a merge, the page link
SYNC propose '<file>'            // the whole file both computers should get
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
	},
	required: ['op'],
	additionalProperties: false,
}

const syntax = {
	positional: ['op', 'file'],
	block: 'text',
	usage: ['SYNC compare', "SYNC propose '<file>'", '!!START', '<text>', '!!END', "SYNC apply '<file>'"],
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

// A merge of both changes since the shared version, for the model to start from.
function merged(f: SyncFile, me: string): string {
	if (f.client === undefined || f.server === undefined) return ''
	let m =
		f.file === 'config.ason'
			? configSync.combine(f.base, f.client, f.server)
			: textDiff.merge(f.base ?? '', f.client, f.server)
	return m.conflicts
		? `Merge with ${m.conflicts} conflict${m.conflicts === 1 ? '' : 's'} (<<<<<<< local is ${me}, >>>>>>> server is the host):\n${m.text}`
		: `Clean merge of both changes:\n${m.text}`
}

function describe(r: Review, f: SyncFile): string {
	return [
		`## ${f.file}`,
		f.base === undefined ? 'No shared version: the two copies started separately. Diffs are from an empty file.' : '',
		`${r.me} (the user's computer) changed since the shared version:`,
		change(f.base, f.client, 'Nothing.'),
		`${r.host} (the host) changed since the shared version:`,
		change(f.base, f.server, 'Nothing.'),
		merged(f, r.me),
	]
		.filter(Boolean)
		.join('\n')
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

async function run(input: Record<string, unknown>, ctx: ToolContext): Promise<string> {
	let op = input.op,
		file = input.file
	if (op !== 'compare' && typeof file !== 'string') throw new Error(`SYNC ${op} needs a file: SYNC ${op} '<file>'`)
	let ask = async (a: SyncRequest): Promise<Step> => {
		let step = await pluginSyncSession.request(ctx.sessionId, a, ctx.signal)
		if (step.failed) throw new Error(step.say)
		return step
	}
	if (op === 'compare') {
		let step = await ask({ op: 'compare' })
		let r: Review = { me: step.me ?? "the user's computer", host: step.host ?? 'the host', files: new Map() }
		for (let f of step.files ?? []) r.files.set(f.file, f)
		reviews.set(ctx.sessionId, r)
		if (!r.files.size) return step.say
		writePage(ctx.sessionId, r)
		return [`Page: ${pageUrl(ctx.sessionId)}`, step.say, ...[...r.files.values()].map((f) => describe(r, f))]
			.filter(Boolean)
			.join('\n\n')
	}
	if (op === 'ignore' || op === 'unignore') return (await ask({ op, file: file as string })).say
	let r = reviews.get(ctx.sessionId)
	let f = r?.files.get(file as string)
	if (!r || !f) throw new Error(`${file} is not in this review's last comparison. Run SYNC compare.`)
	if (op === 'propose') {
		if (input.absent !== true && typeof input.text !== 'string')
			throw new Error(`Give the whole file in a !!START block, or { absent: true } to delete it.`)
		let text = input.absent === true ? undefined : (input.text as string)
		// A block drops the last newline; keep it when the copies have one.
		if (text !== undefined && !text.endsWith('\n') && [f.client, f.server].some((t) => t?.endsWith('\n'))) text += '\n'
		f.proposal = text === undefined ? {} : { text }
		delete f.synced
		writePage(ctx.sessionId, r)
		return [
			`Proposed. Page: ${pageUrl(ctx.sessionId)}?view=result`,
			`${r.me} will change:`,
			change(f.client, text, 'Nothing.'),
			`${r.host} will change:`,
			change(f.server, text, 'Nothing.'),
			`Show the user what each computer will change and get a yes before SYNC apply '${f.file}'.`,
		].join('\n')
	}
	if (op === 'apply') {
		if (!f.proposal) throw new Error(`Nothing proposed for ${f.file}. SYNC propose it and get the user's yes first.`)
		let step = await ask({ op: 'apply', file: f.file, ...(f.proposal.text !== undefined && { text: f.proposal.text }) })
		f.synced = true
		writePage(ctx.sessionId, r)
		return step.say
	}
	throw new Error(`Unknown SYNC operation '${op}'. Use compare, propose, apply, ignore or unignore.`)
}

export const tool: Tool = { name: 'sync', inPrompt, enableIf, summary, help, parameters, syntax, run }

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
function changed(before, after, c, note) {
	if (before === after) return '<p class="same">No changes.</p>'
	if (after === undefined) return '<p class="del' + c + '">Deleted the file.</p>'
	return (note ? '<p class="same">' + note + '</p>' : '') + rows(before, after, c)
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
		let body, fresh = f.base === undefined ? 'No shared version. Compared with an empty file.' : ''
		if (view === 'changes')
			body = '<h3 class="add">' + esc(D.me) + ' (your computer) changed</h3><div class="box">' + changed(f.base, f.client, '', fresh) + '</div>' +
				'<h3 class="add2">' + esc(D.host) + ' changed</h3><div class="box">' + changed(f.base, f.server, '2', fresh) + '</div>'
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
