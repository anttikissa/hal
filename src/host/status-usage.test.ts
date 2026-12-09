import { expect, test } from 'bun:test'
import { agyAccounts } from './agy-accounts.ts'
import { anthropicSdkUsage } from './anthropic-sdk-usage.ts'
import { statusUsage } from './status-usage.ts'
import { auth } from './auth.ts'
import { clock } from './clock.ts'
import { usage } from './usage.ts'
import { liveFiles } from './live-file.ts'
import { limits } from './limits.ts'

test('every status read refreshes subscriptions and failed auth leaves cached windows with short advice', async () => {
	let all = auth.all,
		agyList = agyAccounts.list,
		refresh = statusUsage.refresh,
		store = usage.store,
		windows = usage.windows,
		now = clock.now
	let when = Date.now()
	clock.now = () => when
	agyAccounts.list = () => []
	let data = { anthropic: { 'a@example.com': { '5h': { used: 12, observed: new Date(when - 120000).toISOString() } } } }
	let requests = 0
	auth.all = ((kind: string) => ({
		data: {},
		list:
			kind === 'anthropic'
				? [
						{ entry: { accessToken: 'token' }, name: 'a@example.com', replace: () => {} },
						{ entry: { apiKey: 'key' }, name: 'ANTHROPIC_API_KEY', replace: () => {} },
					]
				: [],
	})) as typeof all
	usage.store = () => data
	usage.windows = (_kind, account) => data.anthropic[account as 'a@example.com'] ?? {}
	statusUsage.refresh = async () => {
		requests++
		throw Error('/private/auth.ason: token expired and there is no refreshToken; run /login claude')
	}
	try {
		let result = await statusUsage.show('s', 'fake/m1')
		expect(requests).toBe(1)
		expect(result).toContain('Runtime:')
		expect(result).toContain(`PID: ${process.pid}`)
		expect(result).toContain('12% used')
		expect(result).toContain('login expired — showing cached usage')
		expect(result).toContain('To log in to a@example.com again, run /login claude.')
		expect(result).not.toContain('/private/auth.ason')
		data.anthropic['a@example.com']['5h'].observed = new Date(when).toISOString()
		result = await statusUsage.show('s', 'fake/m1')
		expect(requests).toBe(2)
		expect(result).toContain('login expired')
	} finally {
		auth.all = all
		agyAccounts.list = agyList
		statusUsage.refresh = refresh
		usage.store = store
		usage.windows = windows
		clock.now = now
	}
})

// A usage response can name a login previously identified only by slot.
test('refresh learns email and plan, reports a plan change, and replaces windows the endpoint no longer lists', async () => {
	let all = auth.all,
		credential = auth.credential,
		store = usage.store,
		save = liveFiles.save,
		fetchOld = globalThis.fetch
	let entry: Record<string, any> = { accessToken: 'token' }
	let account = { name: 'account 3', entry, replace: () => {} }
	let records: Record<string, Record<string, Record<string, { used: number; observed?: string }>>> = {
		openai: { 'account 3': { '7d': { used: 70 } } },
	}
	let saves = 0
	auth.all = (() => ({ data: {}, list: [account] })) as typeof all
	auth.credential = (async () => ({ type: 'token', value: 'token', account: account.name })) as typeof credential
	usage.store = () => records
	liveFiles.save = (() => {
		saves++
	}) as typeof save
	globalThis.fetch = (async () =>
		Response.json({
			email: 'bob@example.com',
			plan_type: 'plus',
			rate_limit: {
				primary_window: {
					used_percent: 24,
					limit_window_seconds: 18000,
					reset_at: Math.floor(Date.now() / 1000) + 300,
				},
			},
		})) as unknown as typeof fetch
	try {
		expect(await statusUsage.refresh('openai', account as any)).toBeUndefined()
		expect(entry.email).toBe('bob@example.com')
		expect(entry.plan).toBe('plus')
		expect(records.openai?.['account 3']).toBeUndefined()
		expect(records.openai?.['bob@example.com']?.['7d']).toBeUndefined()
		expect(records.openai?.['bob@example.com']?.['5h']?.used).toBe(24)
		expect(saves).toBe(1)
		globalThis.fetch = (async () =>
			Response.json({
				plan_type: 'free',
				rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 30 * 86400 } },
			})) as unknown as typeof fetch
		expect(await statusUsage.refresh('openai', account as any)).toBe('plus → free')
		expect(Object.keys(records.openai?.['account 3'] ?? {})).toEqual(['30d'])
	} finally {
		auth.all = all
		auth.credential = credential
		usage.store = store
		liveFiles.save = save
		globalThis.fetch = fetchOld
	}
})

