// Several Google accounts for agy, recorded as non-secret references in
// secrets/auth.ason (`agy`: `{ email, keychain: true }` for agy's own
// Keychain login, or `{ email, geminiDir }` where agy stores its token
// file via AGY_CLI_FORCE_FILE_TOKEN_STORAGE + --gemini-dir). Hal stores no Google secrets.
// A session stays on its account. Out of quota, the turn waits for the
// reset or an /account switch; it rotates to another account only when
// the provider sets rotateAccounts (providers/agy.ts; task xbp).
import { existsSync } from 'fs'
import { isAbsolute, resolve } from 'path'
import { accountSelect } from './account-select.ts'
import { auth } from './auth.ts'
import { limits } from './limits.ts'
import { liveFiles } from './live-file.ts'
import { paths } from './paths.ts'
import { secrets } from './secrets.ts'
import { agyPrompt } from './agy-prompt.ts'

type Entry = Record<string, any>

// `geminiDir` is undefined for agy's own Keychain login (`keychain: true`).
export type AgyAccount = {
	name: string
	email?: string
	geminiDir?: string
	keychain?: true
	entry: Entry
}

function resolveDir(dir: string): string {
	return isAbsolute(dir) ? dir : resolve(paths.home(), dir)
}

function all(): { data: Entry; list: AgyAccount[] } {
	let data: Entry = existsSync(paths.authFile()) ? auth.store() : {}
	let raw = data.agy
	if (raw === undefined) return { data, list: [] }
	let entries = Array.isArray(raw) ? raw : [raw]
	let list: AgyAccount[] = []
	for (let i = 0; i < entries.length; i++) {
		let entry = entries[i]
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
		let keychain = entry.keychain === true
		let dir = auth.usable(entry.geminiDir) ? entry.geminiDir : undefined
		if (!keychain && !dir) continue
		let email = auth.usable(entry.email) ? entry.email : undefined
		let name = email ?? (keychain ? 'keychain' : `account ${i + 1}`)
		list.push({
			name,
			...(email && { email }),
			...(dir && { geminiDir: resolveDir(dir) }),
			...(keychain && !dir && { keychain: true }),
			entry,
		})
	}
	if (!list.length) throw auth.fail('agy entry has no geminiDir or keychain')
	return { data, list }
}

function list(): AgyAccount[] {
	return agyAccounts.all().list
}

// The account of the agy session in agy.ason.
function saved(session: string): string | undefined {
	let data = agyPrompt.loadSaved(session)
	return data.account
}

function verifyOf(account: string): { message: string; url?: string } | undefined {
	return limits.verify(limits.key('agy', account))
}

function needsVerification(account: string, message: string, url?: string, session?: string): void {
	limits.setVerify(limits.key('agy', account), message, url)
	if (session && accountSelect.rotates('agy') && state.picked.get(session) === account) state.picked.delete(session)
}

function verified(account: string): void {
	limits.clearVerify(limits.key('agy', account))
}

// Whether `account` has quota for `model` and no verification hold.
function free(model: string, account: string): boolean {
	return !limits.on(`agy/${model}`, account) && !agyAccounts.verifyOf(account)
}

function hasOther(excluding: string): boolean {
	return agyAccounts.list().some((a) => a.name !== excluding && !agyAccounts.verifyOf(a.name))
}

// Accounts in preference order for `session`: /account pick, else last
// used (agy.ason survives restarts), else first in auth.ason.
function ordered(all: AgyAccount[], session?: string): { order: AgyAccount[]; picked?: string } {
	let picked = session ? state.picked.get(session) : undefined
	let mine = picked ?? (session ? (state.chosen.get(session) ?? saved(session)) : undefined)
	let first = all.find((b) => b.name === mine) ?? all[0]!
	return { order: [first, ...all.filter((b) => b !== first)], picked }
}

function choose(accounts: AgyAccount[], model: string, session?: string) {
	let rotate = accountSelect.rotates('agy')
	let { order, picked } = ordered(accounts, session)
	let choice = accountSelect.select(order, rotate, (a) => {
		// Skip held accounts while rotating; /account's pick is tried anyway
		// so verifying in a browser can clear it.
		if (rotate && agyAccounts.verifyOf(a.name) && a.name !== picked) return { skip: 'verify' }
		let until = limits.on(`agy/${model}`, a.name)
		return until ? { limited: until } : undefined
	})
	return { order, picked, choice }
}

// The session's account for its next request, without mutating state
// (used by stats.plan): first usable candidate, else earliest-reset
// limited, else the session's account when every candidate is held.
function next(model: string, session?: string): AgyAccount | undefined {
	let accounts = agyAccounts.list()
	if (!accounts.length) return undefined
	let { order, choice } = choose(accounts, model, session)
	return choice.next ?? order[0]
}

