import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import type { Message, StreamEvent } from '../common/blocks.ts'
import { history } from './history.ts'
import { historyInput } from './history-input.ts'
import { sessions } from './sessions.ts'
import { pruning } from './pruning.ts'
import { tools } from './tools.ts'
import { anthropic } from './anthropic.ts'
import { paths } from './paths.ts'

let home = ''
let priorHome = paths.state.home
const oldPressure = pruning.pressureTokens
const oldByteBudget = { ...pruning.byteBudget }
beforeEach(() => {
	home = mkdtempSync(`${tmpdir()}/hal-pruning-`)
	paths.state.home = home
})
afterEach(() => {
	sessions.closeAll()
	history.state.running.clear()
	pruning.pressureTokens = oldPressure
	pruning.byteBudget = { ...oldByteBudget }
	if (priorHome === undefined) paths.state.home = undefined
	else paths.state.home = priorHome
	rmSync(home, { recursive: true, force: true })
})
async function round(id: string, events: StreamEvent[]) {
	async function* stream() {
		yield* events
	}
	for await (let _event of history.record(id, 'anthropic', stream())) {
		/* drain */
	}
}
const providerBytes = (messages: Message[]) =>
	anthropic.toMessages({ model: 'test', messages }).map((m) => JSON.stringify(m))

test('provider prefix is byte-identical through many rounds, turns, retries and reopen; only checkpoints rewrite it', async () => {
	pruning.pressureTokens = Infinity
	let id = sessions.create({ cwd: home, model: 'anthropic/test' }).id
	let frozen: string[] = []
	let boundaries = 0
	for (let turn = 0; turn < 26; turn++) {
		history.submit(id, `instructions ${turn}`)
		let initial = await historyInput.messages(id)
		let bytes = providerBytes(initial)
		if (turn > 0 && turn % 8 === 0) {
			expect(bytes.join('')).not.toContain(`payload ${turn - 8}/0 `)
			boundaries++
		} else expect(bytes.slice(0, frozen.length)).toEqual(frozen)
		// Freeze complete messages, not the newest tail whose blocks can append.
		frozen = bytes.slice(0, -1)
		for (let toolRound = 0; toolRound < 2; toolRound++) {
			let call = `${turn}/${toolRound}`
			let input = { command: `printf '${call}'`, path: 'src/file.ts', long: 'a'.repeat(2000) }
			await round(id, [
				{ type: 'thinking', text: 'signed thought' },
				{ type: 'signature', value: 'signature' },
				{ type: 'tool_call', id: call, name: 'bash', input },
				{ type: 'done', reason: 'tool_use' },
			])
			history.results(id, [{ type: 'tool_result', id: call, output: `payload ${call} ` + 'x'.repeat(5000) }])
			let messages = await historyInput.messages(id)
			let fresh = messages.at(-1)!.blocks.find((b) => b.type === 'tool_result')
			expect(fresh?.type === 'tool_result' && fresh.output).toContain(`payload ${call} `)
			expect(providerBytes(messages).slice(0, frozen.length)).toEqual(frozen)
			expect(await historyInput.messages(id)).toEqual(messages) // unchanged-history retry
		}
		await round(id, [
			{ type: 'text', text: 'answer' },
			{ type: 'done', reason: 'end' },
		])
		history.end(id, { type: 'done', reason: 'end' })
		// The new completed checkpoint is an allowed boundary.
		let messages = await historyInput.messages(id)
		let calls = messages.flatMap((m) => m.blocks as unknown[]).filter((b: any) => b.type === 'tool_call') as any[]
		expect(calls[0].input.cmd).toContain(`command: "printf '0/0'"`)
		expect(calls[0].input.cmd).toContain("path: 'src/file.ts'")
		if (turn >= 7)
			expect(calls[0].input.cmd).toContain(
				`${'a'.repeat(200)}\\n[pruned argument: 1800 more characters; read_entry id=`,
			)
		frozen = providerBytes(messages).slice(0, -1)
		history.state.cache.clear()
		expect(providerBytes(await historyInput.messages(id))).toEqual(providerBytes(messages))
	}
	expect(boundaries).toBe(3)
	expect(readFileSync(history.file(id), 'utf8')).not.toContain('payload 0/0 ')
	expect(JSON.stringify(history.readSync(id))).toContain('payload 0/0 ')
})

