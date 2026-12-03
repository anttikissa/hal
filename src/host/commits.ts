// Commit notices (task hy): commits a bash call makes pop up in other
// tabs. Rides on file-changes.ts: begin gets the HEAD reflog path from
// its rev-parse call and notes the size; finish reads only complete
// lines appended since. Reading the reflog takes no lock.
// A commit names a session only through its Session trailer (task pdw),
// cross-checked against that session's own calls; never by timing.

import { existsSync, statSync } from 'fs'
import { basename, join, relative } from 'path'
import type { CommitBlock, HostedToolBlock, ToolResultBlock } from '../common/blocks.ts'
import type { HistoryRecord } from '../common/replay.ts'
import { open, stat } from 'fs/promises'
import type { NoticeEvent } from '../common/notices.ts'
import { fileChanges } from './file-changes.ts'
import { history } from './history.ts'
import { host } from './host.ts'
import { noticeHistory } from './notice-history.ts'
import { paths } from './paths.ts'
import { sessions } from './sessions.ts'
import { tabs } from './tabs.ts'
import { transcript } from '../common/transcript.ts'

export type CommitWatch = {
	sessionId: string
	callId?: string
	cwd: string
	log: string
	size: number
	start: number
	command?: string
	output?: string
}
type Watch = CommitWatch
// What commits.committed gets: one commit a Bash call of `sessionId` made
// (its Session trailer names that session). Paths are absolute; a binary
// file counts -1 lines. Hooks may rewrite files' counts for the card and
// push short `tags` for the card title.
export type Committed = {
	sessionId: string
	callId?: string
	cwd: string
	root: string
	hash: string
	short: string
	subject: string
	amend: boolean
	files: { path: string; added: number; removed: number }[]
	tags: string[]
}
type Entry = { hash: string; time: number; amend: boolean }

// Current reflog size in bytes; a missing reflog counts as empty so initial commits show.
function logSize(log: string): number {
	try {
		return statSync(log).size
	} catch (e: any) {
		if (e?.code === 'ENOENT') return 0
		throw e
	}
}

// Synchronous watch start for callers that already resolved the reflog path
// and cannot yield across an async tick before an external command runs.
function beginSync(sessionId: string, cwd: string, log: string, callId?: string, size?: number, start?: number): Watch {
	let watch: Watch = {
		sessionId,
		...(callId && { callId }),
		cwd,
		log,
		size: size ?? commits.logSize(log),
		start: start ?? Date.now(),
	}
	commits.state.active.add(watch)
	return watch
}

// A missing reflog before the call counts as empty, so an initial commit shows.
async function begin(sessionId: string, cwd: string, log: string, callId?: string): Promise<Watch> {
	let size = await stat(log).then(
		(s) => s.size,
		(e) => {
			if (e.code === 'ENOENT') return 0
			throw e
		},
	)
	let watch = { sessionId, ...(callId && { callId }), cwd, log, size, start: Date.now() }
	commits.state.active.add(watch)
	return watch
}

// '<old> <new> <ident> <unix-time> <tz>\t<message>': commits made here,
// not pulls, rebases, resets, checkouts or fast-forwards.
function parse(text: string): Entry[] {
	return text.split('\n').flatMap((line) => {
		let m = /^[0-9a-f]+ ([0-9a-f]+) .* (\d+) [+-]\d{4}\t(commit \(amend\)|commit|revert|cherry-pick)/.exec(line)
		return m ? [{ hash: m[1]!, time: Number(m[2]), amend: m[3] === 'commit (amend)' }] : []
	})
}

// Bytes appended since `from`, cut after the last newline; none if the reflog shrank or went.
async function appended(log: string, from: number): Promise<string> {
	let file = await open(log).catch((e) => {
		if (e.code === 'ENOENT') return undefined
		throw e
	})
	if (!file) return ''
	try {
		let { size } = await file.stat()
		if (size <= from) return ''
		let buf = Buffer.alloc(size - from)
		let { bytesRead } = await file.read(buf, 0, buf.length, from)
		let text = buf.subarray(0, bytesRead).toString('utf8')
		return text.slice(0, text.lastIndexOf('\n') + 1)
	} finally {
		await file.close()
	}
}

// The last 'Session: <id>' line. Git's %(trailers) misses this repo's
// trailer block: 'Implemented by' has a space, so git rejects the block.
function trailer(body: string): string {
	return [...body.matchAll(/^Session: *(\S+) *$/gm)].at(-1)?.[1] ?? ''
}

// The session a Session trailer names, if it is one of this home; else none.
function attribute(trailer: string): string | undefined {
	if (/^[\w-]+$/.test(trailer) && existsSync(`${paths.sessionDir(trailer)}/session.ason`)) return trailer
}

function committing(command = ''): boolean {
	return /\bgit\b[^;&|]*\bcommit\b/.test(command)
}

