// /status: how much of each account's usage windows is spent, as one
// Markdown table that the terminal and the web both render. Every read
// refreshes the stored subscription data without a model turn.
import { agyAccounts } from './agy-accounts.ts'
import { agyQuota } from './agy-quota.ts'
import { auth, jwtClaims, type Kind } from './auth.ts'
import { clients } from './clients.ts'
import { clock } from './clock.ts'
import { diag } from './diag.ts'
import { limits } from './limits.ts'
import { host } from './host.ts'
import { stats } from './stats.ts'
import { sessions } from './sessions.ts'
import { usage, type Windows } from './usage.ts'
import { liveFiles } from './live-file.ts'
import { usageWindows } from '../common/usage-windows.ts'
import { version } from './version.ts'
import { web } from './web.ts'

type Account = ReturnType<typeof auth.all>['list'][number]
export type UsageRow = {
	provider: Kind | 'agy'
	slot: string
	account: string
	plan?: string
	subscriptionPlan?: string
	error?: string
	refreshError?: string
	loginRequired?: boolean
	windows: Windows
	apiKey: boolean
	// Until when (epoch ms) a recorded rate limit holds the account; 0 if none.
	limited?: number
	// Verification required hold (no reset time; cleared on verification/success).
	verify?: { message: string; url?: string }
}

// The latest rate limit recorded on any model of `kind` for `account`.
function limitedUntil(kind: string, account: string): number {
	return Math.max(
		0,
		...Object.keys(limits.store())
			.filter((k) => limits.ofKind(k, kind) && k.slice(k.indexOf(' ') + 1) === account)
			.map((k) => limits.until(k)),
	)
}

const TITLES: Record<Kind | 'agy', string> = {
	anthropic: 'Anthropic subscriptions:',
	openai: 'OpenAI subscriptions:',
	'opencode-go': 'OpenCode Go accounts:',
	agy: 'Antigravity accounts:',
}

function bar(percent: number): string {
	let eighths = Math.ceil((Math.max(0, Math.min(100, percent)) * 14 * 8) / 100)
	let part = eighths % 8
	return ('█'.repeat(Math.floor(eighths / 8)) + (part ? '▁▂▃▄▅▆▇'[part - 1] : '')).padEnd(14, '░')
}

function table(rows: UsageRow[], zone?: string): string {
	let groups: string[] = []
	for (let kind of ['anthropic', 'openai', 'opencode-go', 'agy'] as const) {
		let accounts = rows.filter((row) => row.provider === kind)
		if (!accounts.length) continue
		let names = [
			...new Set(accounts.flatMap((row) => Object.keys(row.windows).filter((name) => !/^\d+[a-z]+[-_]/.test(name)))),
		].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
		let agyStatus = kind === 'agy' && accounts.some((row) => row.verify || row.limited)
		let cols = [
			...(names.length ? names : accounts.every((row) => row.apiKey) ? ['Limit'] : ['5h', '7d']),
			...(agyStatus ? ['Status'] : []),
		]
		let lines = [
			TITLES[kind],
			'',
			`| Slot | Account | ${cols.join(' | ')} |`,
			`|${Array(cols.length + 2)
				.fill('---')
				.join('|')}|`,
		]
		for (let row of accounts) {
			let safe = (value: string) => value.replace(/[|<>]/g, ' ').replace(/\*/g, '\\*')
			let account = `${safe(row.account)}${row.plan ? ` (${safe(row.plan)})` : ''}${row.error ? `<br>${safe(row.error)}` : ''}`
			let cells = cols.map((name) => {
				if (name === 'Status') {
					let parts: string[] = []
					if (row.verify)
						parts.push(
							row.verify.url
								? `Verification required — [Verify account](${row.verify.url})`
								: `Verification required: ${safe(row.verify.message)}`,
						)
					if (row.limited)
						parts.push(`limited until ${usageWindows.reset(new Date(row.limited).toISOString(), clock.now(), zone)}`)
					return parts.length ? parts.join('<br>') : 'ok'
				}
				if (row.apiKey)
					return row.limited
						? `API key<br>rate limited until ${usageWindows.reset(new Date(row.limited).toISOString(), clock.now(), zone)}`
						: 'API key'
				let w = row.windows[name]
				return w
					? `${statusUsage.bar(w.used)}<br>${Math.round(w.used)}% used${w.resets ? ` (resets ${usageWindows.reset(w.resets, clock.now(), zone)})` : ''}`
					: '?'
			})
			lines.push(`| ${row.slot} | ${account} | ${cells.join(' | ')} |`)
		}
		groups.push(lines.join('\n'))
	}
	return groups.join('\n\n')
}

