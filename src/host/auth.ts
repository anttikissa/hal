// Anthropic, OpenAI and OpenCode Go credentials: this home's secrets/auth.ason (old
// Hal's single-entry or array shape per provider, copied in or written by
// /login claude or chatgpt: login.ts, login-chatgpt.ts), then the
// environment's ANTHROPIC_API_KEY or OPENAI_API_KEY as the last account,
// so a key alone needs no file. Opened through secrets.file; an expired
// OAuth token is refreshed and written back to this file only.
//
// Errors name the file and the problem, never a credential value, and
// carry `failure` (provider.ts): 'auth' when only a human fixes it
// (log in, fix the file), 'temporary' when trying again may work,
// 'limited' (with retryAt) when every account is rate limited.
//
// Several entries of a provider are accounts: subscriptions (OAuth
// tokens) ranked by provider-wide usage, then API keys in file order,
// the environment's last. A key is paid per token, so it is used only
// while no subscription is usable (auth.fallback tells the session so);
// a key that runs out of credits is set aside like a broken login
// (auth.spent). A turn stays on one account until limited
// for the model (limits.ts) or its login breaks, so a 429 rotates. A
// login is broken when its refresh token is rejected (invalid_grant: typically
// a copied file where another home already rotated the token) or its
// fresh token is rejected again. Broken is remembered by a hash of the
// credentials, so it ends by itself when the file gets new ones; while
// every account is broken the session is blocked on login, watching the
// file (changed()).

import { existsSync, statSync } from 'fs'
import { accountSelect, type AccountState } from './account-select.ts'
import { clock } from './clock.ts'
import { limits } from './limits.ts'
import { liveFiles } from './live-file.ts'
import { paths } from './paths.ts'
import { secrets } from './secrets.ts'
import { usage } from './usage.ts'
import { authRefresh } from './auth-refresh.ts'
import { usageWindows } from '../common/usage-windows.ts'

// `accountId`: the ChatGPT account an OpenAI entry was saved with.
// `type: 'sdk'` carries a Claude Code login folder path (CLAUDE_CONFIG_DIR).
export type Credential = {
	type: 'token' | 'api-key' | 'sdk'
	value: string
	email?: string
	account: string
	accountId?: string
}
type Failure = 'auth' | 'temporary' | 'limited'
// The providers whose logins live in the credentials file. OpenCode Go
// has API keys only (/login opencode adds one per key, api-keys.ts).
export type Kind = 'anthropic' | 'openai' | 'opencode-go'

type Entry = Record<string, any>

// The Codex CLI's, which the old Hal's /login chatgpt used too.
export const OPENAI_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'

// What every message asking the user to log in says.
export const LOG_IN = 'run /login claude or set ANTHROPIC_API_KEY'
const LOG_INS: Record<Kind, string> = {
	anthropic: LOG_IN,
	openai: 'run /login chatgpt or set OPENAI_API_KEY',
	'opencode-go': 'run /login opencode or set OPENCODE_API_KEY',
}
const ENV: Record<Kind, string> = {
	anthropic: 'ANTHROPIC_API_KEY',
	openai: 'OPENAI_API_KEY',
	'opencode-go': 'OPENCODE_API_KEY',
}

function tokenUrl(): string {
	return 'https://auth.openai.com/oauth/token'
}

// A JWT's claims (OpenAI tokens carry the ChatGPT account and scopes);
// null if it is not one. Never verified: only read for routing.
export function jwtClaims(token: string): Record<string, any> | null {
	try {
		let part = token.split('.')[1]!
		let v = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')))
		return v && typeof v === 'object' ? v : null
	} catch {
		return null
	}
}

// Refresh this long before expiry, so a token cannot lapse mid-request.
function refreshMarginMs(): number {
	return 60_000
}

function refreshTimeoutMs(): number {
	return 30_000
}

function fail(message: string, failure: Failure = 'auth'): Error {
	return Object.assign(new Error(`${paths.display(paths.authFile())}: ${message}`), { failure })
}