test('pressure omits only consumed work durably; original/capped recovery and copied-marker safety', async () => {
	let id = sessions.create({ cwd: home, model: 'anthropic/test' }).id
	let ctx = { cwd: home, sessionId: id, signal: new AbortController().signal }
	history.submit(id, 'keep my instructions')
	await round(id, [
		{ type: 'tool_call', id: 'a', name: 'bash', input: { command: 'echo safe' } },
		{ type: 'done', reason: 'tool_use' },
	])
	let whole = 'first\n' + 'retained whole output\n'.repeat(4000)
	let capped = tools.cap(whole, id)
	let result = history.results(id, [{ type: 'tool_result', id: 'a', output: capped }])!
	pruning.pressureTokens = 1
	let protectedInput = await historyInput.messages(id)
	expect(JSON.stringify(protectedInput)).toContain('whole output in blob')
	await round(id, [{ type: 'error', message: 'failed request' }])
	expect(await historyInput.messages(id)).toEqual(protectedInput)
	await round(id, [
		{ type: 'text', text: 'read it' },
		{ type: 'done', reason: 'end' },
	])
	let pruned = await historyInput.messages(id)
	let marker = pruned.flatMap((m) => m.blocks as unknown[]).find((b: any) => b.type === 'tool_result') as any
	expect(marker.output).toContain('[pruned tool output;')
	let blob = /id=([^\]]+)/.exec(marker.output)![1]
	let recovered = await tools.run(
		{ type: 'tool_call', id: 'r', name: 'read_entry', input: { id: blob, limit: 2 } },
		ctx,
	)
	expect(recovered.output).toContain('first\nretained whole output\n')
	let original = await tools.run(
		{ type: 'tool_call', id: 'r2', name: 'read_entry', input: { id: `${id}/${result.n}` } },
		ctx,
	)
	expect(original.output).toContain('first\nretained whole output\n')
	let tail = await tools.run(
		{ type: 'tool_call', id: 'r3', name: 'read_entry', input: { id: `${id}/${result.n}`, charOffset: 5001 } },
		ctx,
	)
	expect(tail.output).toStartWith(whole.slice(5000, 5100))
	let rejected = await tools.run(
		{
			type: 'tool_call',
			id: 'bad',
			name: 'bash',
			input: { command: `printf '%s' '${marker.output}' > should-not-exist` },
		},
		ctx,
	)
	expect(rejected.isError).toBe(true)
	expect(rejected.output).toContain('actual value')
	expect(existsSync(`${home}/should-not-exist`)).toBe(false)
	// Still over pressure: newly consumed results cannot slide this boundary.
	await round(id, [
		{ type: 'tool_call', id: 'b', name: 'read_entry', input: { id: blob } },
		{ type: 'done', reason: 'tool_use' },
	])
	history.results(id, [{ type: 'tool_result', id: 'b', output: 'fresh recovery '.repeat(1000) }])
	let fresh = await historyInput.messages(id)
	await round(id, [
		{ type: 'text', text: 'consumed' },
		{ type: 'done', reason: 'end' },
	])
	expect(JSON.stringify(await historyInput.messages(id))).toContain('fresh recovery ')
	expect(providerBytes(await historyInput.messages(id)).slice(0, providerBytes(fresh).length - 1)).toEqual(
		providerBytes(fresh).slice(0, -1),
	)
})

test('image estimates follow pixels measured on Opus 5.5 and gpt-6.1, not file bytes', () => {
	// [width, height, count_tokens result]; the capped screenshot errs high.
	for (let [w, h, real] of [
		[1568, 997, 2019],
		[1000, 636, 831],
		[1500, 1500, 2919],
		[2000, 2000, 4764],
		[8000, 500, 555],
	])
		expect(pruning.imageTokens(w!, h!)).toBe(real!)
	expect(pruning.imageTokens(3104, 1974)).toBeGreaterThanOrEqual(4733)
	// [width, height, gpt-6.1-sol usage.input_tokens minus a text-only request]
	for (let [w, h, real] of [
		[3104, 1974, 7217],
		[1000, 636, 769],
		[500, 318, 193],
		[768, 1366, 1239],
		[3000, 1000, 3610],
		[10000, 1000, 12020],
	])
		expect(pruning.imageTokens(w!, h!, 'openai/gpt-6.1-sol')).toBe(real!)
	let messages: Message[] = [
		{ role: 'user', blocks: [{ type: 'image', blob: 'missing', mediaType: 'image/png', bytes: 5_000_000 }] },
	]
	let unreadable = pruning.estimate('none', messages)
	expect(unreadable).toBeGreaterThan(pruning.maxImageTokens)
	expect(unreadable).toBeLessThan(pruning.pressureTokens / 10)
})

test('byte budget prunes consumed images even below token pressure and can fire again in the same checkpoint', async () => {
	let id = sessions.create({ cwd: home, model: 'anthropic/test' }).id
	pruning.pressureTokens = Infinity
	pruning.byteBudget.anthropic = 10_000
	history.submit(id, 'inspect images')

	// Two rounds within one turn (checkpoint stays 0), each adding an image over the byte cap.
	for (let i = 0; i < 2; i++) {
		await round(id, [
			{ type: 'tool_call', id: `c${i}`, name: 'read', input: { path: `img${i}.png` } },
			{ type: 'done', reason: 'tool_use' },
		])
		history.results(id, [
			{
				type: 'tool_result',
				id: `c${i}`,
				output: '',
				image: { type: 'image', blob: `img${i}`, mediaType: 'image/png', bytes: 9_000 },
			},
		])
		// Unconsumed image stays protected before the provider reads it.
		let before = await historyInput.messages(id, { model: 'anthropic/test' })
		expect(JSON.stringify(before)).toContain(`"blob":"img${i}"`)
		await round(id, [
			{ type: 'text', text: `saw ${i}` },
			{ type: 'done', reason: 'end' },
		])
		// Once consumed, exceeding the byte budget prunes it durably (even when short output made marker text longer).
		let after = await historyInput.messages(id, { model: 'anthropic/test' })
		expect(JSON.stringify(after)).not.toContain(`"blob":"img${i}"`)
		expect(JSON.stringify(after)).toContain('[pruned image;')
	}
})
