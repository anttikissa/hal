import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { history } from './history.ts'
import { generations } from './generations.ts'
import { historyInput } from './history-input.ts'
import { host } from './host.ts'
import { pages } from './pages.ts'
import { paths } from './paths.ts'
import { sessions } from './sessions.ts'
import { rebases } from './rebases.ts'
import { snapshots } from './snapshots.ts'
import { status } from './status.ts'
import { findIndex } from './find-index.ts'
import { context } from './context.ts'
import { tool as readBlob } from './tools/read_entry.ts'
import { promptCache } from './prompt-cache.ts'
import { systemPrompt } from './system-prompt.ts'
import { slash } from './slash.ts'
import { liveFiles } from './live-file.ts'
import { projectContext } from './project-context.ts'
import { cost } from './cost.ts'
import { stats } from './stats.ts'
import { forms } from '../common/forms.ts'
import { transcript } from '../common/transcript.ts'

let savedHome = paths.state.home,
	home = '',
	id = ''
beforeEach(() => {
	home = mkdtempSync(`${tmpdir()}/hal-rebase-`)
	paths.state.home = home
	paths.init()
	id = sessions.create({ cwd: '/', model: 'fake/m' }).id
})
afterEach(() => {
	findIndex.state.db?.close()
	findIndex.state.db = undefined
	host.reset()
	sessions.closeAll()
	if (savedHome === undefined) paths.state.home = undefined
	else paths.state.home = savedHome
	rmSync(home, { recursive: true, force: true })
})
function seed() {
	history.submit(id, 'oldneedle')
	history.append(id, { type: 'assistant', block: { type: 'text', text: 'oldanswer' } })
	history.append(id, { type: 'round', usage: { cacheRead: 3000 } })
	history.append(id, { type: 'turn_end', status: 'completed', usage: {} })
}

test('apply writes a new generation and keeps the old file; provider input, pages, index and links project edits and drops; undo restores', async () => {
	seed()
	let first = history.file(id)
	let prefix = readFileSync(first)
	findIndex.init()
	await findIndex.catchup(id)
	let applied = rebases.apply(id, { base: 4, drop: [2], edit: [{ n: 1, text: 'newneedle' }] })
	expect(applied.n).toBe(6)
	expect(snapshots.build(id).dropped).toEqual([2])
	expect(history.file(id)).not.toBe(first)
	expect(readFileSync(first).subarray(0, prefix.length)).toEqual(prefix)
	expect(JSON.stringify(await historyInput.messages(id))).toContain('newneedle')
	expect(JSON.stringify(await historyInput.messages(id))).not.toContain('oldanswer')
	expect(pages.page(id).records.map((r) => r.n)).toEqual(expect.arrayContaining([1, 3, 4]))
	expect(snapshots.build(id).state.type).toBe('paused')
	expect(pages.snapshot(id).history[0]).toMatchObject({ blocks: [{ text: 'newneedle' }] })
	expect(await readBlob.run({ id: 'a2' }, { sessionId: id } as any)).toContain('dropped')
	await findIndex.catchup(id)
	let texts = findIndex.state.db!.query('SELECT text FROM docs WHERE sessionId=?').all(id)
	expect(JSON.stringify(texts)).toContain('newneedle')
	expect(JSON.stringify(texts)).not.toContain('oldneedle')
	expect(JSON.stringify(texts)).not.toContain('oldanswer')
	rebases.apply(id, { base: 4, drop: [], edit: [] }, history.readSync(id).at(-1)!.n)
	expect(JSON.stringify(await historyInput.messages(id))).toContain('oldanswer')
	expect(snapshots.build(id).dropped).toBeUndefined()
	expect(pages.page(id).records.map((r) => r.n)).toEqual(expect.arrayContaining([1, 2, 3, 4]))
})

test('stale, running and question-bound plans are refused without appending', () => {
	seed()
	let plan = { base: 4, drop: [2], edit: [] }
	expect(() => rebases.apply(id, { ...plan, base: 3 })).toThrow('stale')
	status.state.states.set(id, { type: 'running', phase: 'tools' })
	expect(() => rebases.apply(id, plan)).toThrow('Pause')
	status.state.states.set(id, { type: 'idle' })
	history.append(id, {
		type: 'question',
		id: 'q',
		form: { text: 'Question', fields: [] },
		from: { command: 'example', args: '' },
	})
	expect(() => rebases.apply(id, { ...plan, base: 5 })).toThrow('question')
	expect(history.readSync(id).at(-1)?.type).toBe('question')
})