// The live file for the current home; reopened if the home changes.
function store(): Entry {
	let path = paths.authFile()
	if (auth.state.store && auth.state.path === path) return auth.state.store
	auth.close()
	if (auth.state.memoPath !== path) {
		auth.state.memoPath = path
		auth.state.broken.clear()
		auth.state.told.clear()
		auth.state.stale.clear()
		auth.state.retried.clear()
		auth.state.chosen.clear()
		auth.state.picked.clear()
	}
	if (!existsSync(path)) throw fail(`missing; ${LOG_IN}`)
	// liveFile's own errors name the file and never quote its content.
	try {
		auth.state.store = secrets.file(path, {})
	} catch (e: any) {
		throw Object.assign(e, { failure: 'auth' })
	}
	auth.state.path = path
	return auth.state.store
}

type Account = { entry: Entry; name: string; replace: (next: Entry) => void }

// Every account of `kind` in order: the file's (if there is one), then
// the environment's key. Throws when there is none.
function all(kind: Kind = 'anthropic'): { data: Entry; list: Account[] } {
	let data = existsSync(paths.authFile()) ? auth.store() : {}
	let list = auth.accounts(data, kind)
	let key = auth.envKey(kind)
	if (usable(key)) list.push({ entry: { apiKey: key }, name: ENV[kind], replace: () => {} })
	if (!list.length) throw fail(`no ${kind} login; ${LOG_INS[kind]}`)
	return { data, list }
}

// Every entry of `kind` in the file holding a credential, in order.
function accounts(data: Entry, kind: Kind = 'anthropic'): Account[] {
	let raw = data[kind]
	if (raw === undefined) return []
	let list = Array.isArray(raw) ? raw : [raw]
	let out: Account[] = []
	for (let i = 0; i < list.length; i++) {
		let entry = list[i]
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
		let ok =
			kind === 'anthropic'
				? usable(entry.claudeSdk) || usable(entry.apiKey)
				: usable(entry.accessToken) || usable(entry.apiKey)
		if (!ok) continue
		let replace = Array.isArray(raw) ? (next: Entry) => (raw[i] = next) : (next: Entry) => (data[kind] = next)
		let name = auth.accountName(kind, entry, i)
		out.push({ entry, name, replace })
	}
	return out
}

// An account's name, which keys its limits and session choice. OpenCode
// Go keys are named by a short hash of the key, so removing one key
// cannot move its limits onto another (positions shift).
function accountName(kind: string, entry: Entry, i: number): string {
	if (usable(entry.email)) return entry.email
	if (kind === 'anthropic' && usable(entry.claudeSdk)) return entry.claudeSdk
	if (kind === 'opencode-go' && usable(entry.apiKey) && !usable(entry.accessToken))
		return `key ${Bun.hash(entry.apiKey).toString(16).padStart(16, '0').slice(-6)}`
	return `account ${i + 1}`
}

function usable(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0
}

function isSubscription(entry: Entry | undefined): boolean {
	return usable(entry?.accessToken) || usable(entry?.claudeSdk)
}

// Identifies an entry's credentials without keeping them.
function fingerprint(entry: Entry): string {
	let base = `${entry.refreshToken ?? ''}\n${entry.accessToken ?? ''}\n${entry.apiKey ?? ''}`
	return String(Bun.hash(entry.claudeSdk ? `${base}\n${entry.claudeSdk}` : base))
}

// Whom a request is for: a session stays on the account it used last
// (the prompt cache is per account) until that one is limited or
// broken. Re-picking the least used every turn would flip between
// evenly used accounts, since the one just used is then the busier.
// Kept in memory only: a restart may pick again.
export type For = { session?: string }

// A subscription login, as opposed to a pay-per-token API key.
const subscription = (a: Account): boolean => isSubscription(a.entry)