// Anthropic subscriptions refresh via the Agent SDK's get_usage control method, with zero direct HTTP fetches.
test('Anthropic SDK accounts refresh usage via Agent SDK without HTTP fetch', async () => {
	let all = auth.all,
		store = usage.store,
		save = liveFiles.save,
		fetchOld = globalThis.fetch,
		sdkFetch = anthropicSdkUsage.fetchUsage
	let fetches = 0
	let sdkCalls: string[] = []
	let entry: Record<string, any> = { claudeSdk: 'work' }
	let account = { entry, name: 'work', replace: () => {} }
	let records: Record<string, Record<string, Record<string, { used: number; resets?: string; observed?: string }>>> = {
		anthropic: { work: { '5h': { used: 95, observed: '2026-01-01T00:00:00.000Z' } } },
	}
	auth.all = (() => ({ data: {}, list: [account] })) as typeof all
	usage.store = () => records
	liveFiles.save = (() => {}) as typeof save
	globalThis.fetch = (async () => {
		fetches++
		throw new Error('should not fetch Anthropic OAuth usage directly')
	}) as unknown as typeof fetch
	anthropicSdkUsage.fetchUsage = async (dir) => {
		sdkCalls.push(dir)
		return {
			plan: 'pro',
			windows: {
				'5h': { used: 48, resets: '2099-01-01T05:00:00.000Z' },
				'7d': { used: 35, resets: '2099-01-08T00:00:00.000Z' },
			},
		}
	}
	try {
		expect(await statusUsage.refresh('anthropic', account as any)).toBeUndefined()
		expect(fetches).toBe(0)
		expect(sdkCalls).toHaveLength(1)
		expect(entry.plan).toBe('pro')
		expect(records.anthropic?.work?.['5h']?.used).toBe(48)
		expect(records.anthropic?.work?.['7d']?.used).toBe(35)
	} finally {
		auth.all = all
		usage.store = store
		liveFiles.save = save
		globalThis.fetch = fetchOld
		anthropicSdkUsage.fetchUsage = sdkFetch
	}
})

