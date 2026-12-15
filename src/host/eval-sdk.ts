// Host-side JS SDK for EVAL codemode (task hkf): resolves direct tool
// calls, guessed aliases and MCP paths into Hal tool inputs, logs misses
// to diag.log, throws teaching errors and records sub-calls for cards.
import { blocks, type CommitBlock, type ToolCallBlock, type ToolResultBlock } from '../common/blocks.ts'
import { approval } from './approval.ts'
import { blobs } from './blobs.ts'
import { diag } from './diag.ts'
import { evalCard, type SubCall, type SubCallEvent } from './eval-card.ts'
import { nativeTool } from './native-tool.ts'
import { tools, type Tool, type ToolContext } from './tools.ts'

export type EvalRunState = {
	calls: SubCall[]
	commits: CommitBlock[]
	images: { mediaType: string; data: string; source?: string }[]
	onSubCall?: (ev: SubCallEvent) => void
}

// Documented convenience alias (`write`) plus observed/guessed aliases.
const aliases: Record<string, { target: string; log?: boolean }> = {
	write: { target: 'edit' },
	write_file: { target: 'edit', log: true },
	edit_file: { target: 'edit', log: true },
	shell: { target: 'bash', log: true },
	exec: { target: 'bash', log: true },
	run_command: { target: 'bash', log: true },
	search: { target: 'grep', log: true },
	rg: { target: 'grep', log: true },
	grep_search: { target: 'grep', log: true },
	ls: { target: 'read', log: true },
	list_dir: { target: 'read', log: true },
	read_file: { target: 'read', log: true },
	view_file: { target: 'read', log: true },
}

const signatures: Record<string, string> = {
	read: "read(path, { offset?, limit? }?) | read('a.ts:1-80', 'b.ts:1-80')",
	edit: 'edit(path, old, next) | edit({ path, old, new, count? }) | edit([{ path, old, new }, ...])',
	write: 'write(path, content, description?) | write({ path, content })',
	grep: 'grep(pattern, { in?, glob?, context?, files? }?)',
	bash: 'bash(command, { timeout?, modifies?, description? }?)',
	mcp: 'mcp() | mcp.server() | mcp.server.tool(args?)',
	inspect: "inspect(what?, scope?, fields?) | inspect('tabs') | inspect('12-abc')",
	brave: 'brave(query, { num? }?)',
	command: "command('/rename ...')",
	read_entry: 'read_entry(id, { offset?, limit?, charOffset? }?)',
	send: 'send(to, text, { delivery? }?)',
	spawn: 'spawn({ prompt, name?, model?, cwd?, kind?, mode?, tools? })',
	stop: 'stop(target)',
	wait: 'wait(target?, { timeout? }?)',
	notify: 'notify(text)',
	help: 'help(tool?)',
}

// Generous intermediate cap so JS can filter large bash/grep/mcp outputs;
// EVAL's own return value is still capped by tools.cap (50 KB + blob).
const intermediateMaxChars = 2_000_000

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function editDistance(a: string, b: string): number {
	let m = a.length,
		n = b.length
	let prev = Array.from({ length: n + 1 }, (_, j) => j)
	for (let i = 1; i <= m; i++) {
		let cur = [i]
		for (let j = 1; j <= n; j++) {
			let cost = a[i - 1] === b[j - 1] ? 0 : 1
			cur.push(Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost))
		}
		prev = cur
	}
	return prev[n]!
}

function closest(word: string, names: string[]): string | undefined {
	let low = word.toLowerCase()
	let best: { name: string; score: number } | undefined
	for (let name of names) {
		if (name.includes(low) || low.includes(name)) return name
		let d = editDistance(low, name)
		if (d <= Math.max(2, Math.floor(name.length / 2)) && (!best || d < best.score)) best = { name, score: d }
	}
	return best?.name
}

function logMiss(ctx: ToolContext, expr: string, detail: string): void {
	try {
		diag.log(`codemode miss for ${ctx.model ?? 'unknown model'} in ${ctx.sessionId}: ${expr} (${detail})`)
	} catch {}
}

function allowedTools(ctx: ToolContext): Tool<unknown>[] {
	return tools.allowed(ctx.sessionId).filter((t) => t.name !== 'eval')
}

