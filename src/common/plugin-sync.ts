// Plugin sync messages (task zh7): a terminal client on another home
// compares its portable plugins with the host's. Inventories travel
// first (heads only); history and contents only when asked for. Every
// field crosses a trust boundary, so the host checks commands here and
// the client checks replies before using them; plugin-history.receive
// also verifies every version id and content hash.
// A review (task 79m): the host's /sync tab runs the SYNC tool, which
// sends the remote terminal a plugin-sync event naming the session
// (`review`) and its `request`; the terminal answers with a step
// command: what happened, and for a comparison each differing file.
// Tasks: zh7, b81, 79m.

// One recorded plugin version, as task gev keeps it.
export type SyncVersion = {
	id: string
	file: string
	hash?: string
	parent?: string
	ts: string
	deleted?: true
}
// A file's current version on one home; no id: it has no history there.
export type SyncHead = { file: string; id?: string; hash?: string; ts?: string; deleted?: true }

// inventory: the host's portable heads plus heads for `names` (the
// client's portable files); the host's .syncignore names are left out
// and listed in `ignored`. history: every version of `files`. content:
// bytes by hash. fetch: `file`'s versions the client lacks (`known`
// ids) with their contents, if its head is still `expect` (absent: no
// history). apply: make `target` (absent: no file) the host's `file`
// if its head is still `expect`.
export type PluginSyncCommand = { type: 'sync' } & (
	| { op: 'inventory'; home: string; names: string[] }
	| { op: 'history'; files: string[] }
	| { op: 'content'; hashes: string[] }
	| { op: 'fetch'; file: string; known: string[]; expect?: string }
	| {
			op: 'apply'
			file: string
			versions: SyncVersion[]
			contents: Record<string, string>
			target?: string
			expect?: string
	  }
	| { op: 'step'; session: string; say: string; files?: SyncFile[]; me?: string; host?: string; failed?: true }
)

// One differing file of a review comparison: each side's text (absent:
// missing or deleted) and the text of the version both last shared
// (absent: none).
export type SyncFile = { file: string; client?: string; server?: string; base?: string }

// What a review asks the terminal: compare again, make `text` (or the
// file's absence) both sides' file, or stop or resume syncing a file.
export type SyncRequest =
	| { op: 'compare' }
	| { op: 'apply'; file: string; text?: string }
	| { op: 'ignore' | 'unignore'; file: string }

// The answer to command `request`, or with `changed` (no request) a
// portable host plugin changed. `stale`: the head was not the expected
// one; `head` is the current one. Contents are base64.
export type PluginSyncEvent = {
	type: 'sync'
	request?: string
	changed?: true
	home?: string
	heads?: SyncHead[]
	ignored?: string[]
	versions?: SyncVersion[]
	contents?: Record<string, string>
	stale?: true
	head?: SyncHead
	applied?: true
	review?: string
	ask?: SyncRequest
}

const ID = /^[0-9a-f]{16}$/
const HASH = /^[0-9a-f]{64}$/
const OPS = ['inventory', 'history', 'content', 'fetch', 'apply', 'step']

// Home files synced beside plugins, by name relative to the Hal home.
const HOME_FILES = ['USER.md', 'config.ason']

// Personal names have one fixed namespace; neither namespace accepts paths.
function isPlugin(name: unknown): name is string {
	if (typeof name === 'string' && name.startsWith('personal/')) name = name.slice(9)
	return (
		typeof name === 'string' &&
		name.length <= 200 &&
		name.endsWith('.ts') &&
		!name.endsWith('.d.ts') &&
		!/[/\\\0]/.test(name) &&
		name !== '.ts'
	)
}

function isName(name: unknown): name is string {
	return isPlugin(name) || HOME_FILES.includes(name as string)
}

function isVersion(v: any): v is SyncVersion {
	return (
		!!v &&
		typeof v === 'object' &&
		ID.test(v.id) &&
		isName(v.file) &&
		typeof v.ts === 'string' &&
		(v.parent === undefined || ID.test(v.parent)) &&
		(v.deleted === true ? v.hash === undefined : HASH.test(v.hash))
	)
}

