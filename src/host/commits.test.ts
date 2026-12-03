import { expect, test } from 'bun:test'
import type { HistoryRecord } from '../common/replay.ts'
import { commits } from './commits.ts'

// Task pdw: a Session trailer is confirmed by the claimed session's own
// calls. Commit at unix second 1000; records are that session's history.
const at = (s: number) => new Date(s * 1000).toISOString()
const call = (id: string, command: string, s: number) =>
	({
		type: 'assistant',
		block: { type: 'tool_call', id, name: 'bash', input: { command } },
		ts: at(s),
		n: 0,
	}) as unknown as HistoryRecord
const result = (id: string, output: string, s: number) =>
	({ type: 'user', blocks: [{ type: 'tool_result', id, output }], ts: at(s), n: 0 }) as unknown as HistoryRecord

test('a trailer is confirmed by a running commit command or a printed hash; else it warns once results are in', () => {
	// A quiet commit (no hash printed): the running call's command says commit.
	expect(commits.check([call('a', 'git commit -q -F msg', 999)], 'abc1234', 1000)).toBe('yes')
	// A wrong trailer: the claimed session ran something else then.
	expect(commits.check([call('a', './test', 990), result('a', 'ok', 1005)], 'abc1234', 1000)).toBe('no')
	expect(commits.check([], 'abc1234', 1000)).toBe('no')
	// A call still running then: wait for its result, which may print the hash.
	let running = [call('a', 'scripts/ship', 995)]
	expect(commits.check(running, 'abc1234', 1000)).toBe('wait')
	expect(commits.check([...running, result('a', '[main abc1234] Fix', 1003)], 'abc1234', 1000)).toBe('yes')
	// Output from before the commit does not count; a call that ended before it was not running.
	expect(commits.check([call('a', 'git commit', 900), result('a', 'abc1234', 950)], 'abc1234', 1000)).toBe('no')

	// Hosted shell tools (agy run_command): ts is the call's start; it ran for ms.
	const hosted = (command: string, output: string, s: number, ms?: number) =>
		({
			type: 'assistant',
			block: { type: 'hosted_tool', id: 'h1', name: 'run_command', input: { CommandLine: command }, output, ms },
			ts: at(s),
			n: 0,
		}) as unknown as HistoryRecord
	expect(commits.check([hosted('git commit -qm msg', '', 1000)], 'abc1234', 1000)).toBe('yes')
	expect(commits.check([hosted('scripts/ship', '[main abc1234] Fix', 1002)], 'abc1234', 1000)).toBe('yes')
	expect(commits.check([hosted('./test', 'ok', 1002)], 'abc1234', 1000)).toBe('no')
	expect(commits.check([hosted('git commit -qm old', 'abc1234', 950)], 'abc1234', 1000)).toBe('no')
	// A call that started before the commit and ended after it made it.
	expect(
		commits.check([hosted('git commit -qm msg && git push', '[main abc1234] Fix', 996, 6600)], 'abc1234', 1000),
	).toBe('yes')
	expect(commits.check([hosted('git commit -qm msg', '', 996, 6600)], 'abc1234', 1000)).toBe('yes')
	expect(commits.check([hosted('git commit -qm later', '', 1001, 500)], 'abc1234', 1000)).toBe('no')
})
