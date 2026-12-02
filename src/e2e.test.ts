// End to end: real ./run processes on a temp home with fake credentials,
// talking to a fake Anthropic server. The home's local.ts stands a pipe
// in for the tty (stdin in, frames out) and points anthropic at the fake,
// so neither the real auth.ason nor the real API is touched.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { ason } from './common/ason.ts'

type Proc = { sub: Bun.Subprocess<'pipe', 'pipe', 'pipe'>; out: string; exit?: number }

let home = ''
let procs: Proc[] = []
let server: ReturnType<typeof Bun.serve>
// Every request's messages, and the held slow replies' releases.
let requests: any[][] = []
let aborted = 0
let holds: (() => void)[] = []

// Real streams recorded by scripts/record-anthropic.ts; the fake swaps
// in only the reply text and the tool command.
const enc = new TextEncoder()
const recorded = (name: string) =>
	readFileSync(`${import.meta.dir}/fixtures/anthropic-${name}.sse`, 'utf8').split(/(?<=\n\n)/)
const textEvents = recorded('text')
const toolEvents = recorded('tool')
const data = (raw: string) => JSON.parse(raw.slice(raw.indexOf('data: ') + 6))
const isDelta = (raw: string, kind: string) =>
	raw.startsWith('event: content_block_delta') && data(raw).delta.type === kind
const withDelta = (raw: string, delta: object) => {
	let e = data(raw)
	return `event: ${e.type}\ndata: ${JSON.stringify({ ...e, delta: { ...e.delta, ...delta } })}\n\n`
}
const at = textEvents.findIndex((e) => isDelta(e, 'text_delta'))
const textHead = textEvents.slice(0, at)
const textDelta = (text: string) => withDelta(textEvents[at]!, { text })
const textTail = textEvents.slice(at + 1)

const sse = (events: string[]) =>
	new Response(
		new ReadableStream<Uint8Array>({
			start(c) {
				for (let e of events) c.enqueue(enc.encode(e))
				c.close()
			},
		}),
		{ headers: { 'content-type': 'text/event-stream' } },
	)
const textReply = (text: string) => sse([...textHead, textDelta(text), ...textTail])

// "bash <command>" asks for the bash tool, its input split over as many
// deltas as the recording; a tool result is answered with SAW(<its
// first line>).
function bashUse(command: string): string[] {
	let json = JSON.stringify({ cmd: `BASH ${JSON.stringify(command)}` })
	let n = toolEvents.filter((e) => isDelta(e, 'input_json_delta') && data(e).delta.partial_json).length
	let size = Math.ceil(json.length / n)
	let k = 0
	return toolEvents.map((e) =>
		isDelta(e, 'input_json_delta') && data(e).delta.partial_json
			? withDelta(e, { partial_json: json.slice(size * k, size * ++k) })
			: e,
	)
}

// A prompt's own text, without the [HH:MM] line and host notes that
// replay puts in front of it.
const bare = (text: string) => text.replace(/^\[[\d -]+:\d\d[^\]\n]*\]\n/, '')

// Answers "<prompt>" with "ECHO(<prompt>)". A prompt starting with
// "hold" streams PART1, then waits for release() to send PART2 and
// finish, or for the client to abort.
function reply(req: Request, body: any): Response {
	let messages = body.messages
	requests.push(messages)
	let lastBlock = messages
		.flatMap((m: any) => (m.role === 'user' ? m.content : []))
		.findLast((b: any) => b.type !== 'text' || !b.text.startsWith('<hal-note>'))
	if (lastBlock.type === 'tool_result') return textReply(`SAW(${String(lastBlock.content).split('\n')[0]})`)
	let assistant = messages.findLastIndex((m: any) => m.role === 'assistant')
	if (
		assistant > messages.findLastIndex((m: any) => m.content.includes(lastBlock)) &&
		messages[assistant].content.some((b: any) => b.type === 'text' && b.text === 'PART1')
	)
		return textReply(continued)
	let prompt: string = bare(lastBlock.text)
	if (prompt.startsWith('bash ')) return sse(bashUse(prompt.slice(5)))
	if (!prompt.startsWith('hold')) return textReply(`ECHO(${prompt})`)
	let stream = new ReadableStream<Uint8Array>({
		start(c) {
			for (let e of [...textHead, textDelta('PART1')]) c.enqueue(enc.encode(e))
			req.signal.addEventListener('abort', () => aborted++)
			holds.push(() => {
				for (let e of [textDelta(' PART2'), ...textTail]) c.enqueue(enc.encode(e))
				c.close()
			})
		},
	})
	return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
}