// The session's current account name for /status (* marker).
function selected(session: string): string | undefined {
	let accounts = agyAccounts.list()
	return accounts.length ? ordered(accounts, session).order[0]!.name : undefined
}

function setPicked(session: string, account: string): void {
	state.picked.set(session, account)
	agyPrompt.saveAccount(session, account)
}

// Copies `from`'s agy account onto a child session (new tab, fork, spawn) so
// it stays on the same login instead of falling back to the first in auth.ason.
function inherit(from: string, to: string): void {
	let picked = state.picked.get(from)
	if (picked) {
		setPicked(to, picked)
		return
	}
	let mine = state.chosen.get(from) ?? saved(from)
	if (!mine) return
	state.chosen.set(to, mine)
	agyPrompt.saveAccount(to, mine)
}

// The session's account for a request. Throws `limited` when every
// candidate is out of quota, naming /account switches to accounts with
// quota.
function pick(model: string, session?: string): AgyAccount {
	let accounts = agyAccounts.list()
	if (!accounts.length) throw auth.fail('no agy login; run /login agy')
	let { order, picked, choice } = choose(accounts, model, session)
	if (choice.usable.length) {
		let a = choice.usable[0]!
		if (session) {
			state.chosen.set(session, a.name)
			if (picked && picked !== a.name) state.picked.delete(session)
		}
		return a
	}
	if (choice.wait) {
		let message = accountSelect.waitMessage({
			headline: `agy is out of quota for ${model}`,
			all: accounts,
			limited: choice.limited,
			slot: (b) => auth.slot('agy', accounts.indexOf(b)),
			free: (b) => agyAccounts.free(model, b.name),
			session,
		})
		throw Object.assign(new Error(message), { failure: 'limited', retryAt: choice.wait.until })
	}
	// Every account needs verification: try the first so a verified user can recover.
	let a = order[0]!
	if (session) state.chosen.set(session, a.name)
	return a
}

// Adds or updates `{ email, geminiDir }` in secrets/auth.ason (creating the
// file if needed) and clears prior limits and verification holds for it.
function save(email: string, geminiDir: string): void {
	let path = paths.authFile()
	let created = !existsSync(path)
	let data: Entry = created ? secrets.file(path, {}, { watch: false }) : auth.store()
	let old = data.agy
	let entries: Entry[] = old === undefined ? [] : Array.isArray(old) ? old : [old]
	let same = entries.findIndex((e) => e?.email === email)
	let nextEntry = { email, geminiDir }
	if (same >= 0) entries[same] = nextEntry
	else entries.push(nextEntry)
	data.agy = entries.length === 1 ? entries[0] : entries
	liveFiles.save(data)
	if (created) liveFiles.close(data)
	limits.forget('agy', email)
}

// Backfills `email` on an unnamed agy entry (e.g. `{ keychain: true }`) once
// agy reports the signed-in email in its ACP log.
function learnEmail(account: AgyAccount, email: string): boolean {
	if (account.email || !email.includes('@') || !existsSync(paths.authFile())) return false
	let { data, list: accounts } = agyAccounts.all()
	let found = accounts.find((a) =>
		account.geminiDir ? a.geminiDir === account.geminiDir : a.keychain && account.keychain,
	)
	if (!found || found.email) return false
	found.entry.email = email
	liveFiles.save(data)
	for (let map of [state.chosen, state.picked]) {
		for (let [k, v] of map) if (v === account.name) map.set(k, email)
	}
	account.email = email
	account.name = email
	return true
}

// agy's notice for a spent quota, sent as the turn's text: "⚠ Individual
// quota reached. ... Resets in 1h35m49s."
const quotaText = /^\s*⚠\s*(Individual quota reached\.[^\n]*?Resets in ((?:\d+h)?(?:\d+m)?(?:\d+s)?)\.)\s*$/

// The notice's message and seconds to reset; undefined for other text.
function quota(text: string): { message: string; resetsIn: number } | undefined {
	let m = quotaText.exec(text)
	if (!m) return undefined
	let part = (unit: string) => Number(new RegExp(`(\\d+)${unit}`).exec(m![2]!)?.[1] ?? 0)
	return { message: m[1]!, resetsIn: part('h') * 3600 + part('m') * 60 + part('s') }
}

const state = {
	// session -> the account /account picked.
	picked: new Map<string, string>(),
	// session -> the account its last request ran on.
	chosen: new Map<string, string>(),
}

export const agyAccounts = {
	all,
	list,
	pick,
	next,
	selected,
	setPicked,
	inherit,
	verifyOf,
	free,
	needsVerification,
	verified,
	hasOther,
	save,
	learnEmail,
	quota,
	state,
}
