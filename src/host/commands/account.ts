// /account: this session moves to a chosen login of its model's provider,
// or to the next one. Providers with rotateAccounts still leave it once
// it is rate limited, broken or held (auth.ts, agy-accounts.ts).

import { agyAccounts } from '../agy-accounts.ts'
import { auth, type Kind } from '../auth.ts'
import type { SlashCommand } from '../commands.ts'
import { host } from '../host.ts'
import { sessions } from '../sessions.ts'
import { stats } from '../stats.ts'

function kindOf(model: string): Kind | 'agy' | undefined {
	let kind = model.split('/')[0]
	return kind === 'anthropic' || kind === 'openai' || kind === 'opencode-go' || kind === 'agy' ? kind : undefined
}

// Ids and names of the kind's accounts, using the slot ids /status shows,
// and whether each can serve `model` now.
function accounts(kind: Kind | 'agy', model = ''): { id: string; name: string; free: boolean }[] {
	if (kind === 'agy')
		return agyAccounts
			.list()
			.map((a, i) => ({ id: auth.slot('agy', i), name: a.name, free: agyAccounts.free(model, a.name) }))
	return auth
		.all(kind)
		.list.map((a, i) => ({ id: auth.slot(kind, i), name: a.name, free: !auth.checkAccount(kind, a, model) }))
}

// The session's current and /account-picked account of the kind.
function choices(
	kind: Kind | 'agy',
	sessionId: string,
	model: string,
): { picked: Map<string, string>; key: string; now: string } {
	if (kind === 'agy')
		return { picked: agyAccounts.state.picked, key: sessionId, now: agyAccounts.selected(sessionId) ?? '' }
	let key = `${kind} ${sessionId}`
	let now =
		auth.state.picked.get(key) ??
		auth.state.chosen.get(key) ??
		auth.next(kind, model, { session: sessionId })?.name ??
		''
	return { picked: auth.state.picked, key, now }
}

export const command: SlashCommand = {
	help: () =>
		"/account <id> moves this session to that login of its model's provider (ids as /status shows: a2, o1, g1, y1), from the next request. Without an id it moves to the next login with quota, else to the next login.",
	complete: (args, ctx) => {
		let kind = kindOf(ctx.model)
		if (!kind) return []
		return accounts(kind)
			.map((a) => ({ value: a.id, description: a.name }))
			.filter((o) => o.value.startsWith(args.trim()))
	},
	run(args, _answers, ctx) {
		let kind = kindOf(ctx.model)
		if (!kind) return { error: `${ctx.model} has no accounts to switch` }
		let model = ctx.model.slice(kind.length + 1)
		let list = accounts(kind, model)
		if (!list.length) return { error: `no ${kind} accounts configured; run /login ${kind}` }
		let { picked, key, now } = choices(kind, ctx.sessionId, model)
		let id = args.trim()
		let i: number
		if (id) {
			i = list.findIndex((a) => a.id === id)
			if (i < 0) return { error: `${id}: no such ${kind} account; accounts are ${list.map((a) => a.id).join(', ')}` }
		} else {
			let at = list.findIndex((a) => a.name === now)
			let after = list.map((_, k) => (at + 1 + k) % list.length)
			i = after.find((k) => list[k]!.free && k !== at) ?? after[0]!
		}
		if (kind === 'agy') agyAccounts.setPicked(ctx.sessionId, list[i]!.name)
		else picked.set(key, list[i]!.name)
		// Wakes a turn waiting out the old account's quota or broken login.
		auth.state.logins++
		if (sessions.state.open.has(ctx.sessionId))
			host.broadcast(ctx.sessionId, { type: 'turn-stats', sessionId: ctx.sessionId, stats: stats.of(ctx.sessionId) })
		let label = list[i]!.id === list[i]!.name ? list[i]!.name : `${list[i]!.id} ${list[i]!.name}`
		return { say: `this session uses ${kind} account ${label} from its next request` }
	},
}