test('a rebase marks the next graph point even when context grows', () => {
	seed()
	rebases.apply(id, { base: 4, drop: [2], edit: [] })
	history.append(id, { type: 'round', usage: { input: 4000 } })
	expect(context.points(history.readSync(id)).at(-1)?.cause).toBe('rebase')
})

test('dropping a model state transition independently restores the starting model', () => {
	seed()
	history.append(id, { type: 'command', text: '/model fake/b' })
	history.append(id, { type: 'change', model: 'fake/b', previous: { model: 'fake/m' } })
	sessions.open(id).model = 'fake/b'
	rebases.apply(id, { base: 6, drop: [6], edit: [] })
	expect(sessions.open(id).model).toBe('fake/m')
})

test('rebase restores cwd, qualified model and autoclose without replaying commands; undo restores edited settings', async () => {
	seed()
	history.append(id, { type: 'notice', text: 'Old project instructions', sectionUpdate: true })
	let transition = history.append(id, {
		type: 'change',
		cwd: '/new',
		model: 'openai/gpt-6-sol:max',
		autoclose: true,
		previous: { cwd: '/', model: 'fake/m', autoclose: false },
	})
	let note = history.append(id, { type: 'notice', text: 'New project instructions', sectionUpdate: true })
	Object.assign(sessions.open(id), { cwd: '/new', model: 'openai/gpt-6-sol', effort: 'max', autoclose: true })
	await historyInput.messages(id)
	let base = history.readSync(id).at(-1)!.n!
	let first = history.file(id),
		bytes = readFileSync(first)
	rebases.apply(id, { base, drop: [transition.n!, note.n!], edit: [] })
	expect(sessions.open(id)).toMatchObject({ cwd: '/', model: 'fake/m', autoclose: false })
	expect(sessions.open(id).effort).toBeUndefined()
	expect(readFileSync(first)).toEqual(bytes)
	let text = JSON.stringify(await historyInput.messages(id))
	expect(text).toContain('Old project instructions')
	expect(text).not.toContain('New project instructions')
	expect(history.readSync(id).filter((r) => r.type === 'change')).toHaveLength(0)
	rebases.apply(id, { base, drop: [], edit: [] }, history.readSync(id).at(-1)!.n)
	expect(sessions.open(id)).toMatchObject({ cwd: '/new', model: 'openai/gpt-6-sol', effort: 'max', autoclose: true })
})

test('dropping a cwd transition and its update restores historical project instructions even after disk edits', async () => {
	let a = `${home}/a`,
		b = `${home}/b`,
		file = `${home}/SYSTEM.md`
	mkdirSync(a)
	mkdirSync(b)
	writeFileSync(`${a}/AGENTS.md`, 'Original project A rules')
	writeFileSync(`${b}/AGENTS.md`, 'Project B rules')
	projectContext.decide(a, true)
	projectContext.decide(b, true)
	writeFileSync(
		file,
		'Static instructions\n:: section "Cwd" update="diff"\n$cwd\n::\n:: section "Local instructions" update="diff"\n$agents\n::',
	)
	let original = systemPrompt.file
	systemPrompt.file = () => file
	try {
		id = sessions.create({ cwd: a, model: 'fake/m' }).id
		seed()
		let frozen = promptCache.prepare(id, { cwd: a, model: 'fake/m', now: 1000 }).system
		expect(frozen).toContain('Original project A rules')
		slash.change(id, { cwd: b })
		promptCache.prepare(id, { cwd: b, model: 'fake/m', now: 2000 })
		await historyInput.messages(id)
		let raw = history.readSync(id)
		let transition = raw.findLast((r) => r.type === 'change')!,
			note = raw.findLast((r) => r.type === 'notice' && r.sectionUpdate)!
		expect(note.type === 'notice' && note.text).toContain('Project B rules')
		writeFileSync(`${a}/AGENTS.md`, 'A disk change after the transition')
		rebases.apply(id, { base: raw.at(-1)!.n!, drop: [transition.n!, note.n!], edit: [] })
		expect(sessions.open(id).cwd).toBe(a)
		expect(promptCache.prepare(id, { cwd: a, model: 'fake/m', now: 3000 }).system).toBe(frozen)
		let input = frozen + JSON.stringify(await historyInput.messages(id))
		expect(input).toContain('Original project A rules')
		expect(input).not.toContain('Project B rules')
		expect(input).not.toContain('A disk change after the transition')
		expect(history.readSync(id).filter((r) => r.type === 'notice' && r.sectionUpdate)).toHaveLength(0)
		writeFileSync(`${a}/AGENTS.md`, 'Genuine later source edit')
		promptCache.prepare(id, { cwd: a, model: 'fake/m', now: 4000 })
		expect(JSON.stringify(await historyInput.messages(id))).toContain('Genuine later source edit')
	} finally {
		systemPrompt.file = original
	}
})

