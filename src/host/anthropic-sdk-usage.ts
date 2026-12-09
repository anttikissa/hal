// Claude Agent SDK quota observation and on-demand usage refresh: maps
// SDKRateLimitEvent and the SDK's get_usage control response into Hal's
// usage store (usage.ts) without direct OAuth HTTP calls or token access.

import type {
	Query,
	SDKControlGetUsageResponse,
	SDKRateLimitInfo,
	SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import { anthropicSdk } from './anthropic-sdk.ts'
import { limits } from './limits.ts'
import { login } from './login.ts'
import { usage, type Windows } from './usage.ts'

const WINDOWS: Record<string, string> = {
	five_hour: '5h',
	seven_day: '7d',
	seven_day_opus: '7d_opus',
	seven_day_sonnet: '7d_sonnet',
	overage: 'overage',
}

const PLAN_RE = /^[\w -]{1,32}$/
const inFlight = new WeakSet<Query>()

function observeRateLimit(account: string, info: SDKRateLimitInfo): number | undefined {
	let name = info.rateLimitType ? WINDOWS[info.rateLimitType] : undefined
	let resetsMs = typeof info.resetsAt === 'number' && info.resetsAt > 0 ? info.resetsAt * 1000 : undefined
	if (name && typeof info.utilization === 'number' && Number.isFinite(info.utilization)) {
		let used = Math.max(0, Math.min(100, info.utilization <= 1 ? info.utilization * 100 : info.utilization))
		usage.record('anthropic', account, {
			[name]: { used, ...(resetsMs && { resets: new Date(resetsMs).toISOString() }) },
		})
	}
	if (info.status === 'rejected') {
		if (resetsMs) limits.set(limits.key('anthropic', account), resetsMs)
		return resetsMs
	}
	return undefined
}

function parseUsage(res: SDKControlGetUsageResponse): { windows: Windows; plan?: string } {
	let windows: Windows = {}
	let rl = res.rate_limits
	if (rl) {
		for (let [key, name] of Object.entries(WINDOWS)) {
			let entry = (rl as Record<string, { utilization?: number | null; resets_at?: string | null } | null>)[key]
			if (!entry || typeof entry.utilization !== 'number' || !Number.isFinite(entry.utilization)) continue
			let used = Math.max(0, Math.min(100, entry.utilization))
			let resets =
				typeof entry.resets_at === 'string' && Number.isFinite(Date.parse(entry.resets_at))
					? new Date(entry.resets_at).toISOString()
					: undefined
			windows[name] = { used, ...(resets && { resets }) }
		}
	}
	let plan =
		typeof res.subscription_type === 'string' && PLAN_RE.test(res.subscription_type) ? res.subscription_type : undefined
	return { windows, plan }
}

// Reads the live Claude process's in-memory rate-limit headers (no network
// call when CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1) and records them.
async function syncLive(query: Query, account: string): Promise<void> {
	if (inFlight.has(query)) return
	inFlight.add(query)
	try {
		let res = await query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
		let { windows } = parseUsage(res)
		if (Object.keys(windows).length) usage.record('anthropic', account, windows)
	} catch {
	} finally {
		inFlight.delete(query)
	}
}

// Fetches live 5h/7d plan utilization through a short-lived SDK process
// without sending a model prompt or touching OAuth credentials.
async function fetchUsage(configDir: string): Promise<{ windows: Windows; plan?: string }> {
	let sdk = await anthropicSdk.loadSdk()
	let done = Promise.withResolvers<void>()
	let empty: AsyncIterable<SDKUserMessage> = {
		[Symbol.asyncIterator]: () => ({
			next: async () => {
				await done.promise
				return { value: undefined, done: true as const }
			},
		}),
	}
	let extra = anthropicSdk.extraEnv()
	let env: Record<string, string | undefined> = {
		...process.env,
		CLAUDE_CONFIG_DIR: configDir,
		CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
		ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
		DISABLE_TELEMETRY: '1',
		DISABLE_ERROR_REPORTING: '1',
		DISABLE_AUTOUPDATER: '1',
		...extra,
	}
	if (!extra.ANTHROPIC_API_KEY) delete env.ANTHROPIC_API_KEY
	delete env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
	let stderr: string[] = []
	let q = sdk.query({
		prompt: empty,
		options: {
			tools: [],
			persistSession: false,
			settingSources: [],
			settings: { disableClaudeAiConnectors: true, syncClaudeAiPlugins: false, syncClaudeAiSkills: false },
			pathToClaudeCodeExecutable: login.claudeBinary(),
			env,
			stderr: (chunk) => {
				if (stderr.length < 20) stderr.push(chunk)
			},
		},
	})
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		let res = await Promise.race([
			q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error('Claude usage fetch timed out')), anthropicSdkUsage.timeoutMs)
				timer.unref?.()
			}),
		])
		let parsed = parseUsage(res)
		if (!Object.keys(parsed.windows).length) {
			let tail = stderr.join('').trim()
			if (!res.rate_limits_available && !res.subscription_type)
				throw new Error(tail || 'Claude account not logged in; run /login claude')
			throw new Error(tail || 'no usage windows returned')
		}
		return parsed
	} finally {
		if (timer) clearTimeout(timer)
		done.resolve()
		try {
			q.close()
		} catch {}
	}
}

export const anthropicSdkUsage = {
	observeRateLimit,
	parseUsage,
	syncLive,
	fetchUsage,
	timeoutMs: 8_000,
}
