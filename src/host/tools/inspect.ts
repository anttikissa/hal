// Read-only view of this host, its open tabs and models (tasks ed, jm),
// without session histories or client addresses/credentials. A bare
// call describes only the caller; scope and fields widen or narrow it.
// INSPECT "tabs" lists every tab: models sent it by mistake (task qzh).
import { existsSync } from 'fs'
import { callText } from '../../common/call-text.ts'
import { projectColorNames } from '../../common/colors.ts'
import type { Tab } from '../../common/protocol.ts'
import { usageWindows } from '../../common/usage-windows.ts'
import { nativeTool } from '../native-tool.ts'
import { auth } from '../auth.ts'
import { clients, type ClientRecord } from '../clients.ts'
import { clock } from '../clock.ts'
import { fileEditors } from '../file-editors.ts'
import { host } from '../host.ts'
import { limits } from '../limits.ts'
import { models } from '../models.ts'
import { paths } from '../paths.ts'
import { provider } from '../provider.ts'
import { scheduler } from '../scheduler.ts'
import { stats } from '../stats.ts'
import { statusUsage, type UsageRow } from '../status-usage.ts'
import { tabs } from '../tabs.ts'
import type { SyntaxSpec, Tool, ToolContext, ToolOutput } from '../tools.ts'
import { version } from '../version.ts'
import { work } from '../work.ts'

// Configuration: true puts the whole help in the system prompt; false
// lists only the summary under Other tools (HELP <TOOL> shows the rest).
const inPrompt = false
const summary = 'agent internals and subscription status'
const help = `## INSPECT

Inspect Hal read-only.
INSPECT '<session id>'                  // status, available output and pending question, e.g. INSPECT 12-xyz
INSPECT '<tool call id>'                // e.g. INSPECT t150; bare numbers mean tool calls, not tabs
INSPECT 'tabs'                          // every open tab
INSPECT '<what>' '<scope>'? '<fields>'?
INSPECT { what?, scope?, fields? }
	what: 'sessions' | 'host' | 'models' | 'clients' | 'subscriptions' | 'logins' | 'files' = 'sessions'
	scope?: 'self' | 'project' | 'all'    sessions: default 'self', the caller; 'project': tabs sharing the calling cwd; files: 'all' adds files Hal changed outside the Git root
	fields?: string                       comma-separated subset, e.g. 'name,cwd,context'; default all
What each shows:
	sessions        open tabs; fields tab, id, name, state, model, cwd, color (project color name), context (used/window as of the last provider response); the caller is marked '(you)'
	host            fields pid, version, started, uptime, clients (count)
	models          models by provider, the default, and which are rate limited until when
	clients         connected clients; fields kind, pid, hostname, version (the code it runs), size (terminal columns x rows), term (TERM, terminal program, color depth), follows (shows the calling session)
	subscriptions   refreshes every Anthropic, OpenAI and Antigravity subscription without a model request; fields provider, slot (* marks the caller-selected or preferred account), account, plan, status, windows (percent used, resets), limits (recorded account/model skips), error. API keys are listed, not queried. A failed refresh marks the result as an error without hiding other accounts.
	logins          stored logins (provider, type, account) from the credentials file, without network
	files           uncommitted files of the caller's Git root, each with every session and call that declared and changed it since its last commit, newest first, and whether the file still matches the newest`

const WHATS = ['sessions', 'host', 'models', 'clients', 'subscriptions', 'logins', 'files']
const SCOPES = ['self', 'project', 'all']

const parameters = {
	type: 'object',
	properties: {
		target: { type: 'string' },
		what: { type: 'string', enum: WHATS },
		scope: { type: 'string', enum: SCOPES },
		fields: { type: 'string' },
	},
}

