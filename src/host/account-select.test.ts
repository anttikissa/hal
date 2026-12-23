// Shared account-selection decision and Provider.rotateAccounts behavior.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { ason } from '../common/ason.ts'
import { accountSelect } from './account-select.ts'
import { auth } from './auth.ts'
import { limits } from './limits.ts'
import { paths } from './paths.ts'
import { provider } from './provider.ts'
import { stats } from './stats.ts'
import { usage } from './usage.ts'

const savedHome = paths.state.home
const savedEnv = process.env.ANTHROPIC_API_KEY
const origAnthropic = provider.state.providers.anthropic
let home = ''

beforeEach(() => {
	home = mkdtempSync(`${tmpdir()}/hal-acct-select-`)
	mkdirSync(`${home}/secrets`)
	paths.state.home = home
	paths.init()
	delete process.env.ANTHROPIC_API_KEY
})

afterEach(() => {
	auth.close()
	limits.close()
	usage.close()
	if (origAnthropic) provider.state.providers.anthropic = origAnthropic
	else delete provider.state.providers.anthropic
	if (savedEnv === undefined) delete process.env.ANTHROPIC_API_KEY
	else process.env.ANTHROPIC_API_KEY = savedEnv
	paths.state.home = savedHome
	rmSync(home, { recursive: true, force: true })
})

test('select picks first usable or earliest-reset limited; rotate false considers only order[0]', () => {
	let states: Record<string, ReturnType<Parameters<typeof accountSelect.select<string>>[2]>> = {
		a: { limited: 200 },
		b: { skip: 'broken' },
		c: { limited: 100 },
		d: undefined,
	}
	expect(accountSelect.select(['a', 'b', 'c', 'd'], true, (x) => states[x]).next).toBe('d')
	expect(accountSelect.select(['a', 'b', 'c'], true, (x) => states[x])).toMatchObject({
		usable: [],
		wait: { account: 'c', until: 100 },
		next: 'c',
	})
	expect(accountSelect.select(['a', 'b', 'c', 'd'], false, (x) => states[x])).toMatchObject({
		usable: [],
		wait: { account: 'a', until: 200 },
		next: 'a',
	})
	expect(accountSelect.select(['b', 'd'], false, (x) => states[x]).next).toBeUndefined()
})

test('with rotateAccounts false a session stays on its account for requests and status', async () => {
	let now = Date.now()
	provider.state.providers.anthropic = {
		rotateAccounts: false,
		request: () => ({ url: '', headers: {}, body: null }),
		parse: async function* () {},
	}
	writeFileSync(
		paths.authFile(),
		ason.stringify({
			anthropic: [
				{ claudeSdk: 'a', email: 'a@x' },
				{ claudeSdk: 'b', email: 'b@x' },
			],
		}) + '\n',
		{ mode: 0o600 },
	)
	expect((await auth.anthropic('m', { session: 's' })).account).toBe('a@x')
	// Another account needing spending does not move the session while rotation is off.
	usage.observe(
		'anthropic',
		'b@x',
		new Headers({
			'anthropic-ratelimit-unified-7d-utilization': '0.0',
			'anthropic-ratelimit-unified-7d-reset': String(Math.floor((now + 3600_000) / 1000)),
		}),
	)
	expect((await auth.anthropic('m', { session: 's' })).account).toBe('a@x')
	// Rate limited: waits for its own reset, names the /account switch, and status agrees.
	limits.set(limits.key('anthropic/m', 'a@x'), now + 7200_000)
	let e: any = await auth.anthropic('m', { session: 's' }).catch((err) => err)
	expect(e.failure).toBe('limited')
	expect(Math.abs(e.retryAt - (now + 7200_000))).toBeLessThan(1000)
	expect(e.message).toContain('\n\n/account switches to a2 b@x')
	expect(auth.next('anthropic', 'm', { session: 's' })?.name).toBe('a@x')
	expect(stats.plan('s', 'anthropic/m')).toMatchObject({ account: 'a1' })
	// Even when the other account resets sooner, status stays on the session's account.
	limits.set(limits.key('anthropic/m', 'b@x'), now + 3600_000)
	expect(stats.plan('s', 'anthropic/m')).toMatchObject({ account: 'a1' })
	let noneFree: any = await auth.anthropic('m', { session: 's' }).catch((err) => err)
	expect(noneFree.message).not.toContain('/account')
	limits.forget('anthropic', 'a@x')
	limits.forget('anthropic', 'b@x')
	// Broken login fails instead of rotating.
	auth.state.broken.set(auth.fingerprint({ claudeSdk: 'a', email: 'a@x' }), 'token rejected')
	let broken: any = await auth.anthropic('m', { session: 's' }).catch((err) => err)
	expect(broken.failure).toBe('auth')
	expect(auth.next('anthropic', 'm', { session: 's' })).toBeUndefined()
	// /account moves the session to the other account.
	auth.state.picked.set('anthropic s', 'b@x')
	expect((await auth.anthropic('m', { session: 's' })).account).toBe('b@x')
})

test('waitMessage separates fixes with a blank line and names slots when 2+ accounts are free', () => {
	let now = Date.now()
	let a = { name: 'a@x' }
	let b = { name: 'b@x' }
	let c = { name: 'c@x' }
	let all = [a, b, c]
	let msg = accountSelect.waitMessage({
		headline: 'agy is out of quota for m',
		all,
		limited: [{ account: a, until: now + 3600_000 }],
		slot: (x) => `y${all.indexOf(x) + 1}`,
		free: () => true,
	})
	expect(msg).toContain('\n\n/account y2 switches to b@x\n/account y3 switches to c@x')
})