function isHead(h: any): h is SyncHead {
	return (
		!!h &&
		typeof h === 'object' &&
		isName(h.file) &&
		(h.id === undefined || ID.test(h.id)) &&
		(h.hash === undefined || HASH.test(h.hash))
	)
}

const list = (v: unknown, ok: (x: unknown) => boolean, max = 10_000) =>
	Array.isArray(v) && v.length <= max && v.every(ok)
const contentsOk = (c: unknown) =>
	!!c &&
	typeof c === 'object' &&
	!Array.isArray(c) &&
	Object.entries(c).every(([h, b]) => HASH.test(h) && typeof b === 'string')

// Why command `c` (type plugin-sync) is malformed, or undefined.
function invalidCommand(c: Record<string, unknown>): string | undefined {
	let bad = (what: string) => `plugin-sync ${c.op}: ${what}`
	if (!OPS.includes(c.op as string)) return `plugin-sync: unknown op ${JSON.stringify(c.op)}`
	if (c.op === 'inventory')
		return typeof c.home !== 'string'
			? bad('home must be a string')
			: list(c.names, isName)
				? undefined
				: bad('names must be plugin filenames')
	if (c.op === 'history') return list(c.files, isName) ? undefined : bad('files must be plugin filenames')
	if (c.op === 'content')
		return list(c.hashes, (h) => HASH.test(h as string)) ? undefined : bad('hashes must be sha256 hex')
	if (c.op === 'step') {
		if (typeof c.session !== 'string' || typeof c.say !== 'string' || c.say.length > 4_000_000)
			return bad('session and say must be strings, say at most 4 MB')
		if ([c.me, c.host].some((n) => n !== undefined && typeof n !== 'string')) return bad('me and host must be strings')
		let text = (v: unknown) => v === undefined || typeof v === 'string'
		let files =
			c.files === undefined ||
			list(c.files, (f: any) => isName(f?.file) && text(f.client) && text(f.server) && text(f.base), 1000)
		return files ? undefined : bad('files must be names with optional client, server and base texts')
	}
	if (!isName(c.file)) return bad('file must be a plugin or home filename')
	if (c.expect !== undefined && !ID.test(c.expect as string)) return bad('expect must be a version id')
	if (c.op === 'fetch')
		return list(c.known, (id) => ID.test(id as string)) ? undefined : bad('known must be version ids')
	if (c.target !== undefined && !ID.test(c.target as string)) return bad('target must be a version id')
	if (!list(c.versions, (v) => isVersion(v) && v.file === c.file)) return bad(`versions must be versions of ${c.file}`)
	return contentsOk(c.contents) ? undefined : bad('contents must map sha256 hashes to base64')
}

// Why reply `e` is malformed, or undefined.
function invalidEvent(e: Record<string, unknown>): string | undefined {
	if (e.heads !== undefined && !list(e.heads, isHead)) return 'plugin-sync: invalid heads'
	if (e.versions !== undefined && !list(e.versions, isVersion)) return 'plugin-sync: invalid versions'
	if (e.ignored !== undefined && !list(e.ignored, isName)) return 'plugin-sync: invalid ignored names'
	if (e.contents !== undefined && !contentsOk(e.contents)) return 'plugin-sync: invalid contents'
	if (e.head !== undefined && !isHead(e.head)) return 'plugin-sync: invalid head'
	let a = e.ask as any
	if (
		a !== undefined &&
		!(
			a &&
			(a.op === 'compare' ||
				(['apply', 'ignore', 'unignore'].includes(a.op) &&
					isName(a.file) &&
					(a.text === undefined || typeof a.text === 'string')))
		)
	)
		return 'plugin-sync: invalid review request'
	return undefined
}

// The names in a .syncignore text: one per line; blank lines and
// lines starting with # are skipped.
function ignoreList(text: string): string[] {
	return text
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l && !l.startsWith('#'))
}

export const pluginSyncWire = {
	HOME_FILES,
	isPlugin,
	isName,
	invalidCommand,
	invalidEvent,
	ignoreList,
}
