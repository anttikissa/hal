// Lets the model run JavaScript/TypeScript and chain tool calls in code
// (tasks v99, hkf): only the returned value enters context. The code runs
// in a child process (eval-child.ts), so it can never block the host's
// event loop; SDK calls, tool() and host() are answered over IPC.
import { ason } from '../../common/ason.ts'
import { toolPresentation } from '../../common/tool-presentation.ts'
import { autoclose } from '../autoclose.ts'
import { evalCard } from '../eval-card.ts'
import { evalSdk, type EvalRunState } from '../eval-sdk.ts'
import { history } from '../history.ts'
import { jobs } from '../jobs.ts'
import { nativeTool } from '../native-tool.ts'
import { slash } from '../slash.ts'
import type { Tool, ToolContext, ToolOutput } from '../tools.ts'

// Configuration: true puts the whole help in the system prompt; false
// lists only the summary under Other tools (HELP <TOOL> shows the rest).
const inPrompt = true
const summary = 'run async JavaScript/TypeScript in a child process; chain Hal and MCP tools in code'
const help = (vars: Record<string, string>) => String.raw`## EVAL

Use READ and EDIT for file operations, including multi-file edits.
Call tools directly when their output needs no further processing.
Use EVAL for computation, filtering, aggregation and programmatic edits. Prefer EVAL over Bash or Python for these.

EVAL runs async JS/TS in a child process; only the return value and console.* output enter context.
EVAL /* <purpose> */ { readOnly? }?
!!START
<code>
!!END
::: if ${vars.session_interactive}
- Give every EVAL a purpose comment starting with a verb such as Find, Check, Change, or Run. The purpose appears on the card.
:::
- readOnly: true promises no side effects on any repetition. Hal may run it in parallel. Declare nested BASH and EVAL reads too.
- Every allowed Hal tool is an async function in scope (also on tools.* and functions.*), returning text:
	read('dir')  read('a.ts:1-80')  read('a.ts', 'b.ts')  edit(path, old, next)  edit([{ path, old, new }])
	edit({ path, delete: true })  write(path, content)  grep(pattern, { in?, glob?, files? })  bash(cmd, { readOnly?, timeout?, modifies? })  tools.eval(code, { readOnly? })
	mcp()  mcp.server()  mcp.server.tool(args)
- Prefer edit()/write() over nested tool() calls. read() lists directories or returns numbered lines (N: ...); bash() returns stdout ([exit N] only on non-zero exit).
- Use Promise.all for parallel reads. A single expression returns its value; otherwise write a body and return. Example:
EVAL /* Read all files in src */
!!START
let files = (await read('src')).trim().split('\n').filter(f => !f.endsWith('/')).map(f => 'src/' + f)
return await Promise.all(files.map(f => read(f)))
!!END
- await host((a, b) => ..., a, b) runs inside the Hal host with (ctx, tool) and import('hal/host/...'); keep sync work short.
- ctx has cwd, sessionId and callId. Aborting kills the process group; leftover timers stay as a background job (STOP t<n>).`

const parameters = {
	type: 'object',
	properties: {
		readOnly: { type: 'boolean' },
		code: { type: 'string' },
		description: {
			type: 'string',
			description: 'Short purpose shown on the card, starting with a verb (e.g. Find, Check, Change, Run).',
		},
	},
	required: ['code'],
}

const syntax = { usage: ['EVAL { readOnly? }?', '!!START', '<code>', '!!END'], block: 'code', resolve }

const childPath = `${import.meta.dir}/../eval-child.ts`

type Request =
	| { t: 'tool'; id: number; cmd: unknown }
	| { t: 'sdk'; id: number; name: string; args: unknown[]; namespace?: string }
	| { t: 'host'; id: number; source: string; args: unknown[] }
type Message = Request | { t: 'done'; text: string } | { t: 'fail'; text: string } | { t: 'notice'; text: string }

// host(fn, ...args): the function's source runs here, in the host.
async function inHost(source: string, args: unknown[], ctx: ToolContext, state: EvalRunState): Promise<unknown> {
	let fn = new Function('ctx', 'tool', `return (${source})`)(ctx, (cmd: unknown) => evalSdk.runCmd(cmd, ctx, state))
	return await fn(...args)
}

function answer(request: Request, ctx: ToolContext, state: EvalRunState): Promise<unknown> {
	if (request.t === 'sdk') return evalSdk.runSdk(request.name, request.args, ctx, state, request.namespace)
	if (request.t === 'tool') return evalSdk.runCmd(request.cmd, ctx, state)
	return inHost(request.source, request.args, ctx, state)
}