// A provider response is only a cache update when it contains valid windows.
function payload(kind: Kind, raw: any): Windows {
	let out: Windows = {}
	let put = (name: string, percent: unknown, resets: unknown) => {
		if (typeof percent !== 'number' || !Number.isFinite(percent)) return
		let window: Windows[string] = { used: Math.max(0, Math.min(100, percent)) }
		if (typeof resets === 'string' && Number.isFinite(Date.parse(resets)))
			window.resets = new Date(resets).toISOString()
		if (typeof resets === 'number' && Number.isFinite(resets) && resets > 0)
			window.resets = new Date(resets * 1000).toISOString()
		out[name] = window
	}
	if (kind === 'anthropic') {
		for (let [key, value] of Object.entries(raw ?? {})) {
			let m = /^(five_hour|seven_day(?:_\w+)?)$/.exec(key)
			if (m && value && typeof value === 'object') {
				// Already percent (0..100), unlike the header fractions.
				let v = value as { utilization?: number; resets_at?: string }
				put(key === 'five_hour' ? '5h' : `7d${key.slice('seven_day'.length)}`, v.utilization, v.resets_at)
			}
		}
	} else {
		for (let name of ['primary', 'secondary']) {
			let v = raw?.rate_limit?.[`${name}_window`]
			let seconds = v?.limit_window_seconds
			let label = seconds > 0 ? usage.span(Math.round(seconds / 60)) : name
			put(label, v?.used_percent, v?.reset_at)
		}
	}
	return out
}

function redact(text: string, entry: Record<string, any>): string {
	for (let key of ['accessToken', 'refreshToken', 'apiKey', 'idToken']) {
		if (auth.usable(entry[key])) text = text.split(entry[key]).join('<redacted>')
	}
	return text
		.replace(/Bearer\s+[^\s"']+/gi, 'Bearer <redacted>')
		.replace(/("(?:access_?token|refresh_?token|id_?token|api_?key)"\s*:\s*")[^"]*"/gi, '$1<redacted>"')
}

// Returns 'old → new' when the account's plan changed.
async function refresh(kind: Kind, account: Account): Promise<string | undefined> {
	let { data } = auth.all(kind)
	let credential = await auth.credential(data, account, kind)
	if (credential.type !== 'token') return
	let url =
		kind === 'anthropic' ? 'https://api.anthropic.com/api/oauth/usage' : 'https://chatgpt.com/backend-api/wham/usage'
	let headers: Record<string, string> = { Authorization: `Bearer ${credential.value}` }
	if (kind === 'anthropic')
		Object.assign(headers, {
			'anthropic-version': '2023-06-01',
			'anthropic-beta': 'oauth-2025-04-20',
			Accept: 'application/json',
		})
	if (kind === 'openai' && credential.accountId) headers['ChatGPT-Account-ID'] = credential.accountId
	let response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) })
	if (!response.ok)
		throw new Error(
			statusUsage.redact(`${url}: HTTP ${response.status} ${response.statusText}\n${await response.text()}`, {
				...account.entry,
				accessToken: credential.value,
			}),
		)
	let raw = await response.json()
	let windows = statusUsage.payload(kind, raw)
	if (!Object.keys(windows).length) throw new Error('no windows returned')
	let store = usage.store()
	store[kind] ??= {}
	let observed = new Date(clock.now()).toISOString()
	// The endpoint lists every current window: windows it omits (an old
	// plan's) are gone, not merely unreported.
	store[kind]![account.name] = Object.fromEntries(
		Object.entries(windows).map(([name, w]) => [name, { ...w, observed }]),
	)
	let email =
		typeof raw?.email === 'string' && raw.email.includes('@')
			? raw.email
			: jwtClaims(credential.value)?.['https://api.openai.com/profile']?.email
	if (kind === 'anthropic' && !email && !account.entry.email && !account.name.includes('@')) {
		try {
			let profile = await fetch('https://api.anthropic.com/api/oauth/profile', {
				headers,
				signal: AbortSignal.timeout(5000),
			})
			if (profile.ok) email = (await profile.json())?.account?.email
		} catch {
			/* usage still succeeded */
		}
	}
	let migrated = false
	let current = auth.all(kind).list.find((a) => a.name === account.name)?.entry ?? account.entry
	if (typeof email === 'string' && email.includes('@') && !current.email) {
		current.email = email
		if (account.name !== email) {
			store[kind]![email] = store[kind]![account.name]!
			delete store[kind]![account.name]
			migrated = true
			for (let [key, name] of auth.state.chosen)
				if (key.startsWith(`${kind} `) && name === account.name) auth.state.chosen.set(key, email)
		}
	}
	let before = current.plan
	if (kind === 'openai' && typeof raw?.plan_type === 'string' && /^[\w -]{1,32}$/.test(raw.plan_type))
		current.plan = raw.plan_type
	// Spare quota clears rate limits; access refusals need a plan change.
	if (
		Object.values(windows).every((w) => w.used < 100) &&
		limits.forget(kind, account.name, !!before && before !== current.plan)
	)
		auth.state.logins++
	if (current.email || current.plan) liveFiles.save(data)
	if (migrated) {
		// A learned email changes the master key and its session references.
		let accounts = usage.snapshot()
		let open = new Set<string>()
		for (let client of host.state.clients) {
			client.deliver({ type: 'subscription-usage', accounts, replace: true })
			for (let id of client.open) if (sessions.open(id).model.startsWith(`${kind}/`)) open.add(id)
		}
		for (let id of open) host.broadcast(id, { type: 'turn-stats', sessionId: id, stats: stats.of(id) })
	} else usage.publish(kind, account.name)
	if (before && current.plan && before !== current.plan) return `${before} → ${current.plan}`
}

