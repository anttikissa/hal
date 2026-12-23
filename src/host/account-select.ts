// Shared account-selection decision for multi-account providers: pick the
// first usable candidate in preference order, or the limited one whose
// reset arrives first. With Provider.rotateAccounts false, only the
// session's account (order[0]) is considered.

import { usageWindows } from '../common/usage-windows.ts'
import { clock } from './clock.ts'

export type AccountState<R = string> = undefined | { limited: number } | { skip: R }

export type AccountChoice<T, R = string> = {
	entries: { account: T; state: AccountState<R> }[]
	usable: T[]
	limited: { account: T; until: number }[]
	wait?: { account: T; until: number }
	next?: T
}

// Whether `kind` hands a session to another account when the current one
// is rate limited, broken or held (Provider.rotateAccounts; default true).
function rotates(kind: string): boolean {
	let { provider } = require('./provider.ts') as typeof import('./provider.ts')
	return provider.state.providers[kind]?.rotateAccounts !== false
}

// Decides the next account for requests and status.
function select<T, R = string>(
	order: T[],
	rotate: boolean,
	check: (account: T) => AccountState<R>,
): AccountChoice<T, R> {
	let candidates = rotate ? order : order.slice(0, 1)
	let entries: { account: T; state: AccountState<R> }[] = []
	let usable: T[] = []
	let limited: { account: T; until: number }[] = []
	let wait: { account: T; until: number } | undefined
	for (let account of candidates) {
		let state = check(account)
		entries.push({ account, state })
		if (!state) usable.push(account)
		else if ('limited' in state) {
			limited.push({ account, until: state.limited })
			if (!wait || state.limited < wait.until) wait = { account, until: state.limited }
		}
	}
	return { entries, usable, limited, wait, next: usable[0] ?? wait?.account }
}

// Formats the waiting-on-quota error for `limited` accounts, with a blank line
// before `/account` switch instructions for any account that is free now.
function waitMessage<T extends { name: string }>(opts: {
	headline: string
	all: T[]
	limited: { account: T; until: number }[]
	slot: (account: T) => string
	free: (account: T) => boolean
	session?: string
}): string {
	let { clients } = require('./clients.ts') as typeof import('./clients.ts')
	let zone = opts.session ? clients.timezone(opts.session) : undefined
	let when = opts.limited.map(
		(l) =>
			`${opts.slot(l.account)} ${l.account.name} until ${usageWindows.reset(new Date(l.until).toISOString(), clock.now(), zone)}`,
	)
	let head = `${opts.headline}: ${when.join(', ')}`
	let out = new Set(opts.limited.map((l) => l.account))
	let avail = opts.all.filter((a) => !out.has(a) && opts.free(a))
	if (!avail.length) return head
	if (avail.length === 1) {
		let a = avail[0]!
		return `${head}\n\n/account switches to ${opts.slot(a)} ${a.name}`
	}
	let lines = avail.map((a) => `/account ${opts.slot(a)} switches to ${a.name}`)
	return `${head}\n\n${lines.join('\n')}`
}

// Copies a parent session's account choice onto a new child session (new tab,
// fork, spawn) for `model`'s provider.
function inherit(from: string, to: string, model: string): void {
	let kind = model.split('/')[0]
	if (kind === 'agy') {
		let { agyAccounts } = require('./agy-accounts.ts') as typeof import('./agy-accounts.ts')
		agyAccounts.inherit(from, to)
	} else if (kind === 'anthropic' || kind === 'openai' || kind === 'opencode-go') {
		let { auth } = require('./auth.ts') as typeof import('./auth.ts')
		auth.inherit(kind, from, to)
	}
}

export const accountSelect = { rotates, select, waitMessage, inherit }