test('invalid setting edits fail before pausing or writing; a note-only edit leaves host settings intact', async () => {
	seed()
	let change = history.append(id, { type: 'change', cwd: '/new', previous: { cwd: '/' } })
	let note = history.append(id, { type: 'notice', text: 'Original rules', sectionUpdate: true })
	sessions.open(id).cwd = '/new'
	let base = note.n!,
		bytes = readFileSync(history.file(id))
	expect(() => rebases.apply(id, { base, drop: [], edit: [{ n: change.n!, text: '{cwd: 42}' }] })).toThrow(
		'invalid session setting',
	)
	expect(readFileSync(history.file(id))).toEqual(bytes)
	rebases.apply(id, { base, drop: [], edit: [{ n: note.n!, text: 'User injected instructions' }] })
	expect(sessions.open(id).cwd).toBe('/new')
	expect(JSON.stringify(await historyInput.messages(id))).toContain('User injected instructions')
})

test('committed settings recover after metadata synchronization fails without replaying commands', () => {
	seed()
	let transition = history.append(id, { type: 'change', cwd: '/new', previous: { cwd: '/' } })
	sessions.open(id).cwd = '/new'
	liveFiles.save(sessions.open(id))
	let save = liveFiles.save
	// The generation switch is durable and succeeds; the settings save after it fails.
	liveFiles.save = (data, options) => {
		if (options?.durable) return save(data, options)
		throw new Error('metadata disk full at session.ason')
	}
	try {
		expect(() => rebases.apply(id, { base: transition.n!, drop: [transition.n!], edit: [] })).toThrow(
			/Rebase applied as s\d+; settings synchronization failed[\s\S]*metadata disk full at session.ason/,
		)
	} finally {
		liveFiles.save = save
	}
	expect(history.readSync(id).at(-1)).toMatchObject({ type: 'rebase', contextChanged: true })
	Object.assign(sessions.open(id), { cwd: '/new' })
	liveFiles.save(sessions.open(id))
	sessions.close(id)
	expect(sessions.open(id).cwd).toBe('/')
	expect(history.readSync(id).filter((r) => r.type === 'change')).toHaveLength(0)
})