beforeEach(() => {
	requests = []
	aborted = 0
	holds = []
	home = mkdtempSync(`${tmpdir()}/hal-e2e-`)
	mkdirSync(`${home}/secrets`)
	server = Bun.serve({
		port: 0,
		idleTimeout: 0,
		fetch: async (req) => {
			let bytes = new Uint8Array(await req.arrayBuffer())
			return reply(
				req,
				JSON.parse(
					new TextDecoder().decode(req.headers.get('content-encoding') === 'gzip' ? Bun.gunzipSync(bytes) : bytes),
				),
			)
		},
	})
	writeFileSync(
		`${home}/secrets/auth.ason`,
		ason.stringify({ anthropic: { apiKey: 'fake-key' }, agy: { email: 'test@example.com', keychain: true } }) + '\n',
		{ mode: 0o600 },
	)
	// Provider tests exercise an already-set-up home; a fresh first tab is hal/intro.
	mkdirSync(`${home}/sessions/1-ready`, { recursive: true })
	mkdirSync(`${home}/state`)
	writeFileSync(
		`${home}/sessions/1-ready/session.ason`,
		ason.stringify({
			id: '1-ready',
			cwd: `${import.meta.dir}/..`,
			model: 'anthropic/claude-opus-5-5',
			createdAt: new Date().toISOString(),
		}) + '\n',
	)
	writeFileSync(`${home}/state/tabs.ason`, ason.stringify({ open: ['1-ready'], closed: [], attention: [] }) + '\n')
	writeFileSync(
		`${home}/state/project-trust.ason`,
		ason.stringify({ projects: { [realpathSync(`${import.meta.dir}/..`)]: true } }),
	)
	writeFileSync(
		`${home}/local.ts`,
		`import { terminal } from ${JSON.stringify(`${import.meta.dir}/client/terminal.ts`)}
import { anthropic } from ${JSON.stringify(`${import.meta.dir}/host/anthropic.ts`)}
import { web } from ${JSON.stringify(`${import.meta.dir}/host/web.ts`)}
web.port = () => 0
terminal.available = () => true
terminal.realIO = () => ({
	setRawMode() {},
	onData(fn) { process.stdin.on('data', fn); process.stdin.on('end', () => process.exit(0)); process.stdin.resume() },
	write: (s) => process.stdout.write(s),
	exit: (code) => process.exit(code),
	stop() {},
	onContinue() {},
	onExit(fn) { process.on('exit', fn) },
	size: () => ({ rows: 40, cols: 200 }),
	onResize() {},
})
anthropic.apiUrl = 'http://127.0.0.1:${server.port}/v1/messages'
`,
	)
})

afterEach(async () => {
	// The whole group: killing ./run alone would orphan its bun child.
	for (let p of procs) {
		try {
			process.kill(-p.sub.pid, 'SIGKILL')
		} catch {}
	}
	await Promise.all(procs.map((p) => p.sub.exited))
	procs = []
	server.stop(true)
	rmSync(home, { recursive: true, force: true })
})

function run(): Proc {
	let sub = Bun.spawn(['./run', '--home', home], {
		cwd: `${import.meta.dir}/..`,
		// SIGKILL skips ./run's trap, so its tab file goes in the home.
		env: { ...process.env, TMPDIR: home },
		// Its own process group, so afterEach can kill ./run with its child.
		detached: true,
		stdin: 'pipe',
		stdout: 'pipe',
		stderr: 'pipe',
	})
	let p: Proc = { sub, out: '' }
	void (async () => {
		for await (let chunk of sub.stdout) p.out += new TextDecoder().decode(chunk)
	})()
	void sub.exited.then((code) => (p.exit = code))
	procs.push(p)
	return p
}

function type(p: Proc, s: string): void {
	p.sub.stdin.write(s)
	p.sub.stdin.flush()
}

async function until(what: string, check: () => boolean): Promise<void> {
	let deadline = Date.now() + 10_000
	while (!check()) {
		if (Date.now() > deadline) {
			let err = await Promise.all(procs.map((p) => (p.exit !== undefined ? new Response(p.sub.stderr).text() : '')))
			throw new Error(
				`timed out waiting for ${what}\n${procs.map((p) => JSON.stringify(p.out.slice(-500))).join('\n')}\n${err.join('\n')}`,
			)
		}
		await Bun.sleep(10)
	}
}

