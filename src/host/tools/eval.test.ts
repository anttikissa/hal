import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { useHost } from '../host-fixture.test.ts'
import { sessions } from '../sessions.ts'
import { tools } from '../tools.ts'
import { tool } from './eval.ts'

useHost()

let dir = ''
let sid = ''
const ctx = (signal = new AbortController().signal, cwd = dir || process.cwd(), onOutput?: (c: string) => void) => ({
	cwd,
	sessionId: sid,
	signal,
	onOutput,
})

beforeEach(() => {
	dir = mkdtempSync(`${tmpdir()}/hal-eval-`)
	sid = sessions.create({ cwd: dir }).id
})

afterEach(() => {
	rmSync(dir, { recursive: true, force: true })
})

// Invariant (task v99): EVAL code never blocks the host's event loop.
test('busy EVAL code leaves host timers running', async () => {
	let prev = performance.now()
	let maxGap = 0
	let timer = setInterval(() => {
		maxGap = Math.max(maxGap, performance.now() - prev)
		prev = performance.now()
	}, 5)
	let out = await tool.run({ code: 'Bun.sleepSync(500); return 42' }, ctx())
	clearInterval(timer)
	expect(out).toBe('42')
	expect(maxGap).toBeLessThan(200)
})

test('tool() rejects with the error, host() runs in the host, abort kills', async () => {
	let code = `let e = await tool('NO_SUCH_TOOL').catch(e => 'caught')
return [e, await host((n) => n + typeof Bun.sleepSync, 1)]`
	let r1 = await tool.run({ code }, ctx())
	let r2 = await tool.run({ code }, ctx())
	expect(typeof r1 === 'string' ? r1 : r1.text).toContain('caught')
	expect(typeof r2 === 'string' ? r2 : r2.text).toContain('1function')
	let abort = new AbortController()
	let run = tool.run({ code: 'while (true) {}' }, ctx(abort.signal))
	setTimeout(() => abort.abort(), 100)
	await expect(run).rejects.toThrow('EVAL aborted')
})

test('codemode SDK runs write/read/edit/grep/bash, aliases, namespaces, streams progress, builds presentation, and skips intermediate bash cap', async () => {
	let streamed: string[] = []
	let code = `
await write('a.txt', 'hello\\nworld\\n')
await functions.edit('a.txt', 'world', 'hal')
let text = await tools.read('a.txt')
let hit = await search('hal', { in: 'a.txt' })
let big = await shell('seq 1 250')
let bad = await bash('echo boom; exit 2')
return { hasHal: text.includes('hal'), hit: hit.includes('a.txt'), lines: big.trim().split('\\n').length, first: big.split('\\n')[0], bad: bad.trim() }
`
	let res = await tools.run(
		{ type: 'tool_call', id: 'c1', name: 'eval', input: { code, description: 'test sdk' } },
		ctx(undefined, dir, (chunk) => streamed.push(chunk)),
	)
	expect(res.isError).toBeUndefined()
	expect(res.output).toContain('hasHal: true')
	expect(res.output).toContain('hit: true')
	expect(res.output).toContain('lines: 250')
	expect(res.output).toContain('first: "1"')
	expect(res.output).toContain('[exit 2]')
	expect(readFileSync(`${dir}/a.txt`, 'utf8')).toBe('hello\nhal\n')
	expect(streamed.join('')).toContain('> edit a.txt')
	expect(streamed.join('')).toContain('> bash seq 1 250')
	expect(res.presentation?.title).toBe('eval test sdk (6 calls)')
	// Order: code -> sub-calls -> diffs -> output
	expect(res.presentation?.blocks[0]?.kind).toBe('code')
	expect(res.presentation?.blocks[1]?.kind).toBe('text')
	expect(res.presentation?.blocks.some((b) => b.kind === 'diff')).toBe(true)
	expect(res.presentation?.blocks.at(-1)?.kind).toBe('text')
})

test('codemode gives teaching errors, summarizes completed calls on mid-script error, awaits unawaited calls, and enforces approval', async () => {
	// Unknown method on functions.* teaches closest real tool.
	let unknown = await tools.run(
		{ type: 'tool_call', id: 'c2', name: 'eval', input: { code: `return await functions.bas('echo hi')` } },
		ctx(),
	)
	expect(unknown.isError).toBe(true)
	expect(unknown.output).toContain('functions.bas() is not a tool')
	expect(unknown.output).toContain('bash(')
	expect(unknown.output).toContain('Available:')

	// Mid-script failure reports what already ran and keeps diffs on the card.
	let mid = await tools.run(
		{
			type: 'tool_call',
			id: 'c3',
			name: 'eval',
			input: { code: `await write('ok.txt', 'v1\\n'); await edit('ok.txt', 'missing', 'v2')` },
		},
		ctx(),
	)
	expect(mid.isError).toBe(true)
	expect(mid.output).toContain('1 sub-call already completed before error')
	expect(mid.output).toContain('> edit ok.txt')
	expect(mid.output).toContain('× edit ok.txt')
	expect(mid.presentation?.blocks.some((b) => b.kind === 'diff')).toBe(true)

	// Unawaited tool call at script end is awaited with a note instead of dropped.
	let unawaited = await tools.run(
		{ type: 'tool_call', id: 'c4', name: 'eval', input: { code: `write('late.txt', 'saved\\n'); return 'done'` } },
		ctx(),
	)
	expect(unawaited.isError).toBeUndefined()
	expect(unawaited.output).toContain('awaited 1 unawaited tool call')
	expect(readFileSync(`${dir}/late.txt`, 'utf8')).toBe('saved\n')

	// Approval-gated command inside eval is refused cleanly.
	let gated = await tools.run(
		{ type: 'tool_call', id: 'c5', name: 'eval', input: { code: `await bash('rm -rf /etc/no-such-dir')` } },
		ctx(),
	)
	expect(gated.isError).toBe(true)
	expect(gated.output).toContain('needs approval')
})
