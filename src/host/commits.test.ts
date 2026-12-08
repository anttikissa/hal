import { expect, test } from 'bun:test'
import { commits, type CommitWatch } from './commits.ts'

// Task pdw: a Session trailer is confirmed by the claimed session's own
// watched calls. Commit at unix second 1000.
const watch = (
	sessionId: string,
	start: number,
	opts: { end?: number; command?: string; output?: string } = {},
): CommitWatch => ({
	sessionId,
	cwd: '/tmp/repo',
	log: '/tmp/repo/.git/logs/HEAD',
	size: 0,
	start: start * 1000,
	...(opts.end !== undefined && { end: opts.end * 1000 }),
	...(opts.command !== undefined && { command: opts.command }),
	...(opts.output !== undefined && { output: opts.output }),
})

test('a trailer is confirmed by a running commit watch or printed hash; else it waits or fails', () => {
	// A quiet commit (no hash printed): the running watch's command says commit.
	expect(commits.check([watch('s1', 999, { command: 'git commit -q -F msg' })], 's1', 'abc1234', 1000)).toBe('yes')
	// A watch spanning the commit second (e.g. git commit && git push).
	expect(
		commits.check([watch('s1', 996, { end: 1003, command: 'git commit -qm msg && git push' })], 's1', 'abc1234', 1000),
	).toBe('yes')
	expect(
		commits.check(
			[watch('s1', 996, { end: 1003, command: 'scripts/ship', output: '[main abc1234] Fix' })],
			's1',
			'abc1234',
			1000,
		),
	).toBe('yes')
	// A wrong trailer: the claimed session ran something else or nothing at all.
	expect(commits.check([watch('s1', 990, { end: 1005, command: './test', output: 'ok' })], 's1', 'abc1234', 1000)).toBe(
		'no',
	)
	expect(commits.check([watch('s2', 999, { command: 'git commit -q' })], 's1', 'abc1234', 1000)).toBe('no')
	expect(commits.check([], 's1', 'abc1234', 1000)).toBe('no')
	// An active watch without "commit" waits until it finishes and may print the hash.
	expect(commits.check([watch('s1', 995, { command: 'scripts/ship' })], 's1', 'abc1234', 1000)).toBe('wait')
	expect(
		commits.check(
			[watch('s1', 995, { end: 1003, command: 'scripts/ship', output: '[main abc1234] Fix' })],
			's1',
			'abc1234',
			1000,
		),
	).toBe('yes')
	// Calls ending before or starting after the commit second do not confirm it.
	expect(
		commits.check([watch('s1', 900, { end: 950, command: 'git commit', output: 'abc1234' })], 's1', 'abc1234', 1000),
	).toBe('no')
	expect(
		commits.check([watch('s1', 1001, { end: 1002, command: 'git commit -qm later' })], 's1', 'abc1234', 1000),
	).toBe('no')
})

test('verify waits on an active watch and resolves when commits.end finishes it', () => {
	let warned: string[] = []
	let origWarn = commits.warn
	commits.warn = (id, short) => warned.push(`${id}:${short}`)
	try {
		// Active non-commit watch that prints the hash when it ends: confirms, no warning.
		let ok = watch('v1', 999, { command: 'scripts/ship' })
		commits.state.active.add(ok)
		commits.verify('v1', 'aaa1111', 'Ship', 1000)
		expect(warned).toEqual([])
		expect(commits.state.pending.size).toBe(1)
		ok.output = '[main aaa1111] Ship'
		ok.end = 1002_000
		commits.end(ok)
		expect(warned).toEqual([])
		expect(commits.state.pending.size).toBe(0)

		// Active non-commit watch that ends without printing the hash: warns once done.
		let bad = watch('v2', 999, { command: './test' })
		commits.state.active.add(bad)
		commits.verify('v2', 'bbb2222', 'Other', 1000)
		expect(warned).toEqual([])
		bad.output = 'passed'
		bad.end = 1002_000
		commits.end(bad)
		expect(warned).toEqual(['v2:bbb2222'])
		expect(commits.state.pending.size).toBe(0)
	} finally {
		commits.warn = origWarn
		commits.state.active.clear()
		commits.state.recent = []
		commits.state.pending.clear()
	}
})