// Output after `from`: what the process has shown since then.
const seen = (p: Proc, text: string, from = 0) => p.out.indexOf(text, from) >= 0
const sessionCount = () =>
	existsSync(`${home}/sessions`)
		? readdirSync(`${home}/sessions`).filter((id) => existsSync(`${home}/sessions/${id}/session.ason`)).length
		: 0
const hostReady = () => existsSync(`${home}/state/host.sock`)

// Every turn end in the one session's history: its status.
function ends(): string[] {
	let [id] = readdirSync(`${home}/sessions`)
	return readFileSync(`${home}/sessions/${id}/history.asonl`, 'utf8')
		.split('\n')
		.filter((l) => l.trim())
		.map((l) => ason.parse(l) as any)
		.filter((r) => r.type === 'turn_end')
		.map((r) => r.status)
}

const continued = 'completed work.'

test('Escape pauses a turn; it stays paused over a restart and Enter continues it', async () => {
	let p = run()
	await until('the seeded tab to be shown', () => seen(p, '1-ready'))
	type(p, 'first\r')
	await until('the answer', () => seen(p, 'ECHO(first)'))

	type(p, 'hold on\r')
	await until('streaming output', () => seen(p, 'PART1'))
	// A lone ESC, as a terminal without the kitty protocol sends it.
	type(p, '\x1b')
	await until('the turn to be paused', () => seen(p, 'Paused.'))
	await until('the request to be aborted', () => aborted === 1)

	let mark = p.out.length
	type(p, '\x12') // Ctrl-R
	await until(
		'the conversation after restart',
		() => seen(p, 'ECHO(first)', mark) && seen(p, 'PART1', mark) && seen(p, ': continue', mark),
	)
	expect(p.exit).toBeUndefined()
	await Bun.sleep(200)
	expect(requests).toHaveLength(2)
	type(p, '\r')
	await until('the paused turn to continue', () => seen(p, continued, mark))
	type(p, 'second\r')
	await until('an answer after restart', () => seen(p, 'ECHO(second)'))
	// The model got the whole conversation back, cut-off turn included.
	let texts = requests.at(-1)!.flatMap((m) => m.content.map((b: any) => b.text && bare(b.text)))
	expect(texts).toEqual(expect.arrayContaining(['first', 'ECHO(first)', 'hold on', 'PART1', 'second']))
	expect(ends()).toEqual(['completed', 'paused', 'completed', 'completed'])
	expect(sessionCount()).toBe(1)

	type(p, '\x03') // Ctrl-C
	await until('quit', () => p.exit !== undefined)
	expect(p.exit).toBe(0)
}, 30_000)

test('a second ./run follows the same stream and carries the turn on when the host quits', async () => {
	let a = run()
	await until('the seeded tab to be shown', () => seen(a, '1-ready'))
	type(a, 'hold this\r')
	await until('streaming output', () => seen(a, 'PART1'))

	let b = run()
	await until('the second to see the running turn', () => seen(b, 'PART1'))
	type(a, '\x03')
	await until('the host to quit', () => a.exit !== undefined)
	expect(a.exit).toBe(0)
	// Another Hal process remains: nothing pauses, b continues the turn.
	await until('the new host to continue the turn', () => seen(b, continued))
	expect(requests).toHaveLength(2)
	type(b, 'after\r')
	await until('an answer through the new host', () => seen(b, 'ECHO(after)'))
	expect(ends()).toEqual(['completed', 'completed'])
	expect(b.exit).toBeUndefined()
	expect(sessionCount()).toBe(1)
}, 30_000)

// Also the one check that a host exits when its controller closes stdin:
// a runner that dies before afterEach must not leave orphaned hosts on
// deleted temp homes (task ah).
test('Ctrl-C of the last Hal process kills its command and pauses the turn; the next start leaves it paused', async () => {
	let marker = `32.${process.pid}3`
	let alive = () =>
		Bun.spawnSync(['pgrep', '-f', `sleep ${marker}`])
			.stdout.toString()
			.trim() !== ''
	let a = run()
	await until('the seeded tab to be shown', () => seen(a, '1-ready'))
	type(a, `bash sleep ${marker} & sleep ${marker}\r`)
	await until('the command to run', alive)
	type(a, '\x03')
	await until('quit', () => a.exit !== undefined)
	await until('no sleep left', () => !alive())
	expect(ends()).toEqual(['paused'])

	let b = run()
	await until('the paused turn', () => seen(b, ': continue'))
	await Bun.sleep(200)
	expect(requests).toHaveLength(1)
	b.sub.stdin.end()
	await until('the host to exit after stdin EOF', () => b.exit !== undefined)
	expect(b.exit).toBe(0)
}, 30_000)

