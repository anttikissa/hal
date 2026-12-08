// Runs one EVAL's code in its own process, so the code can never block the
// host's event loop (tasks v99, hkf). Exposes direct tool functions,
// Proxy-backed functions/tools/mcp namespaces, tool() and host() over IPC.

type Message =
	| { t: 'run'; code: string; ctx: Record<string, unknown>; names?: string[]; globals?: string[] }
	| { t: 'reply'; id: number; value?: unknown; error?: string }

// More requests wait here, so a burst of calls cannot flood the host.
const maxInFlight = 64

const reserved = new Set([
	'arguments',
	'await',
	'break',
	'case',
	'catch',
	'class',
	'console',
	'const',
	'continue',
	'ctx',
	'debugger',
	'default',
	'delete',
	'do',
	'else',
	'enum',
	'eval',
	'export',
	'extends',
	'false',
	'finally',
	'for',
	'function',
	'functions',
	'host',
	'if',
	'implements',
	'import',
	'in',
	'instanceof',
	'interface',
	'let',
	'mcp',
	'new',
	'null',
	'package',
	'private',
	'protected',
	'public',
	'return',
	'setInterval',
	'setTimeout',
	'static',
	'super',
	'switch',
	'this',
	'throw',
	'tool',
	'tools',
	'true',
	'try',
	'typeof',
	'var',
	'void',
	'while',
	'with',
	'yield',
])

const ignoredProps = new Set([
	'then',
	'catch',
	'finally',
	'toJSON',
	'valueOf',
	'toString',
	'constructor',
	'prototype',
	'$$typeof',
])

const transpiler = new Bun.Transpiler({ loader: 'ts', deadCodeElimination: false })
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (e: Error) => void }>()
const waiting: (() => void)[] = []
const sdkInFlight = new Set<Promise<unknown>>()
let lastId = 0
let finished = false
let usedTimers = false

// Code that parses as one expression returns its value; otherwise it is a
// function body that may `return`. Both may `await`.
function compile(code: string): string {
	try {
		return transpiler.transformSync(`(async () => (\n${code}\n))`)
	} catch {
		return transpiler.transformSync(`(async () => {\n${code}\n})`)
	}
}

function hasMultiline(v: unknown): boolean {
	if (typeof v === 'string') return v.includes('\n')
	if (Array.isArray(v)) return v.some((x) => typeof x === 'string' && x.includes('\n'))
	return false
}

function show(value: unknown): string {
	if (typeof value === 'string') return value
	if (Array.isArray(value) && value.some((v) => typeof v === 'string' && v.includes('\n')))
		return value.map((v) => (typeof v === 'string' ? v.replace(/\n$/, '') : Bun.inspect(v))).join('\n\n')
	if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
		let entries = Object.entries(value as Record<string, unknown>)
		if (entries.some(([, v]) => hasMultiline(v))) {
			let out: string[] = []
			let prevSection = false
			for (let [k, v] of entries) {
				let section = hasMultiline(v)
				let text = section
					? `--- ${k} ---\n${show(v).replace(/\n$/, '')}`
					: `${k}: ${typeof v === 'string' ? v : Bun.inspect(v)}`
				if (out.length) out.push(section || prevSection ? '\n\n' : '\n')
				out.push(text)
				prevSection = section
			}
			return out.join('')
		}
	}
	return Bun.inspect(value)
}

function failure(e: unknown): string {
	if (e instanceof Error) {
		if (e.name === 'SdkError') return e.message
		return e.stack ?? String(e)
	}
	return `Thrown: ${show(e)}`
}

function send(message: Record<string, unknown>) {
	process.send!(message)
}

// The IPC channel keeps this process alive while the code runs or a request
// waits for its reply; afterwards only the code's own timers do.
function keepAlive() {
	if (finished && !pending.size && !waiting.length) process.channel!.unref()
	else process.channel!.ref()
}

function request(message: Record<string, unknown>, trackSdk = false): Promise<unknown> {
	let promise = new Promise((resolve, reject) => {
		let issue = () => {
			let id = ++lastId
			pending.set(id, { resolve, reject })
			send({ ...message, id })
		}
		if (pending.size < maxInFlight) issue()
		else waiting.push(issue)
		keepAlive()
	})
	if (trackSdk) {
		sdkInFlight.add(promise)
		void promise.then(
			() => sdkInFlight.delete(promise),
			() => sdkInFlight.delete(promise),
		)
	}
	return promise
}

function reply(message: Extract<Message, { t: 'reply' }>) {
	let call = pending.get(message.id)
	if (!call) return
	pending.delete(message.id)
	waiting.shift()?.()
	keepAlive()
	if (message.error !== undefined) {
		let err = new Error(message.error)
		if (!message.error.includes('\n    at ')) err.name = 'SdkError'
		call.reject(err)
	} else call.resolve(message.value)
}

function tool(cmd: unknown): Promise<string> {
	return request({ t: 'tool', cmd }, true) as Promise<string>
}