function hostedCommand(block: HostedToolBlock): string {
	let input = block.input
	if (!input || typeof input !== 'object') return ''
	if (block.name === 'run_command' || 'CommandLine' in input || 'command' in input)
		return String((input as any).CommandLine ?? (input as any).command ?? '')
	return ''
}

// Whether `records` (the claimed session's history) back its claim to
// the commit `short` made at `time` (unix seconds; the reflog's whole
// seconds, so the second after counts too): 'yes' when a bash call
// running then has "commit" in its command, or a tool result or
// hosted_tool from then on prints the hash (or ran a hosted commit);
// 'wait' while a call running then has no result.
function check(records: HistoryRecord[], short: string, time: number): 'yes' | 'no' | 'wait' {
	let from = time * 1000,
		to = from + 1000
	let calls = new Map<string, { command: string; start: number; end?: number }>()
	let printed = false
	for (let r of records) {
		if (r.type === 'assistant' && r.block.type === 'tool_call' && r.block.name === 'bash')
			calls.set(r.block.id, { command: String((r.block.input as any)?.command ?? ''), start: Date.parse(r.ts) })
		if (r.type === 'assistant' && r.block.type === 'hosted_tool') {
			// A hosted record's ts is its call's start (agy); it ran for ms.
			let start = Date.parse(r.ts),
				end = start + (r.block.ms ?? 0)
			let commit = start < to && hostedCommand(r.block).includes('commit')
			if (end >= from && (r.block.output.includes(short) || commit)) printed = true
		}
		if (r.type !== 'user') continue
		for (let b of r.blocks) {
			if (b.type !== 'tool_result') continue
			let call = calls.get(b.id)
			if (call) call.end = Date.parse(r.ts)
			let out = typeof b.output === 'string' ? b.output : ((b.output as any)?.text ?? '')
			if (Date.parse(r.ts) >= from && out.includes(short)) printed = true
		}
	}
	let running = [...calls.values()].filter((c) => c.start < to && (c.end === undefined || c.end >= from))
	if (printed || running.some((c) => c.command.includes('commit'))) return 'yes'
	return running.some((c) => c.end === undefined) ? 'wait' : 'no'
}

// Checks the claim now, or again on each of the session's appends while
// a call running at commit time has no result; warns when it fails.
// Advisory: trailers and command text are not proof.
function verify(id: string, short: string, subject: string, time: number): void {
	let run = () => {
		let verdict = commits.check(history.readSync(id), short, time)
		if (verdict !== 'wait') {
			stop()
			if (verdict === 'no') commits.warn(id, short, subject)
		}
	}
	let stop = history.onAppend((sid, r) => {
		if (sid === id && (r.type === 'user' || (r.type === 'assistant' && r.block.type === 'hosted_tool'))) run()
	})
	run()
}

// A persistent warning: in the notice history and the claimed session.
function warn(id: string, short: string, subject: string): void {
	let line = `Commit ${short} says Session: ${id}, but no call in ${id} made it: none running at commit time had "commit" in its command, and no result from then on printed ${short}. (${subject})`
	noticeHistory.record({ session: id, name: sessions.open(id).name ?? id, kind: 'warning', line })
	let { n, ts } = history.append(id, { type: 'output', text: line, error: true })
	host.broadcast(id, { type: 'output', sessionId: id, text: line, error: true, n, ts })
}

// Takes the commits off a round's results, for commits.cards.
function take(results: ToolResultBlock[]): CommitBlock[] {
	return results.flatMap((r) => {
		let found = r.commits ?? []
		delete r.commits
		return found
	})
}

// Each commit as its own output record after the results, so its card
// has its own number (task 179).
function cards(id: string, found: CommitBlock[]): void {
	for (let commit of found) {
		let { text } = transcript.commitItem(commit) as { text: string }
		let { n, ts } = history.append(id, { type: 'output', text, commit })
		host.broadcast(id, { type: 'output', sessionId: id, text, commit, n, ts })
	}
}

// Lines appended to the Bash result of the call that made a commit
// (task sg0): none by default; plugins add theirs with around.
async function committed(_info: Committed): Promise<string[]> {
	return []
}