// One replaceable account chooser for local.ts. Its default ranks the
// subscriptions by usage.order(), the session's own first while
// usage.keeps() (or always when rotation is off), then API keys in order:
// a key has no usage windows, so ranked with them it would always look
// least used.
function pickAccount(kind: Kind, list: Account[], who: For = {}): Account[] {
	let out = usage.order(kind, list.filter(subscription), (a) => a.name)
	let mine = who.session ? auth.state.chosen.get(`${kind} ${who.session}`) : undefined
	let i = out.findIndex((a) => a.name === mine)
	if (i > 0 && usage.keeps(kind, mine!, out[0]!.name)) out.unshift(...out.splice(i, 1))
	out.push(...list.filter((a) => !subscription(a)))
	if (!accountSelect.rotates(kind) && mine) {
		let k = out.findIndex((a) => a.name === mine)
		if (k > 0) out.unshift(...out.splice(k, 1))
	}
	// An account picked with /account goes first, whatever its usage.
	let picked = who.session ? auth.state.picked.get(`${kind} ${who.session}`) : undefined
	let j = out.findIndex((a) => a.name === picked)
	if (j > 0) out.unshift(...out.splice(j, 1))
	return out
}

type Skip = { kind: 'broken' | 'refused'; message: string }

function checkAccount(kind: Kind, account: Account, model?: string): AccountState<Skip> {
	let why = auth.state.broken.get(fingerprint(account.entry))
	if (why) return { skip: { kind: 'broken', message: why } }
	let refusal = model ? limits.refusal(limits.key(`${kind}/${model}`, account.name)) : undefined
	if (refusal) return { skip: { kind: 'refused', message: refusal } }
	let until = model ? limits.on(`${kind}/${model}`, account.name) : 0
	return until ? { limited: until } : undefined
}

// Copies an explicit /account pick (or the current account when rotation is
// off) onto a child session (new tab, fork, spawn).
function inherit(kind: Kind, from: string, to: string): void {
	let fromKey = `${kind} ${from}`
	let toKey = `${kind} ${to}`
	let picked = auth.state.picked.get(fromKey)
	if (picked) {
		auth.state.picked.set(toKey, picked)
		return
	}
	if (!accountSelect.rotates(kind)) {
		let chosen = auth.state.chosen.get(fromKey)
		if (chosen) auth.state.chosen.set(toKey, chosen)
	}
}

// The account pick() would try or wait on next, without mutating state
// (used by stats.plan).
function next(kind: Kind, model: string, who: For = {}, list = auth.all(kind).list): Account | undefined {
	return accountSelect.select(auth.pickAccount(kind, list, who), accountSelect.rotates(kind), (a) =>
		checkAccount(kind, a, model),
	).next
}

// A valid credential of `kind`, refreshing an expired token first, from
// the first eligible account neither broken nor limited for `model`.
// Concurrent callers share one refresh.
async function pick(kind: Kind, model?: string, who: For = {}): Promise<Credential> {
	let { data, list } = auth.all(kind)
	let order = auth.pickAccount(kind, list, who)
	let rotate = accountSelect.rotates(kind)
	let choice = accountSelect.select(order, rotate, (a) => checkAccount(kind, a, model))
	let problems: string[] = []
	let refused = false
	// Why each subscription passed over was, for the fallback notice.
	let skipped: string[] = []
	for (let { account, state } of choice.entries) {
		if (state && 'skip' in state) {
			if (state.skip.kind === 'broken') {
				problems.push(state.skip.message)
				if (subscription(account)) skipped.push(`${account.name}: ${state.skip.message}`)
				auth.tellBroken(kind, account, state.skip.message, who)
			} else {
				refused = true
				problems.push(`${account.name}: ${state.skip.message}`)
				if (subscription(account)) skipped.push(`${account.name}: ${state.skip.message}`)
			}
			continue
		}
		if (state && 'limited' in state) {
			if (subscription(account)) {
				let { clients } = require('./clients.ts') as typeof import('./clients.ts')
				let zone = who.session ? clients.timezone(who.session) : undefined
				skipped.push(
					`${account.name}: rate limited until ${usageWindows.reset(new Date(state.limited).toISOString(), clock.now(), zone)}`,
				)
			}
			continue
		}
		try {
			let cred = await auth.credential(data, account, kind)
			if (who.session) {
				let key = `${kind} ${who.session}`
				let before = auth.state.chosen.get(key)
				auth.state.chosen.set(key, account.name)
				if (auth.state.picked.get(key) !== account.name) auth.state.picked.delete(key)
				if (cred.type === 'api-key' && before !== account.name && skipped.length) {
					// A notice that cannot be written must not cost the request.
					try {
						auth.fallback(
							who.session,
							`using ${account.name}, a paid API key: no ${kind} subscription is usable (${skipped.join('; ')})`,
						)
					} catch {}
				}
			}
			return cred
		} catch (e: any) {
			if (e?.failure !== 'auth') throw e
			auth.state.broken.set(fingerprint(account.entry), e.message)
			problems.push(e.message)
			auth.tellBroken(kind, account, e.message, who)
		}
	}
	if (choice.wait) {
		let message = rotate
			? `every usable ${kind} account is rate limited for ${model}`
			: accountSelect.waitMessage({
					headline: `${kind} is rate limited for ${model}`,
					all: list,
					limited: choice.limited,
					slot: (b) => auth.slot(kind, list.indexOf(b)),
					free: (b) => !checkAccount(kind, b, model),
					session: who.session,
				})
		throw Object.assign(fail(message, 'limited'), { retryAt: choice.wait.until })
	}
	throw Object.assign(new Error(problems.join('; ')), { failure: refused ? undefined : 'auth' })
}

