// Provider rate limits, model access refusals and verification holds,
// per model and account. Kept in state/limits.ason so account rotation
// remembers them across restarts; access refusals and verification holds
// never appear as quota deadlines.

import { auth, type Kind } from './auth.ts'
import { liveFiles } from './live-file.ts'
import { paths } from './paths.ts'
import { clock } from './clock.ts'
import { usage } from './usage.ts'

export type VerifyHold = { verify: string; url?: string }
type Limit = string | { until: string; refusal: string } | VerifyHold

function isVerify(entry: Limit | undefined): entry is VerifyHold {
	return !!entry && typeof entry !== 'string' && 'verify' in entry
}

// "provider/model" or "provider/model account".
function key(modelId: string, account?: string): string {
	return account ? `${modelId} ${account}` : modelId
}

// The latest quota deadline on the model or its shared account.
function on(modelId: string, account: string): number {
	return Math.max(limits.until(key(modelId, account)), limits.until(key(modelId.split('/')[0]!, account)))
}

// The live file for the current home; reopened if the home changes.
function store(): Record<string, Limit> {
	let path = `${paths.stateDir()}/limits.ason`
	if (limits.state.store && limits.state.path === path) return limits.state.store
	limits.close()
	limits.state.store = liveFiles.liveFile(path, {}, { watch: false, mode: 0o600 })
	limits.state.path = path
	return limits.state.store
}

// Until when (epoch ms) `key` is limited; 0 if it is not.
function until(key: string): number {
	let entry = limits.store()[key]
	let at = Date.parse(typeof entry === 'string' ? entry : '')
	return at > clock.now() ? at : 0
}

// The complete access error while its account/model cooldown is active.
function refusal(key: string): string | undefined {
	let entry = limits.store()[key]
	return entry && typeof entry !== 'string' && 'refusal' in entry && Date.parse(entry.until) > clock.now()
		? entry.refusal
		: undefined
}

// Persistent verification hold (no reset time: stays until verified or a
// later request succeeds).
function verify(key: string): { message: string; url?: string } | undefined {
	let entry = limits.store()[key]
	return isVerify(entry) ? { message: entry.verify, ...(entry.url && { url: entry.url }) } : undefined
}

function setVerify(key: string, message: string, url?: string): void {
	limits.store()[key] = { verify: message, ...(url && { url }) }
}

function clearVerify(key: string): boolean {
	let data = limits.store()
	if (!isVerify(data[key])) return false
	delete data[key]
	return true
}

// Records a limit; forgets ones already over (verification holds stay).
function set(key: string, at: number, refusal?: string): void {
	let data = limits.store()
	for (let [k, v] of Object.entries(data)) {
		if (isVerify(v)) continue
		if (!(Date.parse(typeof v === 'string' ? v : v.until) > clock.now())) delete data[k]
	}
	if (at > clock.now()) {
		let until = new Date(at).toISOString()
		data[key] = refusal === undefined ? until : { until, refusal }
	}
}

// Whether a key limits `kind`: a model ("openai/m a@x") or a whole
// subscription account ("openai a@x").
function ofKind(key: string, kind: string): boolean {
	return key.startsWith(`${kind}/`) || key.startsWith(`${kind} `)
}

// Drops every limit on one account of a provider: a fresh login is new
// evidence that outdates them (a plan refusal before an upgrade).
// Drops the account's skips; true if there were any.
function forget(kind: string, account: string, refusals = true): boolean {
	let data = limits.store()
	let keys = Object.keys(data).filter(
		(k) => limits.ofKind(k, kind) && k.endsWith(` ${account}`) && (refusals || typeof data[k] === 'string'),
	)
	for (let k of keys) delete data[k]
	return keys.length > 0
}

// Until when (epoch ms) every account that could run `modelId` is rate
// limited; 0 if one is free now. Tells spawn and inspect which models
// would only wait. A provider without accounts has one key per model.
function modelUntil(modelId: string): number {
	let kind = modelId.split('/')[0]!
	let names: string[] = []
	if (kind === 'anthropic' || kind === 'openai' || kind === 'opencode-go') {
		try {
			names = auth.all(kind as Kind).list.map((a) => a.name)
		} catch {} // no login: the turn reports that
	} else if (kind === 'agy') {
		try {
			let { agyAccounts } = require('./agy-accounts.ts') as typeof import('./agy-accounts.ts')
			names = agyAccounts.list().map((a) => a.name)
		} catch {}
	}
	// An account is out until its recorded 429 ends or, when a usage
	// window it shares across models is spent, until that window resets.
	let spent = (n: string) => {
		let t = usage.tightest(kind, n)
		return t.used >= 100 && Number.isFinite(t.resets) ? t.resets : 0
	}
	let untils = names.length
		? names.map((n) => Math.max(limits.on(modelId, n), spent(n)))
		: [limits.until(limits.key(modelId))]
	return untils.includes(0) ? 0 : Math.min(...untils)
}

function close(): void {
	let s = limits.state.store
	limits.state.store = null
	limits.state.path = ''
	if (s) liveFiles.close(s)
}

export const limits = {
	key,
	store,
	until,
	on,
	modelUntil,
	refusal,
	verify,
	setVerify,
	clearVerify,
	set,
	ofKind,
	forget,
	close,
	state: { store: null as Record<string, Limit> | null, path: '' },
}
