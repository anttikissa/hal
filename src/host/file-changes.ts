// Advisory record of the declared files each bash call changed (tasks
// 8w, c4x). Only declared paths whose snapshots differ are recorded; Git
// status is never read, so another session's edits or commits during a
// call never count as this session's. Not enforcement or a sandbox.
import { realpath, stat, mkdir, writeFile } from 'fs/promises'
import { dirname, basename, resolve, relative, isAbsolute, normalize } from 'path'
import { createHash } from 'crypto'
import type { FileChange, FileSnapshot } from '../common/replay.ts'
import type { CommitBlock } from '../common/blocks.ts'
import { approval } from './approval.ts'
import { paths } from './paths.ts'
import { history } from './history.ts'
import { neighbors } from './neighbors.ts'
import type { ToolContext } from './tools.ts'
import { host } from './host.ts'
import { stats } from './stats.ts'
import { commits } from './commits.ts'
import { tabs } from './tabs.ts'
import { jobs } from './jobs.ts'
import { fileTracking } from './file-tracking.ts'
import { pluginFiles } from './plugin-files.ts'

type Lock = { sessionId: string; callId?: string; paths: Set<string>; done: Promise<void>; release: () => void }
type Observation = {
	ctx: ToolContext
	patterns: string[]
	literal: boolean
	before: Map<string, FileSnapshot>
	commits?: Awaited<ReturnType<typeof commits.begin>>
	release: () => void
}

function validate(input: unknown): string[] {
	if (input === undefined) return []
	let help = 'Use a list of relative or absolute paths/globs; the command did not run'
	if (!Array.isArray(input)) throw new Error(`modifies must be a list, received ${JSON.stringify(input)}. ${help}`)
	for (let [i, p] of input.entries()) {
		let reason =
			typeof p !== 'string' ? 'not a string' : !p ? 'empty path' : p.includes('\0') ? 'contains NUL' : undefined
		if (reason) throw new Error(`modifies[${i}] (${JSON.stringify(p)}): ${reason}. ${help}`)
	}
	return input.map((p) => normalize(p))
}

function validateFile(path: unknown): string[] {
	if (typeof path !== 'string' || !path) throw new Error('path must be a non-empty string')
	if (path.includes('\0')) throw new Error('path contains NUL; nothing was written')
	return [normalize(path)]
}

// Canonicalize missing files through their nearest existing ancestor too.
async function canonical(path: string): Promise<string> {
	try {
		return await realpath(path)
	} catch (e: any) {
		if (e.code !== 'ENOENT') throw e
		return resolve(await fileChanges.canonical(dirname(path)), basename(path))
	}
}

async function tracked(cwd: string, names: string[], patterns = false): Promise<string[]> {
	if (!names.length) return []
	let project = await fileChanges.canonical(cwd),
		scratch = await fileChanges.canonical('/tmp')
	let inside = (path: string, root: string) => {
		let name = relative(root, path)
		return name !== '..' && !name.startsWith('../') && !isAbsolute(name)
	}
	let allowed = (path: string, root: string, tmp: string) =>
		!path.split('/').includes('.git') && (inside(path, root) || (path !== tmp && inside(path, tmp)))
	let found: string[] = []
	for (let name of names) {
		let absolute = resolve(cwd, name)
		if (fileTracking.excluded(absolute)) continue
		if (allowed(absolute, resolve(cwd), '/tmp') && allowed(await fileChanges.canonical(absolute), project, scratch))
			found.push(name)
	}
	return fileTracking.filter(cwd, found, patterns)
}

async function expand(cwd: string, patterns: string[], literal = false): Promise<string[]> {
	let found = new Set<string>()
	for (let p of await fileChanges.tracked(cwd, patterns, !literal)) {
		if (literal || !/[*?[\]{}]/.test(p)) found.add(p)
		else for (let name of await fileTracking.glob(cwd, p)) found.add(name)
	}
	return fileChanges.tracked(cwd, [...found].sort())
}