function sdkCall(name: string, args: unknown[], namespace?: string): Promise<string> {
	return request({ t: 'sdk', name, args, ...(namespace && { namespace }) }, true) as Promise<string>
}

function host(fn: (...args: unknown[]) => unknown, ...args: unknown[]): Promise<unknown> {
	if (typeof fn !== 'function') throw new TypeError('host() takes a function')
	return request({ t: 'host', source: String(fn), args })
}

// mcp() lists servers; mcp.server() lists tools; mcp.server.tool(args?) calls
// the tool; mcp.server.tool.help() describes it.
function mcpProxy(path: string[] = []): unknown {
	let target = (...args: unknown[]) => {
		if (!path.length) return sdkCall('mcp', args)
		if (path.length === 1) return sdkCall('mcp', [path[0]!, ...args])
		if (path.length === 3 && path[2] === 'help') return sdkCall('mcp', [`${path[0]}.${path[1]}`])
		let server = path[0]!
		let toolName = path.slice(1).join('.')
		return sdkCall('mcp', [`${server}.${toolName}`, args.length ? args[0] : {}])
	}
	return new Proxy(target, {
		get(_, prop) {
			if (typeof prop !== 'string' || ignoredProps.has(prop)) return undefined
			return mcpProxy([...path, prop])
		},
	})
}

function namespaceProxy(namespace: string, names: string[], mcpRoot: unknown): Record<string, unknown> {
	return new Proxy(
		{},
		{
			get(_, prop) {
				if (typeof prop !== 'string' || ignoredProps.has(prop)) return undefined
				if (prop === 'mcp') return mcpRoot
				return (...args: unknown[]) => sdkCall(prop, args, namespace)
			},
			ownKeys: () => names,
			getOwnPropertyDescriptor: (_, prop) =>
				typeof prop === 'string' && names.includes(prop) ? { enumerable: true, configurable: true } : undefined,
		},
	)
}

// The host's console is not ours to write to; collect output instead.
function capture(logs: string[]) {
	let log = (...args: unknown[]) => void logs.push(args.map(show).join(' '))
	return { log, info: log, warn: log, error: log, debug: log, dir: log }
}

// Timers whose callbacks fail after the call has returned report a notice.
function timers(callId: unknown) {
	function schedule(repeat: boolean, callback: (...args: unknown[]) => unknown, ms?: number, ...args: unknown[]) {
		usedTimers = true
		let failed = false
		let timer = (repeat ? setInterval : setTimeout)(() => {
			if (failed) return
			void invoke()
		}, ms)
		async function invoke() {
			try {
				await callback(...args)
			} catch (e) {
				if (failed) return
				failed = true
				clearInterval(timer)
				send({
					t: 'notice',
					text: `Eval ${callId ?? ''} ${repeat ? 'interval stopped' : 'timeout failed'}: ${failure(e)}`,
				})
			}
		}
		return timer
	}
	return [schedule.bind(null, false), schedule.bind(null, true)]
}

async function run(code: string, ctx: Record<string, unknown>, names: string[] = [], globals: string[] = names) {
	let logs: string[] = []
	let mcpRoot = mcpProxy()
	let functionsNs = namespaceProxy('functions', names, mcpRoot)
	let toolsNs = namespaceProxy('tools', names, mcpRoot)
	let paramNames = ['console', 'ctx', 'tool', 'host', 'setTimeout', 'setInterval', 'functions', 'tools', 'mcp']
	let paramValues: unknown[] = [capture(logs), ctx, tool, host, ...timers(ctx.callId), functionsNs, toolsNs, mcpRoot]
	let seen = new Set(paramNames)
	for (let name of globals) {
		if (seen.has(name) || reserved.has(name) || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) continue
		seen.add(name)
		paramNames.push(name)
		paramValues.push((...args: unknown[]) => sdkCall(name, args))
	}
	try {
		let js = compile(code).trim().replace(/;$/, '')
		let fn = new Function(...paramNames, `return ${js}`)(...paramValues)
		let value = await fn()
		if (sdkInFlight.size && !usedTimers) {
			let leaked = sdkInFlight.size
			let settled = await Promise.allSettled(sdkInFlight)
			let failed = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
			if (failed.length) throw failed[0]!.reason
			logs.push(`[note: awaited ${leaked} unawaited tool call${leaked === 1 ? '' : 's'}]`)
		}
		if (value !== undefined) logs.push(show(value))
		send({ t: 'done', text: logs.join('\n') || 'undefined' })
	} catch (e) {
		logs.push(failure(e))
		send({ t: 'fail', text: logs.join('\n') })
	}
	finished = true
	keepAlive()
}

process.on('message', (message: Message) => {
	if (message.t === 'run') void run(message.code, message.ctx, message.names, message.globals)
	else reply(message)
})
// The host is gone: nobody can read the result or answer requests.
process.on('disconnect', () => process.exit(0))