test('a restarted host kills its running command; the next host continues the turn', async () => {
	let marker = `34.${process.pid}5`
	let alive = () =>
		Bun.spawnSync(['pgrep', '-f', `sleep ${marker}`])
			.stdout.toString()
			.trim() !== ''
	let a = run()
	await until('the first host', hostReady)
	let peer = run() // a second Hal process, so the restart pauses nothing
	await until('the joining peer', () => seen(peer, 'peer'))
	type(a, `bash sleep ${marker} & sleep ${marker}\r`)
	await until('the command to run', alive)
	type(a, '\x12') // Ctrl-R: not the last Hal process, so nothing pauses
	await until('no sleep left', () => !alive())
	await until('the turn to end', () => ends().length === 1)
	expect(ends()).toEqual(['completed'])
}, 30_000)

test('a host restarted mid-turn continues it, and everyone rejoins', async () => {
	let a = run()
	await until('the first host', hostReady)
	let b = run()
	await until('the joining peer', () => seen(b, 'peer'))
	type(a, 'hold it\r')
	await until('both to see the stream', () => seen(a, 'PART1') && seen(b, 'PART1'))

	let markA = a.out.length
	type(a, '\x12') // Ctrl-R in the host, while the turn runs
	await until('the dead host to drop its request', () => aborted === 1)
	// Whoever is host now continues the turn, streamed text included.
	await until('both to see the turn continue', () => seen(b, continued) && seen(a, continued, markA))
	expect(a.exit).toBeUndefined()
	expect(b.exit).toBeUndefined()

	type(b, 'from b\r')
	await until('an answer to b', () => seen(b, 'ECHO(from b)') && seen(a, 'ECHO(from b)'))
	type(a, 'from a\r')
	await until('an answer to a', () => seen(a, 'ECHO(from a)') && seen(b, 'ECHO(from a)'))
	// The model got the cut-off text back, was told, and nothing was sent twice.
	expect(requests).toHaveLength(4)
	let texts = requests.at(-1)!.flatMap((m) => m.content.map((b: any) => b.text && bare(b.text)))
	expect(texts.filter((t: string) => !t.startsWith('<hal-note>') && !t.startsWith('ECHO(<hal-note>'))).toEqual([
		'hold it',
		'PART1',
		continued,
		'from b',
		'ECHO(from b)',
		'from a',
	])
	expect(ends()).toEqual(['completed', 'completed', 'completed'])
	expect(sessionCount()).toBe(1)
}, 30_000)

test('a peer that takes over keeps tabs and names the old host changed after the peer started', async () => {
	let open = () => (ason.parse(readFileSync(`${home}/state/tabs.ason`, 'utf8')) as any).open as string[]
	let name = (id: string) => (ason.parse(readFileSync(`${home}/sessions/${id}/session.ason`, 'utf8')) as any).name
	let a = run()
	await until('the first host', hostReady)
	let b = run()
	await until('the joining peer', () => seen(b, 'peer'))
	type(a, '/new\r')
	await until('the new tab on disk', () => existsSync(`${home}/state/tabs.ason`) && open().length === 2)
	let [, added] = open()
	type(a, '/rename Kept after takeover\r')
	await until('the name on disk', () => name(added!) === 'Kept after takeover')

	type(a, '\x03')
	await until('the host to quit', () => a.exit !== undefined)
	type(b, '/new\r') // a write by the new host
	await until('the new host to add a tab', () => open().length === 3)
	expect(open()).toContain(added!)
	expect(name(added!)).toBe('Kept after takeover')
}, 30_000)