function problem(error: unknown): { text: string; login: boolean } {
	let message = error instanceof Error ? error.message : String(error)
	let http = /HTTP (\d{3})/.exec(message)
	if (http) return { text: `HTTP ${http[1]}`, login: http[1] === '401' || http[1] === '403' }
	if (/invalid_grant|expired|rejected|no refreshToken|login/i.test(message))
		return { text: 'login expired', login: true }
	if (/timeout|timed out|abort/i.test(message)) return { text: 'timed out', login: false }
	return { text: 'refresh failed', login: false }
}

function runtime(zone?: string): string {
	let started = new Date(clock.now() - process.uptime() * 1000)
	let uptime = Math.floor(process.uptime())
	let date = `${started.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: zone })} on ${started.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: zone })}`
	return `Runtime:\nPID: ${process.pid} · version: ${version.state.loaded ?? 'unknown'}\nStarted: ${date} (${Math.floor(uptime / 3600)}h ${Math.floor((uptime % 3600) / 60)}m ago)${web.state.server ? `\nWeb: port ${web.state.server.port}${web.state.server.port !== web.port() ? ` (preferred ${web.port()} busy)` : ''}` : ''}`
}

async function rows(sessionId: string, model: string): Promise<UsageRow[]> {
	let rows: UsageRow[] = []
	for (let kind of ['anthropic', 'openai', 'opencode-go'] as const) {
		let list: Account[]
		try {
			list = auth.all(kind).list
		} catch (e: any) {
			if (e?.message?.includes('no ' + kind + ' login')) continue
			throw e
		}
		let selected = model.startsWith(`${kind}/`)
			? (auth.state.chosen.get(`${kind} ${sessionId}`) ?? auth.pickAccount(kind, list, { session: sessionId })[0]?.name)
			: undefined
		for (let [i, account] of list.entries()) {
			let apiKey = !auth.usable(account.entry.accessToken)
			let error: string | undefined
			let refreshError: string | undefined
			let loginRequired = false
			if (!apiKey) {
				try {
					let changed = await statusUsage.refresh(kind, account)
					if (changed) error = `plan changed: ${changed}`
				} catch (e) {
					let failure = statusUsage.problem(e)
					refreshError = statusUsage.redact(e instanceof Error ? e.message : String(e), account.entry)
					error = `${failure.text} — showing cached usage`
					loginRequired = failure.login
				}
			}
			let current = auth.all(kind).list[i]?.entry ?? account.entry
			let email = current.email ?? jwtClaims(current.accessToken ?? '')?.['https://api.openai.com/profile']?.email
			let name = typeof email === 'string' && email.includes('@') ? email : account.name
			let key = usage.store()[kind]?.[name] ? name : account.name
			let subscriptionPlan =
				typeof current.plan === 'string' && /^[\w -]{1,32}$/.test(current.plan) ? current.plan : undefined
			let plan = kind === 'openai' ? subscriptionPlan : undefined
			rows.push({
				provider: kind,
				slot: `${auth.slot(kind, i)}${account.name === selected || name === selected ? ' *' : ''}`,
				account: name,
				plan,
				subscriptionPlan,
				error,
				refreshError,
				loginRequired,
				windows: apiKey ? {} : usage.windows(kind, key),
				apiKey,
				limited: statusUsage.limitedUntil(kind, account.name),
			})
		}
	}
	let agyList = agyAccounts.list()
	if (agyList.length) {
		let selected = model.startsWith('agy/') ? agyAccounts.selected(sessionId) : undefined
		let agyRows = await Promise.all(
			agyList.map(async (account, i): Promise<UsageRow> => {
				let windows: Windows = {}
				let error: string | undefined
				let refreshError: string | undefined
				let loginRequired = false
				try {
					windows = await agyQuota.fetch(account)
					// Live quota outdates recorded limits: drop them when Gemini has
					// room, or hold until the spent window resets.
					let spent = ['5h', '7d'].map((k) => windows[k]).filter((w) => w && w.used >= 100)
					let at = Math.max(0, ...spent.map((w) => Date.parse(w!.resets ?? '') || 0))
					if (!spent.length) {
						if (limits.forget('agy', account.name, false)) auth.state.logins++
					} else if (at && !agyAccounts.verifyOf(account.name)) {
						limits.forget('agy', account.name, false)
						limits.set(limits.key('agy', account.name), at)
					}
				} catch (e) {
					let failure = statusUsage.problem(e)
					refreshError = statusUsage.redact(e instanceof Error ? e.message : String(e), account.entry)
					error = failure.text
					loginRequired = failure.login
				}
				return {
					provider: 'agy',
					slot: `${auth.slot('agy', i)}${account.name === selected ? ' *' : ''}`,
					account: account.name,
					error,
					refreshError,
					loginRequired,
					windows,
					apiKey: false,
					limited: statusUsage.limitedUntil('agy', account.name),
					verify: agyAccounts.verifyOf(account.name),
				}
			}),
		)
		rows.push(...agyRows)
	}
	return rows
}