async function acquire(ctx: ToolContext, patterns: string[], literal = false): Promise<() => void> {
	if (!patterns.length) return () => {}
	for (;;) {
		if (ctx.signal.aborted) throw new Error(`${jobs.why(ctx.signal)}; the command did not run`)
		let names = await fileChanges.expand(ctx.cwd, patterns, literal)
		let keys = new Set(await Promise.all(names.map((p) => fileChanges.canonical(resolve(ctx.cwd, p)))))
		// Reserve glob expressions too: identical globs with no current matches
		// must not both create their first file at the same time.
		for (let p of patterns) keys.add(await fileChanges.canonical(resolve(ctx.cwd, p)))
		let conflict = fileChanges.state.locks.find((l) =>
			[...keys].some((p) => [...l.paths].some((q) => p === q || new Bun.Glob(q).match(p) || new Bun.Glob(p).match(q))),
		)
		if (!conflict) {
			let release!: () => void
			let done = new Promise<void>((r) => {
				release = r
			})
			let lock = { sessionId: ctx.sessionId, callId: ctx.callId, paths: keys, done, release }
			fileChanges.state.locks.push(lock)
			return () => {
				fileChanges.state.locks = fileChanges.state.locks.filter((l) => l !== lock)
				release()
			}
		}
		let editing = [...keys].find((p) => conflict.paths.has(p)) ?? [...conflict.paths][0]!
		let tab = tabs.file().open.indexOf(conflict.sessionId)
		let editor = tab >= 0 ? `tab ${tab + 1} (${conflict.sessionId})` : conflict.sessionId
		let path = relative(await fileChanges.canonical(ctx.cwd), editing)
		// A background job holds its lock until exit, even when its own session waits.
		let n = conflict.callId ? history.callNumber(conflict.sessionId, conflict.callId) : undefined
		let job = n !== undefined && jobs.state.running.has(`${conflict.sessionId}:${n}`) ? `t${n}` : undefined
		let owner = conflict.sessionId === ctx.sessionId ? 'this session' : editor
		let waiting = job
			? `waiting for background job ${job} (${owner}) to exit; it declared ${path}`
			: `waiting for ${editor} to finish editing ${path}`
		ctx.onOutput?.(`${waiting[0]!.toUpperCase()}${waiting.slice(1)}\n`)
		await new Promise<void>((res, rej) => {
			let abort = () => rej(new Error(`${jobs.why(ctx.signal)} while ${waiting}; the command did not run`))
			ctx.signal.addEventListener('abort', abort, { once: true })
			conflict.done.then(res).finally(() => ctx.signal.removeEventListener('abort', abort))
			if (ctx.signal.aborted) abort()
		})
	}
}

function blobPath(sessionId: string, hash: string): string {
	if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('invalid snapshot hash')
	return `${paths.sessionDir(sessionId)}/file-blobs/${hash}`
}

async function snapshot(ctx: ToolContext, path: string): Promise<FileSnapshot> {
	let absolute = resolve(ctx.cwd, path)
	let info
	try {
		info = await stat(absolute)
	} catch (e: any) {
		if (e.code === 'ENOENT') return null
		throw e
	}
	let canonical = await fileChanges.canonical(absolute)
	if (
		!info.isFile() ||
		info.size > fileChanges.maxBytes ||
		approval.sensitive(absolute) ||
		approval.sensitive(canonical)
	)
		return { size: info.size, mtime: info.mtimeMs }
	// Slice bounds the read even if another process grows the file after stat.
	let bytes = Buffer.from(
		await Bun.file(absolute)
			.slice(0, fileChanges.maxBytes + 1)
			.arrayBuffer(),
	)
	if (bytes.length > fileChanges.maxBytes) {
		let latest = await stat(absolute)
		return { size: latest.size, mtime: latest.mtimeMs }
	}
	let hash = createHash('sha256').update(bytes).digest('hex')
	let target = fileChanges.blobPath(ctx.sessionId, hash)
	await mkdir(dirname(target), { recursive: true, mode: 0o700 })
	try {
		await writeFile(target, bytes, { mode: 0o600, flag: 'wx' })
	} catch (e: any) {
		if (e.code !== 'EEXIST') throw e
	}
	return hash
}