test('agy replays a recorded ACP session: prompt, tool cards, cancel, and resume after restart', async () => {
	let fixture = `${import.meta.dir}/fixtures/agy-acp.jsonl`
	let logFile = `${home}/agy-rpc.log`
	let fakeAgy = `${home}/fake-agy.ts`
	writeFileSync(
		fakeAgy,
		`import { appendFileSync, readFileSync } from 'fs'
const log = ${JSON.stringify(logFile)}
const recs = readFileSync(${JSON.stringify(fixture)}, 'utf8').trim().split('\\n').map((l) => JSON.parse(l))
const byKind = (k: string) => recs.find((r: any) => r.kind === k)?.result
const updates = recs.filter((r: any) => r.kind === 'update').map((r: any) => r.update)
if (process.argv[2] === 'models') {
	for (let m of byKind('session/new').models.availableModels) process.stdout.write(m.modelId + '\\t' + m.name + '\\n')
	process.exit(0)
}
const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
let sid = byKind('session/new').sessionId
let cancelPending: (() => void) | undefined
const dec = new TextDecoder()
let buf = ''
for await (let chunk of Bun.stdin.stream()) {
	buf += dec.decode(chunk, { stream: true })
	let lines = buf.split('\\n')
	buf = lines.pop()!
	for (let line of lines) {
		if (!line.trim()) continue
		let m = JSON.parse(line)
		appendFileSync(log, JSON.stringify({ method: m.method, params: m.params }) + '\\n')
		if (m.method === 'initialize') send({ id: m.id, result: byKind('initialize') })
		else if (m.method === 'session/new') send({ id: m.id, result: byKind('session/new') })
		else if (m.method === 'session/resume') {
			sid = m.params.sessionId
			send({ id: m.id, result: {} })
		} else if (m.method === 'session/set_model' || m.method === 'session/set_config_option') send({ id: m.id, result: {} })
		else if (m.method === 'session/cancel') {
			cancelPending?.()
			cancelPending = undefined
		} else if (m.method === 'session/prompt') {
			let text = (m.params.prompt ?? []).map((p: any) => p.text ?? '').join('\\n').replace(/<hal-note>[\\s\\S]*?<\\/hal-note>/g, '')
			let lastLine = text.trim().split('\\n').at(-1) ?? ''
			if (lastLine.includes('hold')) {
				send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY_PART1' } } } })
				cancelPending = () => send({ id: m.id, result: { stopReason: 'cancelled' } })
			} else {
				if (lastLine.includes('tool'))
					for (let u of updates) send({ method: 'session/update', params: { sessionId: sid, update: u } })
				else
					send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 10226, size: 1048576 } } })
				send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY(' + lastLine + ')' } } } })
				send({ id: m.id, result: byKind('session/prompt') })
			}
		}
	}
}
`,
	)
	writeFileSync(
		`${home}/local.ts`,
		readFileSync(`${home}/local.ts`, 'utf8') +
			`import { agy } from ${JSON.stringify(`${import.meta.dir}/host/agy.ts`)}\n` +
			`agy.command = () => [process.execPath, ${JSON.stringify(fakeAgy)}]\n`,
	)
	writeFileSync(
		`${home}/sessions/1-ready/session.ason`,
		ason.stringify({
			id: '1-ready',
			cwd: `${import.meta.dir}/..`,
			model: 'agy/gemini-4-neon',
			createdAt: new Date().toISOString(),
		}) + '\n',
	)
	let rpcMethods = () =>
		existsSync(logFile)
			? readFileSync(logFile, 'utf8')
					.trim()
					.split('\n')
					.filter(Boolean)
					.map((l) => JSON.parse(l).method as string)
			: []

	let p = run()
	await until('the agy tab to be shown', () => seen(p, '1-ready'))
	type(p, 'run tool\r')
	await until(
		'agy tool cards and reply',
		() => seen(p, 'AGY(run tool)') && seen(p, 'bash Echo probe-ok') && ends().length === 1,
	)

	type(p, 'hold agy\r')
	await until('streamed partial reply', () => seen(p, 'AGY_PART1'))
	type(p, '\x1b')
	await until('paused after cancel', () => seen(p, 'Paused.') && rpcMethods().includes('session/cancel'))
	type(p, 'after cancel\r')
	await until('reply after cancel', () => seen(p, 'AGY(after cancel)') && ends().length === 3)

	let mark = p.out.length
	type(p, '\x12') // Ctrl-R
	await until('restarted host ready', () => seen(p, 'AGY(after cancel)', mark) && seen(p, '/keys', mark))
	type(p, 'after restart\r')
	await until('reply after restart', () => seen(p, 'AGY(after restart)', mark) && ends().length === 4)
	let methods = rpcMethods()
	expect(methods.filter((m) => m === 'session/new')).toHaveLength(1)
	expect(methods.filter((m) => m === 'session/resume')).toHaveLength(1)
	expect(ends()).toEqual(['completed', 'paused', 'completed', 'completed'])

	type(p, '\x03')
	await until('quit', () => p.exit !== undefined)
	expect(p.exit).toBe(0)
}, 30_000)