const syntax: SyntaxSpec = {
	// Plain words fill what, scope, fields in order.
	positional: ['what', 'scope', 'fields'],
	resolve: (raw) => {
		let { values } = callText.values(raw)
		if (values.length === 1 && values[0] === 'tabs')
			return { name: 'inspect', input: { what: 'sessions', scope: 'all' } }
		if (values.length === 1 && work.isTarget(values[0])) return { name: 'inspect', input: { target: values[0] } }
		let input = nativeTool.generic(tool, raw)
		// A lone unknown word was meant as a target or topic; say so in those terms.
		if (values.length === 1 && typeof values[0] === 'string' && !WHATS.includes(values[0]))
			throw new Error(
				`INSPECT ${JSON.stringify(values[0])}: not a session ID, tool call ID or one of ${WHATS.join(', ')}.${usage()}`,
			)
		return { name: 'inspect', input }
	},
}

// A model id, with until when it is rate limited on every account.
function withLimit(id: string, timeZone?: string): string {
	let until = limits.modelUntil(id)
	return until
		? `${id} (rate limited until ${usageWindows.reset(new Date(until).toISOString(), clock.now(), timeZone)})`
		: id
}

// Compact token counts as on the status row: 950, 87k, 1000k.
const kilo = (n: number) => (n < 1000 ? String(n) : `${Math.round(n / 1000)}k`)

function context(id: string): string {
	let s = stats.of(id)
	if (!s.context) return s.contextUnknown ? 'unknown' : 'none'
	return s.window
		? `${kilo(s.context)}/${kilo(s.window)} (${Math.round((s.context / s.window) * 100)}%)`
		: kilo(s.context)
}

const SESSION: Record<string, (t: Tab, i: number) => string> = {
	tab: (_, i) => String(i + 1),
	id: (t) => t.id,
	name: (t) => t.name,
	state: (t) =>
		t.state.type === 'running'
			? `running (${t.state.phase})`
			: t.state.type === 'blocked'
				? `asking (${t.state.reason})`
				: t.state.type,
	model: (t) => t.model,
	cwd: (t) => t.cwd,
	color: (t) => (t.color === undefined ? 'none' : (projectColorNames[t.color] ?? String(t.color))),
	context: (t) => context(t.id),
}

const HOST: Record<string, (timeZone?: string) => string> = {
	pid: () => String(process.pid),
	version: () => version.state.loaded ?? 'unknown',
	started: (timeZone) => usageWindows.iso(performance.timeOrigin, timeZone),
	uptime: () => `${Math.floor(process.uptime())}s`,
	clients: () => String(host.state.clients.size),
}

// Connected clients; `follows`: whether it shows the calling session.
const CLIENT: Record<string, (c: ClientRecord, self: string) => string> = {
	kind: (c) =>
		c.kind === 'own'
			? 'terminal (host process)'
			: c.kind === 'peer'
				? 'terminal'
				: c.kind === 'remote'
					? 'remote terminal'
					: 'web',
	pid: (c) => (c.pid === undefined ? 'none' : String(c.pid)),
	hostname: (c) => c.hostname ?? 'unknown',
	version: (c) => (c.kind === 'own' ? version.state.loaded : c.version) ?? 'unknown',
	size: (c) => (c.screen ? `${c.screen.cols}x${c.screen.rows}` : 'unknown'),
	term: (c) => c.screen?.term ?? 'unknown',
	follows: (c, self) => (c.open.has(self) ? 'yes' : 'no'),
}