async function git(
	cwd: string,
	args: string[],
	input?: string,
): Promise<{ code: number; text: string; error: string }> {
	let child = Bun.spawn(['git', '-C', cwd, ...args], {
		stdin: input === undefined ? 'ignore' : Buffer.from(input),
		stdout: 'pipe',
		stderr: 'pipe',
		env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
	})
	let [code, text, error] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	])
	return { code, text, error }
}

// The HEAD reflog's path for commit notices (commits.ts); worktrees have their own.
async function headLog(cwd: string): Promise<string | undefined> {
	let root = await fileChanges.git(cwd, ['rev-parse', '--git-path', 'logs/HEAD'])
	if (root.code) {
		if (root.error.includes('not a git repository')) return undefined
		throw new Error(root.error)
	}
	// git-path is relative to cwd in a main checkout, absolute in a worktree.
	return fileChanges.canonical(resolve(cwd, root.text.trimEnd()))
}

async function begin(ctx: ToolContext, patterns: string[], literal = false): Promise<Observation> {
	let eligible = await fileChanges.tracked(ctx.cwd, patterns, !literal)
	let release = await fileChanges.acquire(ctx, literal ? patterns : eligible, literal)
	patterns = eligible
	try {
		let before = new Map<string, FileSnapshot>()
		for (let path of await fileChanges.expand(ctx.cwd, patterns, literal))
			before.set(path, await fileChanges.snapshot(ctx, path))
		let log = await fileChanges.headLog(ctx.cwd)
		let watch = log ? await commits.begin(ctx.sessionId, ctx.cwd, log, ctx.callId) : undefined
		let declared = patterns.length ? neighbors.start(ctx.sessionId, ctx.cwd, patterns) : undefined
		// Every path out of a call ends here, launched or not, so the declaration ends with it.
		return {
			ctx,
			patterns,
			literal,
			before,
			commits: watch,
			release: () => {
				release()
				if (watch) commits.state.active.delete(watch)
				if (declared) neighbors.end(declared)
			},
		}
	} catch (e) {
		release()
		throw e
	}
}

// Returns the call's commits and the lines commits.committed gave for
// them (tasks sg0, 179).
async function finish(observation: Observation): Promise<{ lines: string[]; commits: CommitBlock[] }> {
	let { ctx, patterns, literal, before, release } = observation
	let found: { lines: string[]; commits: CommitBlock[] } = { lines: [], commits: [] }
	let files: FileChange[] = []
	try {
		let declared = new Set(
			await fileChanges.tracked(ctx.cwd, [...before.keys(), ...(await fileChanges.expand(ctx.cwd, patterns, literal))]),
		)
		for (let path of declared) {
			let a = before.get(path) ?? null,
				b = await fileChanges.snapshot(ctx, path)
			if (JSON.stringify(a) !== JSON.stringify(b)) files.push({ path, before: a, after: b })
		}
		if (patterns.length || files.length) {
			// The call's card number, so /changes can name it #t<n> (task jts).
			let running = history.state.running.get(ctx.sessionId)
			let i = running?.turn.blocks.findIndex((b) => b.type === 'tool_call' && b.id === ctx.callId) ?? -1
			let call = i >= 0 ? running!.ns[i] : undefined
			history.append(ctx.sessionId, {
				type: 'file_changes',
				toolId: ctx.callId!,
				...(call !== undefined && { call }),
				cwd: ctx.cwd,
				files,
			})
			host.broadcast(ctx.sessionId, { type: 'turn-stats', sessionId: ctx.sessionId, stats: stats.of(ctx.sessionId) })
		}
	} finally {
		if (observation.commits) found = await commits.finish(observation.commits)
		release()
	}
	if (files.length) await pluginFiles.changed(files, ctx)
	return found
}

export type DiffInput = { path: string; oldText?: string | null; newText?: string | null }