// A broken login is never skipped silently: each session that passes it
// over is told once per broken credential, with the provider's error.
function tellBroken(kind: Kind, account: Account, why: string, who: For): void {
	if (!who.session) return
	let key = `${who.session} ${fingerprint(account.entry)}`
	if (auth.state.told.has(key)) return
	auth.state.told.add(key)
	// A notice that cannot be written must not cost the request.
	try {
		auth.broke(who.session, `${kind} login ${account.name} is not working, so requests skip it: ${why}`)
	} catch {}
}

async function credential(
	data: Entry,
	{ entry, name, replace }: Account,
	kind: Kind = 'anthropic',
): Promise<Credential> {
	let email = typeof entry.email === 'string' ? entry.email : undefined
	let base = { email, account: name, ...(usable(entry.accountId) && { accountId: entry.accountId }) }
	if (kind === 'anthropic' && usable(entry.claudeSdk))
		return { type: 'sdk', value: paths.claudeSdkDir(entry.claudeSdk), ...base }
	if (!usable(entry.accessToken)) return { type: 'api-key', value: entry.apiKey, ...base }
	if (entry.expires !== undefined && typeof entry.expires !== 'number') throw fail(`${kind} expires is not a number`)
	let stale = auth.state.stale.has(fingerprint(entry))
	if (!stale && (entry.expires === undefined || clock.now() < entry.expires - auth.refreshMarginMs())) {
		return { type: 'token', value: entry.accessToken, ...base }
	}
	if (!usable(entry.refreshToken))
		throw fail(`${kind} token ${stale ? 'rejected' : 'expired'} and there is no refreshToken; ${LOG_INS[kind]}`)
	let key = `${kind}:${name}`
	let pending = auth.state.refreshing.get(key)
	if (!pending) {
		pending = auth.refresh(data, entry, replace, kind).finally(() => auth.state.refreshing.delete(key))
		auth.state.refreshing.set(key, pending)
	}
	return { type: 'token', value: await pending, ...base }
}

// The API rejected the account's token (401). Refresh it once; if that
// already happened lately, the login is broken.
function rejected(name: string, kind: Kind = 'anthropic'): string | void {
	let { list } = auth.all(kind)
	let account = list.find((a) => a.name === name)
	if (!account) return
	let fp = fingerprint(account.entry)
	let key = `${kind}:${name}`
	let last = auth.state.retried.get(key)
	if (usable(account.entry.claudeSdk)) {
		let dir = paths.display(paths.claudeSdkDir(account.entry.claudeSdk))
		auth.state.broken.set(
			fp,
			fail(
				`Claude login for ${name} is not signed in or was rejected; run /login claude ${account.entry.claudeSdk} (folder ${dir})`,
			).message,
		)
		if (list.length === 1) return `Run /login claude ${account.entry.claudeSdk} (folder ${dir}).`
		return
	}
	if (usable(account.entry.refreshToken) && (last === undefined || clock.now() - last > auth.retryRejectedMs)) {
		auth.state.retried.set(key, clock.now())
		auth.state.stale.add(fp)
	} else
		auth.state.broken.set(fp, fail(`${kind} credentials for ${name} were rejected (401); ${LOG_INS[kind]}`).message)
}