// Announces this call's new commits; returns hook output and reporting
// errors as lines, without throwing for operational or committed-hook failures.
async function finish(watch: Watch): Promise<{ lines: string[]; commits: CommitBlock[] }> {
	let lines: string[] = [],
		found: CommitBlock[] = []
	try {
		let fresh = commits
			.parse(await commits.appended(watch.log, watch.size))
			.filter((e) => !commits.state.seen.includes(e.hash))
		if (!fresh.length) return { lines, commits: found }
		// Claim before awaiting: concurrent calls read the same lines.
		commits.state.seen = [...commits.state.seen, ...fresh.map((e) => e.hash)].slice(-commits.remember)
		let out = await fileChanges.git(watch.cwd, [
			'log',
			'--no-walk=unsorted',
			'-z',
			'--format=%H%x1f%h%x1f%s%x1f%B',
			...fresh.map((e) => e.hash),
		])
		if (out.code) throw new Error(out.error)
		let info = new Map(
			out.text
				.split('\0')
				.filter(Boolean)
				.map((r) => {
					let [h, short, subject, body] = r.split('\x1f')
					return [h!, { short: short!, subject: subject!, trailer: commits.trailer(body ?? '') }]
				}),
		)
		let root: string | undefined
		for (let e of fresh) {
			let c = info.get(e.hash)
			if (!c) continue
			let id = commits.attribute(c.trailer)
			// No trailer: the call that ran `git commit` made it if its output
			// prints the hash, or if no other call committing in this
			// repository was running then. Else that call claims it on finish.
			let rival = [...commits.state.active].some(
				(w) => w !== watch && w.log === watch.log && w.start < (e.time + 1) * 1000 && committing(w.command),
			)
			let ownerActive =
				!!id &&
				id !== watch.sessionId &&
				[...commits.state.active].some(
					(w) =>
						w !== watch &&
						w.sessionId === id &&
						w.log === watch.log &&
						w.start < (e.time + 1) * 1000 &&
						committing(w.command),
				)
			let own = !id && committing(watch.command) && (!!watch.output?.includes(c.short) || !rival)
			if ((!id && !own && rival) || ownerActive) {
				commits.state.seen = commits.state.seen.filter((h) => h !== e.hash)
				continue
			}
			if (own) id = watch.sessionId
			commits.announce(id, e.hash, c.short, c.subject, e.amend, basename(watch.cwd))
			if (id && !own) commits.verify(id, c.short, c.subject, e.time)
			if (id !== watch.sessionId) continue
			try {
				root ??= (await fileChanges.git(watch.cwd, ['rev-parse', '--show-toplevel'])).text.trim()
				let numstat = await fileChanges.git(watch.cwd, ['show', '--numstat', '--format=', '--no-renames', '-z', e.hash])
				let files = numstat.text
					.split('\0')
					.filter(Boolean)
					.map((f) => {
						let [a, r, path] = f.replace(/^\n/, '').split('\t')
						return { path: join(root!, path!), added: a === '-' ? -1 : Number(a), removed: r === '-' ? -1 : Number(r) }
					})
				let rows = () => files.map((f) => ({ ...f, path: relative(root!, f.path) }))
				let block: CommitBlock = {
					hash: e.hash,
					short: c.short,
					subject: c.subject,
					...(e.amend && { amend: true as const }),
					files: rows(),
				}
				found.push(block)
				let tags: string[] = []
				let added = await commits.committed({
					sessionId: id,
					...(watch.callId && { callId: watch.callId }),
					cwd: watch.cwd,
					root,
					hash: e.hash,
					short: c.short,
					subject: c.subject,
					amend: e.amend,
					files,
					tags,
				})
				block.files = rows()
				if (added.length) block.lines = added
				if (tags.length) block.tags = tags
				lines.push(...added, ...tags)
			} catch (err: any) {
				lines.push(`commit hook ${c.short}: ${err?.stack ?? err?.message ?? err}`)
			}
		}
	} catch (e: any) {
		lines.push(`commit notices: ${e?.stack ?? e?.message ?? e}`)
	}
	return { lines, commits: found }
}

// Every client except those watching the session (they see it in its
// transcript); never a push. Without a session (`id` empty) the notice
// names the repository directory `repo` instead.
function announce(
	id: string | undefined,
	hash: string,
	short: string,
	subject: string,
	amend = false,
	repo = '',
): void {
	let notice: NoticeEvent = {
		type: 'notice',
		session: id ?? '',
		name: id ? (sessions.open(id).name ?? id) : repo,
		kind: 'commit',
		line: `${short} ${subject}`,
		key: `commit:${hash}`,
	}
	if (amend) notice.what = 'amended'
	noticeHistory.record({
		session: id ?? '',
		name: notice.name,
		kind: 'commit',
		line: notice.line,
		...(amend ? { what: 'amended' } : {}),
	})
	let list = tabs.list()
	let tab = id ? list.findIndex((t) => t.id === id) : -1
	if (tab >= 0) notice.tab = tab + 1
	if (list[tab]?.color !== undefined) notice.color = list[tab]!.color
	for (let c of host.state.clients) if (c.visible !== id) c.deliver(notice)
}

export const commits = {
	state: { seen: [] as string[], active: new Set<Watch>() },
	remember: 500,
	logSize,
	beginSync,
	begin,
	parse,
	appended,
	trailer,
	attribute,
	check,
	verify,
	warn,
	committed,
	finish,
	announce,
	take,
	cards,
}