async function storeText(
	sessionId: string,
	absolute: string,
	canon: string,
	text: string | null | undefined,
): Promise<FileSnapshot> {
	if (text === null || text === undefined) return null
	let bytes = Buffer.from(text, 'utf8')
	if (bytes.length > fileChanges.maxBytes || approval.sensitive(absolute) || approval.sensitive(canon))
		return { size: bytes.length, mtime: 0 }
	let hash = createHash('sha256').update(bytes).digest('hex')
	let target = fileChanges.blobPath(sessionId, hash)
	await mkdir(dirname(target), { recursive: true, mode: 0o700 })
	try {
		await writeFile(target, bytes, { mode: 0o600, flag: 'wx' })
	} catch (e: any) {
		if (e.code !== 'EEXIST') throw e
	}
	return hash
}

function waitForCall(id: string, callId: string, signal?: AbortSignal): Promise<number | undefined> {
	let running = history.state.running.get(id)
	if (!running?.recording || signal?.aborted) return Promise.resolve(undefined)
	let i = running.turn.blocks.findIndex((b) => (b.type === 'tool_call' || b.type === 'hosted_tool') && b.id === callId)
	if (i >= 0) return Promise.resolve(running.ns[i])
	return new Promise((resolve) => {
		let done = (n?: number) => {
			history.state.blockListeners.delete(onBlock)
			signal?.removeEventListener('abort', onAbort)
			resolve(n)
		}
		let onBlock = (sid: string, cid: string, n?: number) => {
			if (sid !== id || (cid && cid !== callId)) return
			done(n)
		}
		let onAbort = () => done(undefined)
		history.state.blockListeners.add(onBlock)
		signal?.addEventListener('abort', onAbort, { once: true })
	})
}

// Records file edits reported directly by an external agent (such as agy's ACP
// diff blocks) under the same tracking, sensitivity and size rules as finish().
async function record(
	ctx: Pick<ToolContext, 'sessionId' | 'cwd' | 'callId'>,
	diffs: DiffInput[],
	signal?: AbortSignal,
): Promise<void> {
	if (!diffs.length) return
	let entries = diffs.map((d) => {
		let rel = relative(ctx.cwd, d.path)
		let name = rel && !rel.startsWith('..') && !isAbsolute(rel) ? normalize(rel) : normalize(d.path)
		return { name, diff: d }
	})
	let allowed = new Set(
		await fileChanges.tracked(
			ctx.cwd,
			entries.map((e) => e.name),
			false,
		),
	)
	let files: FileChange[] = []
	for (let { name, diff } of entries) {
		if (!allowed.has(name)) continue
		let absolute = resolve(ctx.cwd, name)
		let canon = await fileChanges.canonical(absolute)
		let a = await storeText(ctx.sessionId, absolute, canon, diff.oldText)
		let b = await storeText(ctx.sessionId, absolute, canon, diff.newText)
		if (JSON.stringify(a) !== JSON.stringify(b)) files.push({ path: name, before: a, after: b })
	}
	if (!files.length) return
	let call = ctx.callId ? await waitForCall(ctx.sessionId, ctx.callId, signal) : undefined
	history.append(ctx.sessionId, {
		type: 'file_changes',
		toolId: ctx.callId ?? '',
		...(call !== undefined && { call }),
		cwd: ctx.cwd,
		files,
	})
	host.broadcast(ctx.sessionId, { type: 'turn-stats', sessionId: ctx.sessionId, stats: stats.of(ctx.sessionId) })
	let declared = neighbors.start(
		ctx.sessionId,
		ctx.cwd,
		files.map((f) => f.path),
	)
	neighbors.end(declared)
	await pluginFiles.changed(files, {
		sessionId: ctx.sessionId,
		cwd: ctx.cwd,
		callId: ctx.callId,
		signal: new AbortController().signal,
	})
}

export const fileChanges = {
	state: { locks: [] as Lock[] },
	maxBytes: 1_000_000,
	validate,
	validateFile,
	canonical,
	tracked,
	expand,
	acquire,
	blobPath,
	snapshot,
	git,
	headLog,
	begin,
	finish,
	waitForCall,
	record,
}
