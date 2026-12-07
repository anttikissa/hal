// Tests agy model syncing on resume, catalog preservation against degraded
// backend model lists, and discarding poisoned processes on set_model errors.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { ason } from '../common/ason.ts'
import type { Message, StreamEvent } from '../common/blocks.ts'
import { agy } from './agy.ts'
import { agyAccounts } from './agy-accounts.ts'
import { agyModels } from './agy-models.ts'
import { auth } from './auth.ts'
import { paths } from './paths.ts'
import { provider } from './provider.ts'
import { provider as agyProvider } from './providers/agy.ts'
import { sessions } from './sessions.ts'

let home = ''
let priorHome = paths.state.home
const origCmd = agy.command
let hadAgy = false
let origAgy: typeof provider.state.providers.agy

beforeEach(() => {
	home = mkdtempSync(`${tmpdir()}/hal-agy-models-`)
	paths.state.home = home
	hadAgy = Object.hasOwn(provider.state.providers, 'agy')
	origAgy = provider.state.providers.agy
	provider.state.providers.agy = agyProvider
	agyAccounts.state.chosen.clear()
	agyAccounts.state.picked.clear()
	agyModels.state.catalog.clear()
	agyModels.state.offered = []
})

afterEach(() => {
	agy.stopAll()
	agy.command = origCmd
	auth.close()
	sessions.closeAll()
	agyAccounts.state.chosen.clear()
	agyAccounts.state.picked.clear()
	agyModels.state.catalog.clear()
	agyModels.state.offered = []
	if (hadAgy) provider.state.providers.agy = origAgy!
	else delete provider.state.providers.agy
	if (priorHome === undefined) paths.state.home = undefined
	else paths.state.home = priorHome
	rmSync(home, { recursive: true, force: true })
})

test('agy stops a process whose set_model fails, keeps full catalog, and skips set_model on matching resume', async () => {
	let geminiDir = `${home}/state/agy/acct/gemini`
	mkdirSync(`${geminiDir}/antigravity-cli/log`, { recursive: true })
	mkdirSync(`${home}/secrets`, { recursive: true })
	writeFileSync(paths.authFile(), ason.stringify({ agy: { geminiDir, email: 'u@example.com' } }) + '\n')

	let rpcLog = `${home}/rpc-model.jsonl`
	let spawnsFile = `${home}/spawns.txt`
	let fakeAgy = `${home}/fake-agy-model.ts`
	writeFileSync(
		fakeAgy,
		`import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'fs'
const log = ${JSON.stringify(rpcLog)}
const spawnsFile = ${JSON.stringify(spawnsFile)}
const spawnNum = (existsSync(spawnsFile) ? Number(readFileSync(spawnsFile, 'utf8')) : 0) + 1
writeFileSync(spawnsFile, String(spawnNum))
const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
const fullModels = [
	{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
	{ modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
]
const degradedModels = [{ modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' }]
let sid = 'acp-m1'
const dec = new TextDecoder()
let buf = ''
for await (let chunk of Bun.stdin.stream()) {
	buf += dec.decode(chunk, { stream: true })
	let lines = buf.split('\\n')
	buf = lines.pop()!
	for (let line of lines) {
		if (!line.trim()) continue
		let m = JSON.parse(line)
		appendFileSync(log, JSON.stringify({ spawn: spawnNum, method: m.method, params: m.params }) + '\\n')
		if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1 } })
		else if (m.method === 'session/new') {
			send({ id: m.id, result: { sessionId: sid, models: { currentModelId: 'gemini-4-neon-high', availableModels: fullModels } } })
		} else if (m.method === 'session/resume') {
			sid = m.params.sessionId
			if (spawnNum === 2) {
				// Simulate transient degraded backend returning only Hydrogen.
				send({ id: m.id, result: { models: { currentModelId: 'gemini-4-hydrogen-high', availableModels: degradedModels } } })
			} else {
				send({
					id: m.id,
					result: {
						models: { currentModelId: 'gemini-4-neon-high', availableModels: fullModels },
						configOptions: [{ id: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] }],
					},
				})
			}
		} else if (m.method === 'session/set_model') {
			if (spawnNum === 2) send({ id: m.id, error: { code: -32602, message: 'Unknown model ID: ' + m.params.modelId } })
			else send({ id: m.id, result: {} })
		} else if (m.method === 'session/prompt') {
			send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
			send({ id: m.id, result: { stopReason: 'end_turn' } })
		}
	}
}
`,
	)
	agy.command = () => [process.execPath, fakeAgy]
	let id = sessions.create({ cwd: home, model: 'agy/gemini-4-neon' }).id
	let run = async (messages: Message[]) => {
		let events: StreamEvent[] = []
		for await (let e of provider.stream('agy/gemini-4-neon', { sessionId: id, messages })) events.push(e)
		return events
	}
	let u1: Message = { role: 'user', blocks: [{ type: 'text', text: 'one' }] }
	let a1: Message = { role: 'assistant', blocks: [{ type: 'text', text: 'ok' }] }
	let u2: Message = { role: 'user', blocks: [{ type: 'text', text: 'two' }] }

	// Spawn 1: establishes full catalog and saved session.
	let e1 = await run([u1])
	expect(e1.some((e) => e.type === 'done')).toBe(true)
	agy.stop(id)

	// Spawn 2: resume gets degraded 1-model list -> set_model fails -> agent must be discarded, full catalog kept.
	let e2 = await run([u1, a1, u2])
	expect(e2.find((e) => e.type === 'error')).toMatchObject({
		message: expect.stringContaining('Unknown model ID: gemini-4-neon-high'),
	})
	expect(agy.state.agents.has(id)).toBe(false)
	expect(agyModels.state.offered).toEqual(['gemini-4-neon-high', 'gemini-4-hydrogen-high'])

	// Spawn 3 (retry): spawns fresh process, resumes on gemini-4-neon-high, skips redundant set_model, succeeds.
	let e3 = await run([u1, a1, u2])
	expect(e3.some((e) => e.type === 'done')).toBe(true)
	expect(agy.state.agents.get(id)?.thoughtLevels).toEqual(['low', 'high'])

	let calls = readFileSync(rpcLog, 'utf8')
		.trim()
		.split('\n')
		.map((l) => JSON.parse(l))
	expect(calls.filter((c) => c.spawn === 3 && c.method === 'session/set_model')).toHaveLength(0)
	expect(calls.filter((c) => c.spawn === 3 && c.method === 'session/prompt')).toHaveLength(1)
})