function signature(name: string, tool?: Tool<unknown>): string {
	if (signatures[name]) return signatures[name]!
	let props = Object.keys((tool?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties ?? {})
	return props.length ? `${name}({ ${props.join(', ')} })` : `${name}()`
}

function exposedNames(ctx: ToolContext): string[] {
	let allowed = allowedTools(ctx).map((t) => t.name)
	let out = [...allowed]
	if (allowed.includes('edit')) out.push('write')
	return out
}

function globalNames(ctx: ToolContext): string[] {
	let allowed = new Set(allowedTools(ctx).map((t) => t.name))
	let out = [...allowed]
	for (let [alias, spec] of Object.entries(aliases)) if (allowed.has(spec.target)) out.push(alias)
	return out
}

function readOne(path: string, opts?: Record<string, unknown>): Record<string, unknown> {
	if (/^https?:\/\//i.test(path)) return { url: path }
	let m = /:(\d+)(?:(-)(\d+)?)?$/.exec(path)
	let out: Record<string, unknown>
	if (!m) out = { path }
	else {
		let start = Math.max(1, Number(m[1]))
		let end = m[2] ? (m[3] === undefined ? undefined : Number(m[3])) : start
		out = {
			path: path.slice(0, m.index),
			offset: start,
			...(end !== undefined && { limit: Math.max(0, end - start + 1) }),
		}
	}
	if (opts) {
		let start = opts.start ?? opts.startLine ?? opts.offset
		let end = opts.end ?? opts.endLine
		if (typeof start === 'number') out.offset = Math.max(1, start)
		if (typeof opts.limit === 'number') out.limit = opts.limit
		else if (typeof end === 'number') {
			let from = typeof out.offset === 'number' ? out.offset : 1
			out.limit = Math.max(0, end - from + 1)
		}
	}
	return out
}

function normalizeRead(args: unknown[], alias: string): Record<string, unknown> {
	if (!args.length && (alias === 'ls' || alias === 'list_dir')) return { path: '.' }
	if (args.length === 1 && Array.isArray(args[0]) && args[0].every((v) => typeof v === 'string' && v)) {
		let items = args[0] as string[]
		return items.length === 1 ? readOne(items[0]!) : { paths: items.map((p) => readOne(p)) }
	}
	if (args.length === 1 && isObj(args[0])) {
		let o = args[0]
		if (Array.isArray(o.paths)) return { paths: o.paths.map((p) => (typeof p === 'string' ? readOne(p) : p)) }
		let target = o.url ?? o.path ?? o.file_path ?? o.file ?? o.Path
		if (typeof target !== 'string' || !target) throw new Error(`read requires a path string. Usage: ${signatures.read}`)
		return readOne(target, o)
	}
	if (args.length === 2 && typeof args[0] === 'string' && isObj(args[1])) return readOne(args[0], args[1])
	if (args.length >= 1 && args.every((v) => typeof v === 'string' && v)) {
		let items = args as string[]
		return items.length === 1 ? readOne(items[0]!) : { paths: items.map((p) => readOne(p)) }
	}
	throw new Error(`read expects path string(s) or { path, offset?, limit? }. Usage: ${signatures.read}`)
}

function normalizeWrite(args: unknown[]): Record<string, unknown> {
	if (args.length === 1 && isObj(args[0])) {
		let o = args[0]
		let path = o.path ?? o.file_path ?? o.file ?? o.Path
		let content = o.content ?? o.new ?? o.text ?? o.data ?? o.Content
		if (typeof path !== 'string' || !path || typeof content !== 'string')
			throw new Error(`write requires path and content strings. Usage: ${signatures.write}`)
		let desc = typeof o.description === 'string' && o.description.trim() ? o.description : undefined
		return { edits: [{ path, new: content }], ...(desc && { description: desc }) }
	}
	if (args.length >= 2 && typeof args[0] === 'string' && typeof args[1] === 'string') {
		let desc = typeof args[2] === 'string' && args[2].trim() ? args[2] : undefined
		return { edits: [{ path: args[0], new: args[1] }], ...(desc && { description: desc }) }
	}
	throw new Error(`write expects (path, content) or ({ path, content }). Usage: ${signatures.write}`)
}

function normalizeOneEdit(raw: unknown): Record<string, unknown> {
	if (!isObj(raw)) throw new Error(`each edit must be an object. Usage: ${signatures.edit}`)
	if (raw.replaceAll === true || raw.replace_all === true)
		throw new Error('edit does not accept replaceAll; pass count: N with the exact intended match count')
	let pathVal = raw.path ?? raw.file_path ?? raw.file ?? raw.Path
	if (typeof pathVal !== 'string' || !pathVal) throw new Error(`edit requires path. Usage: ${signatures.edit}`)
	let hash = raw.hash ?? raw.version
	let at = pathVal.lastIndexOf('@')
	if (at > 0 && hash === undefined && /^[0-9a-z]{5}$/.test(pathVal.slice(at + 1))) {
		hash = pathVal.slice(at + 1)
		pathVal = pathVal.slice(0, at)
	}
	let out: Record<string, unknown> = { path: pathVal }
	if (hash !== undefined) out.hash = hash
	let oldVal = raw.old ?? raw.oldString ?? raw.old_string ?? raw.oldText ?? raw.Target ?? raw.search
	let newVal =
		raw.new ?? raw.newString ?? raw.new_string ?? raw.newText ?? raw.Replacement ?? raw.content ?? raw.replace
	if (oldVal !== undefined) out.old = oldVal
	if (newVal !== undefined) out.new = newVal
	if (raw.range !== undefined) out.range = raw.range
	if (raw.lines !== undefined) out.lines = raw.lines
	if (raw.insert !== undefined) out.insert = raw.insert
	if (raw.count !== undefined) out.count = raw.count
	if (raw.create !== undefined) out.create = raw.create
	if (raw.delete !== undefined) out.delete = raw.delete
	return out
}

function normalizeEdit(args: unknown[]): Record<string, unknown> {
	if (args.length >= 3 && typeof args[0] === 'string' && typeof args[1] === 'string' && typeof args[2] === 'string') {
		let opts = isObj(args[3]) ? args[3] : {}
		let one = normalizeOneEdit({ path: args[0], old: args[1], new: args[2], ...opts })
		let desc = typeof opts.description === 'string' && opts.description.trim() ? opts.description : undefined
		return { edits: [one], ...(desc && { description: desc }) }
	}
	if (Array.isArray(args[0])) {
		let desc = typeof args[1] === 'string' && args[1].trim() ? args[1] : undefined
		return { edits: args[0].map(normalizeOneEdit), ...(desc && { description: desc }) }
	}
	if (args.length === 1 && isObj(args[0])) {
		let o = args[0]
		let desc = typeof o.description === 'string' && o.description.trim() ? o.description : undefined
		if (Array.isArray(o.edits)) return { edits: o.edits.map(normalizeOneEdit), ...(desc && { description: desc }) }
		return { edits: [normalizeOneEdit(o)], ...(desc && { description: desc }) }
	}
	throw new Error(`edit expects (path, old, new), ({ path, old, new }), or ([edits...]). Usage: ${signatures.edit}`)
}

function normalizeGrep(args: unknown[]): Record<string, unknown> {
	let out: Record<string, unknown> = {}
	let mergeOpts = (o: Record<string, unknown>) => {
		for (let [k, v] of Object.entries(o)) {
			if (k === 'query' || k === 'regex') out.pattern ??= v
			else if (k === 'path' || k === 'dir' || k === 'paths') out.in ??= v
			else if (k === 'include') out.glob ??= v
			else if (k === 'filesOnly' || k === 'files_only') out.files ??= v
			else out[k] = v
		}
	}
	if (args.length === 1 && isObj(args[0])) mergeOpts(args[0])
	else if (typeof args[0] === 'string') {
		out.pattern = args[0]
		for (let arg of args.slice(1)) {
			if (typeof arg === 'string') out.in = out.in ? [...[out.in].flat(), arg] : arg
			else if (isObj(arg)) mergeOpts(arg)
			else throw new Error(`grep got unexpected argument. Usage: ${signatures.grep}`)
		}
	} else throw new Error(`grep requires a pattern string. Usage: ${signatures.grep}`)
	if (typeof out.pattern !== 'string' || !out.pattern)
		throw new Error(`grep requires a non-empty pattern. Usage: ${signatures.grep}`)
	return out
}

function normalizeBash(args: unknown[]): Record<string, unknown> {
	let out: Record<string, unknown> = {}
	let merge = (o: Record<string, unknown>) => {
		for (let [k, v] of Object.entries(o)) {
			if (k === 'cmd' || k === 'CommandLine') out.command ??= v
			else if (k === 'desc') out.description ??= v
			else out[k] = v
		}
	}
	if (args.length === 1 && isObj(args[0])) merge(args[0])
	else if (typeof args[0] === 'string') {
		out.command = args[0]
		if (isObj(args[1])) merge(args[1])
		else if (typeof args[1] === 'string') out.description = args[1]
		else if (args.length > 1) throw new Error(`bash options must be an object. Usage: ${signatures.bash}`)
	} else throw new Error(`bash requires a command string. Usage: ${signatures.bash}`)
	if (typeof out.command !== 'string' || !out.command.trim())
		throw new Error(`bash requires a non-empty command string. Usage: ${signatures.bash}`)
	return out
}

function normalizeMcp(args: unknown[]): Record<string, unknown> {
	if (!args.length) return {}
	if (args.length === 1 && isObj(args[0])) return args[0]
	if (typeof args[0] === 'string') {
		if (args.length === 1) return { target: args[0] }
		if (typeof args[1] === 'string')
			return { target: `${args[0]}.${args[1]}`, ...(args[2] !== undefined && { arguments: args[2] }) }
		if (isObj(args[1])) return { target: args[0], arguments: args[1] }
		throw new Error(`mcp arguments must be an object. Usage: ${signatures.mcp}`)
	}
	throw new Error(`Usage: ${signatures.mcp}`)
}

function normalizeGeneric(tool: Tool<unknown>, args: unknown[]): Record<string, unknown> {
	let schema = (tool.parameters ?? {}) as {
		properties?: Record<string, { type?: string }>
		required?: string[]
	}
	let props = schema.properties ?? {}
	let required = schema.required ?? []
	let positional = tool.syntax?.positional ?? required
	let fieldAliases = tool.syntax?.aliases ?? {}
	let out: Record<string, unknown> = {}

	if (tool.name === 'inspect' && args.length === 1 && args[0] === 'tabs') return { what: 'sessions', scope: 'all' }
	if (
		tool.name === 'inspect' &&
		args.length === 1 &&
		typeof args[0] === 'string' &&
		!['sessions', 'host', 'models', 'clients', 'subscriptions', 'logins', 'files'].includes(args[0])
	)
		return { target: args[0] }

	let next = 0
	for (let arg of args) {
		if (isObj(arg)) {
			for (let [k, v] of Object.entries(arg)) {
				let mapped = fieldAliases[k]
				if (mapped === null) continue
				let key = mapped !== undefined && !Object.hasOwn(props, k) ? mapped : k
				if (Object.keys(props).length && !Object.hasOwn(props, key))
					throw new Error(`${tool.name}() has no field '${key}'. Usage: ${signature(tool.name, tool)}`)
				out[key] = v
			}
			continue
		}
		let key = positional[next]
		if (key === undefined)
			throw new Error(
				`${tool.name}() takes at most ${positional.length} positional argument(s). Usage: ${signature(tool.name, tool)}`,
			)
		if (props[key]?.type === 'array') {
			out[key] = [...((out[key] as unknown[]) ?? []), ...[arg].flat()]
			continue
		}
		next++
		out[key] = arg
	}
	let missing = required.filter((k) => out[k] === undefined)
	if (missing.length)
		throw new Error(`${tool.name}() is missing ${missing.join(', ')}. Usage: ${signature(tool.name, tool)}`)
	return out
}

function resolveSdk(
	rawName: string,
	args: unknown[],
	ctx: ToolContext,
	namespace?: string,
): { name: string; input: Record<string, unknown> } {
	let allowed = allowedTools(ctx)
	let low = rawName.toLowerCase()
	let label = namespace ? `${namespace}.${rawName}` : rawName
	let mapped = aliases[low]
	let targetName = mapped ? mapped.target : low
	if (mapped?.log) logMiss(ctx, `${label}()`, `aliased to ${targetName}()`)

	let tool = allowed.find((t) => t.name === targetName)
	if (!tool) {
		let names = exposedNames(ctx)
		let hint = closest(low, names)
		logMiss(ctx, `${label}()`, hint ? `unknown; closest ${hint}` : 'unknown')
		throw new Error(
			`${label}() is not a tool.${
				hint
					? ` Did you mean ${signature(
							hint,
							allowed.find((t) => t.name === hint),
						)}?`
					: ''
			} Available: ${names.join(', ')}`,
		)
	}
	try {
		if (low === 'write' || low === 'write_file') return { name: 'edit', input: normalizeWrite(args) }
		if (targetName === 'read') return { name: 'read', input: normalizeRead(args, low) }
		if (targetName === 'edit') return { name: 'edit', input: normalizeEdit(args) }
		if (targetName === 'grep') return { name: 'grep', input: normalizeGrep(args) }
		if (targetName === 'bash') return { name: 'bash', input: normalizeBash(args) }
		if (targetName === 'mcp') return { name: 'mcp', input: normalizeMcp(args) }
		return { name: targetName, input: normalizeGeneric(tool, args) }
	} catch (e: any) {
		logMiss(ctx, `${label}(...)`, e?.message ?? String(e))
		throw e
	}
}

function unknownToolError(rawName: string, namespace: string, ctx: ToolContext): string {
	let allowed = allowedTools(ctx)
	let names = exposedNames(ctx)
	let hint = closest(rawName, names)
	let expr = namespace ? `${namespace}.${rawName}` : rawName
	logMiss(ctx, expr, hint ? `unknown property; closest ${hint}` : 'unknown property')
	return `${expr} does not exist.${
		hint
			? ` Did you mean ${signature(
					hint,
					allowed.find((t) => t.name === hint),
				)}?`
			: ''
	} Available: ${names.join(', ')}`
}

async function runCall(call: ToolCallBlock, ctx: ToolContext, state: EvalRunState, alias?: string): Promise<string> {
	let headline = evalCard.headline(call, alias)
	if (approval.form(call, ctx.cwd, ctx.sessionId))
		throw new Error(`needs approval; call ${call.name.toUpperCase()} directly instead: ${headline}`)
	let displayName = alias === 'write' || alias === 'write_file' ? 'write' : call.name
	let entry: SubCall = {
		id: call.id,
		ts: new Date().toISOString(),
		name: displayName,
		headline,
		status: 'running',
		readOnly: tools.readOnly(call.name, call.input),
		...(call.name === 'bash' && call.input.background === true && { background: true }),
	}
	state.calls.push(entry)
	state.onSubCall?.({ op: 'start', call: entry })
	let start = performance.now()
	let result: ToolResultBlock = await tools.run(call, {
		...ctx,
		onOutput: undefined,
		holdOutput: undefined,
		maxChars: evalSdk.intermediateMaxChars,
		maxLines: Infinity,
	})
	entry.ms = Math.round(performance.now() - start)
	if (result.commits?.length) state.commits.push(...result.commits)
	for (let img of blocks.resultImages(result)) {
		let stored = blobs.read(ctx.sessionId, img.blob)
		if (stored) state.images.push({ mediaType: stored.mediaType, data: stored.bytes.toString('base64') })
	}
	if (result.isError) {
		entry.status = 'error'
		entry.error = result.output
			.split('\n')[0]!
			.replace(/^Error:\s*/, '')
			.replace(/^== [A-Z_]+ (.*) ==$/, '$1')
			.replace(/, \w+ '[^']*'$/, '')
	} else {
		entry.status = 'done'
		if (call.name === 'edit') {
			entry.diff = result.output
			evalCard.applyDiffStats(entry, result.output)
		}
	}
	state.onSubCall?.({ op: 'end', call: entry })
	if (result.isError) throw new Error(result.output)
	if (call.name === 'bash') {
		if (result.output === '[exit 0]') return ''
		if (result.output.startsWith('[exit 0]\n')) return result.output.slice('[exit 0]\n'.length)
	}
	return result.output
}

function normalizeCmd(raw: unknown, label: string): string {
	let cmd = typeof raw === 'string' ? raw : isObj(raw) ? raw.cmd : undefined
	if (typeof cmd !== 'string' || !cmd.trim())
		throw new Error(`${label}() requires a command string. Usage: tool('<TOOL> ...')`)
	return cmd
}

async function runCmd(raw: unknown, ctx: ToolContext, state: EvalRunState): Promise<string> {
	let cmd = normalizeCmd(raw, 'tool')
	let call: ToolCallBlock = { type: 'tool_call', id: crypto.randomUUID(), ...nativeTool.resolve(cmd, ctx), cmd }
	return evalSdk.runCall(call, ctx, state)
}

async function runSdk(
	name: string,
	args: unknown[],
	ctx: ToolContext,
	state: EvalRunState,
	namespace?: string,
): Promise<string> {
	if (name.toLowerCase() === 'tool') {
		let label = namespace ? `${namespace}.${name}` : name
		logMiss(ctx, `${label}()`, 'aliased to tool()')
		if (args.length !== 1) throw new Error(`${label}() requires a command string. Usage: tool('<TOOL> ...')`)
		return evalSdk.runCmd(normalizeCmd(args[0], label), ctx, state)
	}
	let resolved = evalSdk.resolveSdk(name, args, ctx, namespace)
	let call: ToolCallBlock = { type: 'tool_call', id: crypto.randomUUID(), ...resolved }
	return evalSdk.runCall(call, ctx, state, name.toLowerCase())
}

export const evalSdk = {
	intermediateMaxChars,
	exposedNames,
	globalNames,
	resolveSdk,
	unknownToolError,
	runCall,
	runCmd,
	runSdk,
}