test('sessions without startingState rebase setting changes from history and recover after sync failure', () => {
	seed()
	let meta = sessions.open(id)
	delete meta.startingState
	// Ancient changes (no previous) plus newer changes (with previous): dropping the latest restores the prior change.
	history.append(id, { type: 'change', model: 'fake/a' })
	let prevModel = history.append(id, { type: 'change', model: 'fake/b', previous: { model: 'fake/a' } })
	let lastModel = history.append(id, { type: 'change', model: 'fake/c', previous: { model: 'fake/b' } })
	let cwdChange = history.append(id, { type: 'change', cwd: '/new', previous: { cwd: '/' } })
	Object.assign(meta, { cwd: '/new', previousCwd: '/', model: 'fake/c' })
	liveFiles.save(meta)

	// Dropping lastModel restores prevModel; dropping cwdChange restores its recorded previous.cwd.
	let base = cwdChange.n!
	rebases.apply(id, { base, drop: [lastModel.n!, cwdChange.n!], edit: [] })
	expect(sessions.open(id)).toMatchObject({ cwd: '/', model: 'fake/b', autoclose: false })
	expect(sessions.open(id).previousCwd).toBeUndefined()
	expect(sessions.open(id).startingState).toBeUndefined()

	// Undo restores the dropped settings cleanly.
	rebases.apply(id, { base, drop: [], edit: [] }, history.readSync(id).at(-1)!.n)
	expect(sessions.open(id)).toMatchObject({ cwd: '/new', previousCwd: '/', model: 'fake/c', autoclose: false })

	// Dropping all model changes including an ancient record without previous still succeeds, keeping current model.
	let allModels = history
		.readSync(id)
		.filter((r) => r.type === 'change' && r.model !== undefined)
		.map((r) => r.n!)
	expect(allModels).toContain(prevModel.n!)
	let base2 = history.readSync(id).at(-1)!.n!
	rebases.apply(id, { base: base2, drop: allModels, edit: [] })
	expect(sessions.open(id)).toMatchObject({ cwd: '/new', previousCwd: '/', model: 'fake/c', autoclose: false })

	// Crash recovery after sync failure uses replacesFile when startingState is absent.
	let save = liveFiles.save
	liveFiles.save = (data, options) => {
		if (options?.durable) return save(data, options)
		throw new Error('metadata disk full at session.ason')
	}
	try {
		let base3 = history.readSync(id).at(-1)!.n!
		expect(() => rebases.apply(id, { base: base3, drop: [cwdChange.n!], edit: [] })).toThrow(
			/settings synchronization failed/,
		)
	} finally {
		liveFiles.save = save
	}
	Object.assign(sessions.open(id), { cwd: '/new', previousCwd: '/' })
	liveFiles.save(sessions.open(id))
	sessions.close(id)
	expect(sessions.open(id).cwd).toBe('/')
	expect(sessions.open(id).previousCwd).toBeUndefined()
})

test('dropped signed blocks are never expanded', async () => {
	history.submit(id, 'go')
	history.append(id, {
		type: 'assistant',
		block: { type: 'thinking', text: 'reason', signatureBlob: 'abcdef123456', provider: 'anthropic' },
	})
	history.append(id, { type: 'assistant', block: { type: 'text', text: 'answer' } })
	history.append(id, { type: 'turn_end', status: 'completed', usage: {} })
	rebases.apply(id, { base: 4, drop: [2], edit: [] })
	expect(JSON.stringify(await historyInput.messages(id))).not.toContain('reason')
})

test('edited tool output survives an omission saved before the rebase', async () => {
	history.submit(id, 'go')
	history.append(id, { type: 'assistant', block: { type: 'tool_call', id: 'call', name: 'bash', input: {} } })
	history.append(id, {
		type: 'user',
		blocks: [{ type: 'tool_result', id: 'call', output: 'long original '.repeat(1000) }],
	})
	history.append(id, { type: 'turn_end', status: 'completed', usage: {} })
	writeFileSync(
		`${paths.sessionDir(id)}/projection.ason`,
		'{boundary:0, checkpoint:0, pressure:-1, omitted:[3], consumed:[2,3]}',
	)
	expect(JSON.stringify(await historyInput.messages(id))).toContain('[pruned')
	rebases.apply(id, { base: 4, drop: [], edit: [{ n: 3, text: 'retained edit' }] })
	expect(JSON.stringify(await historyInput.messages(id))).toContain('retained edit')
	expect(JSON.stringify(await historyInput.messages(id))).not.toContain('[pruned tool output')
})

test('failed rewrite commit keeps original content even when it must pause before committing', async () => {
	seed()
	let start = generations.start
	generations.start = () => {
		throw new Error('disk full at history path')
	}
	try {
		expect(() => rebases.apply(id, { base: 4, drop: [2], edit: [] })).toThrow(
			'Rebase was not applied; the session is paused.\ndisk full at history path',
		)
		expect(history.readSync(id).some((r) => r.type === 'rebase')).toBe(false)
		expect(snapshots.build(id).state.type).toBe('paused')
		expect(JSON.stringify(await historyInput.messages(id))).toContain('oldanswer')
	} finally {
		generations.start = start
	}
})