test('fresh quota clears rate limits while access refusals wait for a plan change', async () => {
	let all = auth.all,
		credential = auth.credential,
		store = usage.store,
		lstore = limits.store,
		save = liveFiles.save,
		fetchOld = globalThis.fetch
	let account = {
		name: 'a@example.com',
		entry: { accessToken: 't', email: 'a@example.com', plan: 'plus' },
		replace: () => {},
	}
	let skips: ReturnType<typeof limits.store> = {
		'openai/new a@example.com': { until: new Date(Date.now() + 3600_000).toISOString(), refusal: 'not supported' },
		'openai/m a@example.com': new Date(Date.now() + 3600_000).toISOString(),
		'openai a@example.com': new Date(Date.now() + 3600_000).toISOString(),
		'openai/m b@example.com': new Date(Date.now() + 3600_000).toISOString(),
	}
	auth.all = (() => ({ data: {}, list: [account] })) as typeof all
	auth.credential = (async () => ({ type: 'token', value: 't', account: account.name })) as typeof credential
	usage.store = () => ({})
	limits.store = () => skips
	liveFiles.save = (() => {}) as typeof save
	let logins = auth.state.logins
	try {
		globalThis.fetch = (async () =>
			Response.json({
				rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18000 } },
			})) as unknown as typeof fetch
		await statusUsage.refresh('openai', account as any)
		expect(Object.keys(skips)).toHaveLength(4)
		globalThis.fetch = (async () =>
			Response.json({
				rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 18000 } },
			})) as unknown as typeof fetch
		await statusUsage.refresh('openai', account as any)
		expect(Object.keys(skips)).toEqual(['openai/new a@example.com', 'openai/m b@example.com'])
		expect(auth.state.logins).toBe(logins + 1)
		globalThis.fetch = (async () =>
			Response.json({
				plan_type: 'pro',
				rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 18000 } },
			})) as unknown as typeof fetch
		await statusUsage.refresh('openai', account as any)
		expect(Object.keys(skips)).toEqual(['openai/m b@example.com'])
	} finally {
		auth.all = all
		auth.credential = credential
		usage.store = store
		limits.store = lstore
		liveFiles.save = save
		globalThis.fetch = fetchOld
	}
})

// Enter on a waiting turn forces it; a limited wait after a restart runs
// it once per provider, rereading only that provider's skipped accounts.
test("recheck rereads only the provider's skipped accounts, once unless forced", async () => {
	let all = auth.all,
		refresh = statusUsage.refresh,
		lstore = limits.store
	let names = ['a@example.com', 'b@example.com']
	auth.all = ((kind: string) => ({
		data: {},
		list: kind === 'openai' ? names.map((name) => ({ name, entry: {}, replace: () => {} })) : [],
	})) as typeof all
	limits.store = () => ({
		'openai a@example.com': '2099-01-01T00:00:00Z',
		'anthropic/m b@example.com': '2099-01-01T00:00:00Z',
	})
	let read: string[] = []
	statusUsage.refresh = (async (kind: string, a: { name: string }) => {
		read.push(`${kind} ${a.name}`)
	}) as typeof refresh
	statusUsage.state.checked.clear()
	try {
		await Promise.all([statusUsage.recheck('openai'), statusUsage.recheck('openai')])
		await statusUsage.recheck('openai')
		expect(read).toEqual(['openai a@example.com'])
		await statusUsage.recheck('openai', true)
		expect(read).toEqual(['openai a@example.com', 'openai a@example.com'])
	} finally {
		auth.all = all
		statusUsage.refresh = refresh
		limits.store = lstore
		statusUsage.state.checked.clear()
	}
})

test('usage HTTP failures preserve endpoint, status and body while redacting credentials', async () => {
	let all = auth.all,
		credential = auth.credential,
		fetchOld = globalThis.fetch
	let account = {
		name: 'a@example.test',
		entry: { accessToken: 'old-secret', refreshToken: 'refresh-secret', apiKey: 'key-secret' },
		replace: () => {},
	}
	auth.all = (() => ({ data: {}, list: [account] })) as typeof all
	auth.credential = (async () => ({ type: 'token', value: 'new-secret', account: account.name })) as typeof credential
	globalThis.fetch = (async () =>
		new Response(
			JSON.stringify({
				error: 'account suspended',
				details: 'Bearer new-secret refresh-secret key-secret',
				access_token: 'server-issued-secret',
			}),
			{ status: 403, statusText: 'Forbidden' },
		)) as unknown as typeof fetch
	try {
		let error = await statusUsage.refresh('openai', account).catch((e: Error) => e.message)
		expect(error).toContain('https://chatgpt.com/backend-api/wham/usage: HTTP 403 Forbidden')
		expect(error).toContain('account suspended')
		expect(error).not.toContain('-secret')
		expect(error).toContain('Bearer <redacted>')
		expect(error).toContain('"access_token":"<redacted>"')
	} finally {
		auth.all = all
		auth.credential = credential
		globalThis.fetch = fetchOld
	}
})