async function run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
	if (typeof input.code !== 'string' || !input.code.trim()) throw new Error('EVAL needs code')
	let code = input.code
	let description =
		typeof input.description === 'string' && input.description.trim() ? input.description.trim() : undefined
	let state: EvalRunState = {
		calls: [],
		commits: [],
		images: [],
		onSubCall: (ev) => {
			if (ev.op === 'start' && state.calls.length === 1 && ev.call.readOnly)
				ctx.onOutput?.(toolPresentation.access(true))
			ctx.onOutput?.(evalCard.liveChunk(ev))
		},
	}
	let result = Promise.withResolvers<ToolOutput>()
	let settled = false
	let proc = Bun.spawn([process.execPath, childPath], {
		cwd: ctx.cwd,
		detached: true,
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'pipe',
		serialization: 'advanced',
		ipc: (message: Message) => receive(message),
	})
	let stderr = new Response(proc.stderr).text()

	// The process may have exited by the time an answer is ready.
	function send(message: Record<string, unknown>) {
		try {
			proc.send(message)
		} catch {}
	}
	// A value that cannot be cloned crosses as its inspected text.
	function reply(id: number, value: unknown) {
		try {
			proc.send({ t: 'reply', id, value })
		} catch {
			send({ t: 'reply', id, value: Bun.inspect(value) })
		}
	}
	function settle(error: boolean, text: string, hard = false) {
		if (settled) return
		settled = true
		ctx.signal.removeEventListener('abort', abort)
		let rich = state.calls.length > 0 || state.commits.length > 0 || state.images.length > 0
		if (error) {
			let body = state.calls.length ? `${evalCard.errorPrefix(state.calls)}${text}` : text
			if (hard || !rich) result.reject(new Error(body))
			else
				result.resolve({
					text: body,
					isError: true,
					presentation: evalCard.presentation(code, description, state.calls),
					...(state.commits.length && { commits: state.commits }),
					...(state.images.length && { images: state.images }),
				})
			return
		}
		if (!rich) result.resolve(text)
		else
			result.resolve({
				text,
				presentation: evalCard.presentation(code, description, state.calls),
				...(state.commits.length && { commits: state.commits }),
				...(state.images.length && { images: state.images }),
			})
	}
	// Its own process group, as for BASH: processes the code started die too.
	function kill() {
		try {
			process.kill(-proc.pid, 'SIGKILL')
		} catch {}
	}
	// Timers the code left keep its process alive after the call returns,
	// as a background job that STOP, /kill, closing the tab and Hal exiting
	// stop. A call without a card cannot be named, so its process dies.
	function linger() {
		let n = ctx.callId === undefined ? undefined : history.callNumber(ctx.sessionId, ctx.callId)
		if (n === undefined) return kill()
		let id = `${ctx.sessionId}:${n}`
		jobs.state.running.set(id, { sessionId: ctx.sessionId, stop: kill })
		// Its exit may come after the turn ended; recheck autoclose then.
		void proc.exited.then(() => {
			jobs.drop(id)
			autoclose.finished(ctx.sessionId)
		})
	}
	function receive(message: Message) {
		if (message.t === 'done' || message.t === 'fail') {
			if (!settled) linger()
			return settle(message.t === 'fail', message.text)
		}
		if (message.t === 'notice') {
			history.append(ctx.sessionId, { type: 'notice', text: message.text })
			return slash.output(ctx.sessionId, message.text, true)
		}
		answer(message, ctx, state).then(
			(value) => reply(message.id, value),
			(e) =>
				send({
					t: 'reply',
					id: message.id,
					error: requestError(message, e),
				}),
		)
	}
	function requestError(req: Request, e: unknown): string {
		if (req.t === 'host') return e instanceof Error ? (e.stack ?? String(e)) : Bun.inspect(e)
		return e instanceof Error ? e.message : Bun.inspect(e)
	}
	function abort() {
		kill()
		settle(true, 'EVAL aborted', true)
	}

	if (ctx.signal.aborted) abort()
	else ctx.signal.addEventListener('abort', abort)
	send({
		t: 'run',
		code,
		ctx: { cwd: ctx.cwd, sessionId: ctx.sessionId, callId: ctx.callId },
		names: evalSdk.exposedNames(ctx),
		globals: evalSdk.globalNames(ctx),
	})
	void proc.exited.then(async (exit) =>
		settle(true, `EVAL process exited with code ${exit}\n${await stderr}`.trim(), true),
	)
	return result.promise
}

// The code is the literal text after leading /* purpose */ comments, so
// nothing needs quoting (task 0nt). One whole string literal or { code }
// is accepted too.
function resolve(raw: string): { name: string; input: Record<string, unknown> } {
	let purposes: string[] = []
	let text = raw.replace(/^(\s*\/\*([\s\S]*?)\*\/)*\s*/, (head) => {
		for (let m of head.matchAll(/\/\*([\s\S]*?)\*\//g)) purposes.push(m[1]!.trim())
		return ''
	})
	let description = purposes.filter(Boolean).join(' ')
	let code = text.trimEnd()
	if ('{\'"`'.includes(code[0] ?? ''))
		try {
			let { value, end } = ason.parseAt(code, 0)
			if (end === code.length && typeof value === 'string') code = value
			else if (end === code.length && value && typeof value === 'object')
				return { name: 'eval', input: nativeTool.generic(tool, raw) }
		} catch {}
	return { name: 'eval', input: { code, ...(description && { description }) } }
}

export const tool: Tool<ToolOutput> = {
	name: 'eval',
	inPrompt,
	summary,
	help,
	parameters,
	syntax,
	card: { command: 'code', language: 'typescript' },
	run,
}