test('dropping the pause after an unanswered turn question stays paused rather than reopening blocked state', () => {
	history.submit(id, 'ask me')
	history.append(id, {
		type: 'question',
		id: 'q1',
		form: { text: 'Proceed?', fields: [{ type: 'choice', name: 'ok', options: ['yes', 'no'] }] },
	})
	let pause = history.append(id, { type: 'turn_end', status: 'paused', usage: {} })
	expect(forms.open(history.readSync(id))).toBeUndefined()
	rebases.apply(id, { base: pause.n!, drop: [pause.n!], edit: [] })
	expect(forms.open(history.readSync(id))).toBeUndefined()
	expect(snapshots.build(id).state.type).toBe('paused')
})

test('dropping turn_end cards preserves legacy /cost samples, prevents interval merging, and keeps stats consistent on reopen', () => {
	// Legacy turn_end without a preceding round, followed by a round + paused turn_end + legacy completed turn_end.
	history.submit(id, 'one')
	history.append(id, { type: 'assistant', block: { type: 'text', text: 'a' }, model: 'fake/m' })
	let legacyPaused = history.append(id, {
		type: 'turn_end',
		status: 'paused',
		usage: { input: 100, output: 10 },
		context: 100,
	})
	history.append(id, { type: 'continue' })
	history.append(id, { type: 'round', model: 'fake/m', usage: { input: 50, output: 5 } })
	let mixedPaused = history.append(id, {
		type: 'turn_end',
		status: 'paused',
		usage: { input: 50, output: 5 },
		context: 150,
	})
	history.append(id, { type: 'continue' })
	history.append(id, {
		type: 'turn_end',
		status: 'completed',
		usage: { input: 200, output: 20 },
		context: 350,
	})
	history.submit(id, 'two')
	let finalErr = history.append(id, {
		type: 'turn_end',
		status: 'error',
		error: 'failed',
		usage: {},
		context: 999,
	})
	stats.state.context.set(id, 999)
	let beforeCost = cost.totals([id])
	expect(beforeCost[0]!.usage).toEqual({ input: 350, output: 35, cacheRead: 0, cacheWrite: 0 })

	// Drop both paused ends and the final error end (plus prompt 'two').
	let promptTwo = history.readSync(id).findLast((r) => r.type === 'user')!
	let base = finalErr.n!
	rebases.apply(id, { base, drop: [legacyPaused.n!, mixedPaused.n!, promptTwo.n!, finalErr.n!], edit: [] })
	expect(cost.totals([id])[0]!.usage).toEqual({ input: 350, output: 35, cacheRead: 0, cacheWrite: 0 })
	// Live stats cache cleared so rewrite and reopen agree on context (350, not stale 999).
	expect(stats.of(id).context).toBe(350)
	sessions.close(id)
	stats.state.context.clear()
	expect(stats.of(id).context).toBe(350)
	expect(snapshots.build(id).stats?.context).toBe(350)

	// Undo restores the original generation without double-counting cost.
	rebases.apply(id, { base, drop: [], edit: [] }, history.readSync(id).at(-1)!.n)
	expect(cost.totals([id])[0]!.usage).toEqual({ input: 350, output: 35, cacheRead: 0, cacheWrite: 0 })
	expect(stats.of(id).context).toBe(999)
})

test('hiding a non-quiet rebase divider removes it from the transcript while keeping undo metadata intact', () => {
	seed()
	let first = rebases.apply(id, { base: 4, drop: [2], edit: [] })
	let before = transcript.fromSnapshot(snapshots.build(id))
	expect(before.items.some((item) => item.type === 'divider' && item.key === String(first.n))).toBe(true)
	let base = history.readSync(id).at(-1)!.n!
	rebases.apply(id, { base, drop: [first.n!], edit: [] })
	let after = transcript.fromSnapshot(snapshots.build(id))
	expect(after.items.some((item) => item.type === 'divider' && item.key === String(first.n))).toBe(false)
	let stored = history.readSync(id).find((r) => r.n === first.n)
	expect(stored).toMatchObject({ type: 'rebase', base: 4, drop: [2], hidden: true })
	// Undo the hide: the original divider returns.
	rebases.apply(id, { base, drop: [], edit: [] }, history.readSync(id).at(-1)!.n)
	let restored = transcript.fromSnapshot(snapshots.build(id))
	expect(restored.items.some((item) => item.type === 'divider' && item.key === String(first.n))).toBe(true)
})