const SUBSCRIPTION: Record<string, (row: UsageRow, timeZone?: string) => string> = {
	provider: (r) => r.provider,
	slot: (r) => r.slot,
	account: (r) => r.account,
	plan: (r) => (r.apiKey || r.provider === 'agy' ? 'not applicable' : (r.subscriptionPlan ?? 'unknown')),
	status: (r) => {
		if (r.provider === 'agy') {
			if (r.verify) return `verification required: ${r.verify.message}${r.verify.url ? ` (${r.verify.url})` : ''}`
			if (r.refreshError)
				return `${statusUsage.problem(r.refreshError).text}; usage unavailable${r.loginRequired ? '; run /login agy' : ''}`
			if (r.limited) return 'rate limited'
			return Object.values(r.windows).some((w) => w.used >= 100) ? 'quota exhausted' : 'ok'
		}
		if (r.apiKey) return 'API key (not queried)'
		if (r.refreshError)
			return `${statusUsage.problem(r.refreshError).text}; ${Object.keys(r.windows).length ? 'showing cached usage' : 'usage unavailable'}${r.loginRequired ? '; run /login ' + (r.provider === 'anthropic' ? 'claude' : 'chatgpt') : ''}`
		let status = !Object.keys(r.windows).length
			? 'usage unavailable'
			: Object.values(r.windows).some((w) => w.used >= 100)
				? 'quota exhausted'
				: 'ok'
		return `${status}${r.error ? `; ${r.error}` : ''}`
	},
	windows: (r, timeZone) =>
		r.apiKey
			? 'not applicable'
			: [...new Set(['5h', '7d', ...Object.keys(r.windows)])]
					.map((name) => {
						let w = r.windows[name]
						return `${name}: ${w ? `${w.used}% used; resets ${w.resets ? usageWindows.iso(w.resets, timeZone) : 'unknown'}; observed ${w.observed ? usageWindows.iso(w.observed, timeZone) : 'unknown'}` : 'unknown'}${r.refreshError ? ' (cached)' : ''}`
					})
					.join('\n'),
	limits: (r, timeZone) =>
		Object.entries(limits.store())
			.filter(
				([key]) =>
					limits.ofKind(key, r.provider) && key.slice(key.indexOf(' ') + 1) === r.account && limits.until(key) > 0,
			)
			.map(([key]) => `${key.slice(0, key.indexOf(' '))}: until ${usageWindows.iso(limits.until(key), timeZone)}`)
			.join('\n') || 'none recorded',
	error: (r) =>
		r.verify ? `${r.verify.message}${r.verify.url ? ` ${r.verify.url}` : ''}` : (r.refreshError ?? 'none'),
}

// Stored logins straight from the credentials file: no refresh, no network.
function logins(timeZone?: string): string {
	if (!existsSync(paths.authFile())) return 'No stored logins.'
	let rows = Object.entries(auth.store()).flatMap(([provider, value]) =>
		[value].flat().map((e: any, i: number) => {
			let account = auth.accountName(provider, e ?? {}, i)
			let until = statusUsage.limitedUntil(provider, account)
			let type =
				provider === 'anthropic'
					? e?.claudeSdk
						? 'subscription'
						: e?.apiKey
							? 'API key'
							: 'legacy OAuth (unused)'
					: e?.apiKey && !e?.accessToken
						? 'API key'
						: 'subscription'
			return [provider, type, account, until ? `until ${usageWindows.iso(until, timeZone)}` : 'none']
		}),
	)
	return rows.length ? table(['provider', 'type', 'account', 'rate limit'], rows) : 'No stored logins.'
}

const usage = () =>
	`\n\nUsage:\n${nativeTool
		.usage(tool)
		.map((u) => `  ${u}`)
		.join('\n')}`

function oneOf(name: string, value: unknown, valid: string[]): string | undefined {
	if (value === undefined) return undefined
	if (typeof value !== 'string' || !valid.includes(value))
		throw new Error(`INSPECT ${name} must be one of: ${valid.join(', ')}.${usage()}`)
	return value
}

function pick(value: unknown, valid: string[]): string[] {
	if (value === undefined) return valid
	let names =
		typeof value === 'string'
			? value
					.split(',')
					.map((f) => f.trim())
					.filter(Boolean)
			: []
	let bad = names.filter((f) => !valid.includes(f))
	if (!names.length || bad.length)
		throw new Error(
			`${bad.length ? `unknown field ${bad.join(', ')}; ` : ''}fields is a comma-separated list of: ${valid.join(', ')}.${usage()}`,
		)
	return names
}