// The provider says the account has no credits left (a paid key, out of
// money): set it aside like a broken login, until its entry changes.
function spent(name: string, kind: Kind = 'anthropic'): void {
	let account = auth.all(kind).list.find((a) => a.name === name)
	if (account) auth.state.broken.set(fingerprint(account.entry), `${name} has no credits left`)
}

// Resolves when the credentials file changes (appears, is replaced or
// edited), a /login ends (auth.state.logins; one that failed blocks
// again at once) or `signal` aborts: what a session blocked on login
// waits for. Polls, so a missing file or directory needs no watcher;
// then reopens the file so the next call reads what is there now.
async function changed(signal?: AbortSignal): Promise<void> {
	let look = () => {
		try {
			let st = statSync(paths.authFile())
			return `${auth.state.logins}:${st.mtimeMs}:${st.size}:${st.ino}`
		} catch {
			return `${auth.state.logins}:none`
		}
	}
	let before = look()
	while (!signal?.aborted) {
		await clock.sleep(auth.pollMs, signal)
		if (look() !== before) {
			auth.close()
			return
		}
	}
}

// Write pending changes and stop watching. The next call reopens.
function close(): void {
	let s = auth.state.store
	auth.state.store = null
	auth.state.path = ''
	if (s) liveFiles.close(s)
}

export const auth = {
	tokenUrl,
	usable,
	isSubscription,
	fingerprint,
	refreshMarginMs,
	refreshTimeoutMs,
	// How often a session blocked on login looks at the credentials file.
	pollMs: 2000,
	// A rejected token is refreshed at most this often per account.
	retryRejectedMs: 10 * 60_000,
	// The environment's API key: the account after the file's.
	envKey: (kind: Kind = 'anthropic'): string | undefined => process.env[ENV[kind]],
	logIn: (kind: Kind): string => LOG_INS[kind],
	store,
	all,
	accounts,
	accountName,
	pickAccount,
	checkAccount,
	// The id /status shows and /logout takes: the provider's letter and
	// the account's position in all() (a1, o3, g2, y1).
	slot: (kind: Kind | 'agy', i: number): string =>
		`${{ anthropic: 'a', openai: 'o', 'opencode-go': 'g', agy: 'y' }[kind]}${i + 1}`,
	inherit,
	next,
	pick,
	anthropic: (model?: string, who?: For) => auth.pick('anthropic', model, who),
	openai: (model?: string, who?: For) => auth.pick('openai', model, who),
	credential,
	rejected,
	spent,
	// Tells session `id` it now runs on a paid key; slash.ts writes it
	// into the transcript.
	fallback: (_id: string, _text: string): void => {},
	// Tells session `id` a login is broken; slash.ts writes it as an error.
	broke: (_id: string, _text: string): void => {},
	tellBroken,
	changed,
	refresh: (...args: Parameters<typeof authRefresh.refresh>): Promise<string> => authRefresh.refresh(...args),
	fail,
	close,
	state: {
		store: null as Entry | null,
		path: '',
		// Refreshes in flight, per account, shared by concurrent callers.
		refreshing: new Map<string, Promise<string>>(),
		// The file the memory below is about; forgotten for another home.
		memoPath: '',
		// Fingerprints of broken logins, with why; of rejected tokens to refresh.
		broken: new Map<string, string>(),
		// "<session> <fingerprint>": broken logins each session was told of.
		told: new Set<string>(),
		stale: new Set<string>(),
		// When each account's rejected token was last refreshed.
		retried: new Map<string, number>(),
		// "kind session" -> the account the session's turn is on.
		chosen: new Map<string, string>(),
		// "kind session" -> the account /account picked, until rotation leaves it.
		picked: new Map<string, string>(),
		// Counts ended /login attempts, so blocked sessions look again.
		logins: 0,
	},
}