async function show(sessionId: string, model: string): Promise<string> {
	let rows = await statusUsage.rows(sessionId, model)
	let relogins = rows
		.filter((row) => row.loginRequired)
		.map((row) => {
			let cmd = row.provider === 'openai' ? 'chatgpt' : row.provider === 'agy' ? 'agy' : 'claude'
			return `To log in to ${row.account} again, run /login ${cmd}.`
		})
	let verifyLinks = rows.filter((row) => row.verify?.url).map((row) => `Verify ${row.account}: ${row.verify!.url}`)
	// Times show in the asking client's zone, as its status line does.
	let zone = clients.timezone(sessionId)
	let footer = [
		...(verifyLinks.length ? [verifyLinks.join('\n')] : []),
		...(relogins.length ? [relogins.join('\n')] : []),
	].join('\n\n')
	return `${statusUsage.runtime(zone)}\n\n${rows.length ? statusUsage.table(rows, zone) : 'No accounts configured.'}${footer ? `\n\n${footer}` : ''}`
}

// Re-reads usage of the provider's skipped accounts; a refresh showing
// room drops the skip and wakes waiting turns. Unforced, at most once per
// host process and provider: skips found on disk after a restart may be
// stale, later ones are fresh. Concurrent calls share one run.
function recheck(kind: string, force = false): Promise<void> {
	if (kind !== 'anthropic' && kind !== 'openai') return Promise.resolve()
	let s = statusUsage.state
	if (!force && s.checked.has(kind)) return s.running.get(kind) ?? Promise.resolve()
	s.checked.add(kind)
	let skipped = new Set(
		Object.keys(limits.store())
			.filter((k) => limits.ofKind(k, kind))
			.map((k) => k.slice(k.indexOf(' ') + 1)),
	)
	let run =
		s.running.get(kind) ??
		Promise.all(
			auth
				.all(kind)
				.list.filter((a) => skipped.has(a.name))
				.map((a) =>
					statusUsage.refresh(kind, a).catch((e) => diag.log(`recheck ${kind} ${a.name}: ${e?.message ?? e}`)),
				),
		)
			.then(() => {})
			.finally(() => s.running.delete(kind))
	s.running.set(kind, run)
	return run
}

export const statusUsage = {
	state: { checked: new Set<string>(), running: new Map<string, Promise<void>>() },
	bar,
	table,
	payload,
	redact,
	refresh,
	recheck,
	problem,
	runtime,
	rows,
	limitedUntil,
	show,
}