// One object as 'field: value' lines; several as a header and rows.
function table(fields: string[], rows: string[][]): string {
	if (rows.length === 1) return fields.map((f, i) => `${f}: ${rows[0]![i]}`).join('\n')
	return [fields.join('\t'), ...rows.map((r) => r.join('\t'))].join('\n')
}

async function run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
	if (input.target !== undefined) {
		if ([input.what, input.scope, input.fields].some((v) => v !== undefined))
			throw new Error('INSPECT target cannot be combined with what, scope or fields.')
		return work.inspect(work.target(ctx.sessionId, input.target))
	}
	let what = oneOf('what', input.what, WHATS) ?? 'sessions'
	let scope = oneOf('scope', input.scope, SCOPES) ?? (what === 'files' ? 'project' : 'self')
	let zone = scheduler.owned(ctx.sessionId)?.timezone ?? clients.timezone(ctx.sessionId)
	if (what === 'files') {
		if (scope === 'self' || input.fields !== undefined)
			throw new Error(
				`INSPECT files takes scope "project" (default, uncommitted files of the Git root) or "all" (also files Hal changed outside it), and no fields.${usage()}`,
			)
		return fileEditors.report(ctx.cwd, scope as 'project' | 'all', zone)
	}
	if (what === 'logins') return logins(zone)
	if (what === 'subscriptions') {
		let fields = pick(input.fields, Object.keys(SUBSCRIPTION))
		let rows = await statusUsage.rows(
			ctx.sessionId,
			ctx.model ?? tabs.list().find((t) => t.id === ctx.sessionId)?.model ?? '',
		)
		return {
			text: rows.length
				? rows
						.map((r) => {
							let shown = r.refreshError && !fields.includes('error') ? [...fields, 'error'] : fields
							return table(shown, [shown.map((f) => SUBSCRIPTION[f]!(r, zone))])
						})
						.join('\n\n')
				: 'No accounts configured.',
			isError: rows.some((r) => r.refreshError !== undefined),
		}
	}
	if (what === 'models') {
		let ids = models.known()
		let lines = [`Default: ${models.defaultModel()}`]
		for (let name of ['hal', ...Object.keys(provider.state.providers)]) {
			lines.push(
				`${name}: ${
					ids
						.filter((id) => id.startsWith(`${name}/`))
						.map((id) => withLimit(id, zone))
						.join(', ') || '(none listed)'
				}`,
			)
		}
		return lines.join('\n')
	}
	if (what === 'clients') {
		let fields = pick(input.fields, Object.keys(CLIENT))
		let list = [...clients.state.records].filter((c) => c.goneAt === undefined)
		return list.length
			? table(
					fields,
					list.map((c) => fields.map((f) => CLIENT[f]!(c, ctx.sessionId))),
				)
			: 'No clients connected.'
	}
	if (what === 'host') {
		let fields = pick(input.fields, Object.keys(HOST))
		return table(fields, [fields.map((f) => HOST[f]!(zone))])
	}
	let fields = pick(input.fields, Object.keys(SESSION))
	let list = tabs.list()
	let self = list.find((t) => t.id === ctx.sessionId)
	let rows = list.flatMap((t, i) => {
		if (scope === 'self' ? t.id !== ctx.sessionId : scope === 'project' ? t.cwd !== (self?.cwd ?? ctx.cwd) : false)
			return []
		return [fields.map((f) => SESSION[f]!(t, i) + (f === 'id' && t.id === ctx.sessionId ? ' (you)' : ''))]
	})
	if (!rows.length) return scope === 'self' ? 'This session is not an open tab.' : 'No open tabs.'
	return table(fields, rows)
}

export const tool: Tool<ToolOutput> = { name: 'inspect', inPrompt, summary, help, parameters, syntax, run }
