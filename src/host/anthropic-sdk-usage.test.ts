// Claude Agent SDK connector-isolation options and get_usage quota
// parsing / live sync (anthropic-sdk-usage.ts).

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { anthropicSdk } from './anthropic-sdk.ts'
import { anthropicSdkUsage } from './anthropic-sdk-usage.ts'
import { auth } from './auth.ts'
import { limits } from './limits.ts'
import { login } from './login.ts'
import { paths } from './paths.ts'
import { provider } from './provider.ts'
import { providers } from './providers.ts'
import { usage } from './usage.ts'

let home = ''

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), 'hal-anthropic-sdk-usage-test-'))
	paths.state.home = home
	auth.close()
	limits.close()
	usage.close()
	providers.init()
})

afterEach(() => {
	anthropicSdk.stopAll()
	auth.close()
	limits.close()
	usage.close()
	paths.state.home = undefined
	rmSync(home, { recursive: true, force: true })
})

describe('anthropic-sdk usage and connector isolation', () => {
	test('disables claude.ai connectors/sync in SDK query options and syncs live get_usage windows', async () => {
		let origLoad = anthropicSdk.loadSdk
		let capturedOpts: any
		anthropicSdk.loadSdk = (async () => ({
			createSdkMcpServer: () => ({ instance: { server: { registerCapabilities() {}, _requestHandlers: new Map() } } }),
			query: ({ options }: any) => {
				capturedOpts = options
				return {
					close() {},
					usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
						subscription_type: 'pro',
						rate_limits_available: true,
						rate_limits: {
							five_hour: { utilization: 48, resets_at: '2099-01-01T05:00:00.000Z' },
							seven_day: { utilization: 35, resets_at: '2099-01-08T00:00:00.000Z' },
						},
					}),
					async *[Symbol.asyncIterator]() {
						yield { type: 'result', is_error: false, subtype: 'success' }
					},
				}
			},
		})) as unknown as typeof origLoad
		paths.init()
		mkdirSync(paths.claudeSdkDir('personal'), { recursive: true, mode: 0o700 })
		login.save({ claudeSdk: 'personal' }, 'anthropic')
		try {
			for await (let _ of provider.stream('anthropic/claude-opus-5-5', {
				sessionId: '05-opts',
				system: 'Test',
				messages: [{ role: 'user', blocks: [{ type: 'text', text: 'Hi' }] }],
			})) {
			}
			expect(capturedOpts.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false')
			expect(capturedOpts.settings).toEqual({
				disableClaudeAiConnectors: true,
				syncClaudeAiPlugins: false,
				syncClaudeAiSkills: false,
			})
			await new Promise((r) => setTimeout(r, 10))
			expect(usage.windows('anthropic', 'personal')).toMatchObject({
				'5h': { used: 48, resets: '2099-01-01T05:00:00.000Z' },
				'7d': { used: 35, resets: '2099-01-08T00:00:00.000Z' },
			})
		} finally {
			anthropicSdk.loadSdk = origLoad
		}
	})

	test('fetchUsage queries headless SDK get_usage without nonessential-traffic block and rejects unlogged accounts', async () => {
		let origLoad = anthropicSdk.loadSdk
		let capturedEnv: Record<string, string | undefined> | undefined
		let mode: 'ok' | 'unlogged' = 'ok'
		anthropicSdk.loadSdk = (async () => ({
			query: ({ options }: any) => {
				capturedEnv = options.env
				return {
					close() {},
					usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () =>
						mode === 'ok'
							? {
									subscription_type: 'max',
									rate_limits_available: true,
									rate_limits: {
										five_hour: { utilization: 12, resets_at: '2099-01-01T05:00:00.000Z' },
										seven_day: { utilization: 99, resets_at: '2099-01-08T00:00:00.000Z' },
									},
								}
							: { subscription_type: null, rate_limits_available: false, rate_limits: null },
				}
			},
		})) as unknown as typeof origLoad
		try {
			let res = await anthropicSdkUsage.fetchUsage('/tmp/fake-sdk-dir')
			expect(capturedEnv?.CLAUDE_CONFIG_DIR).toBe('/tmp/fake-sdk-dir')
			expect(capturedEnv?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false')
			expect(capturedEnv?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBeUndefined()
			expect(res).toEqual({
				plan: 'max',
				windows: {
					'5h': { used: 12, resets: '2099-01-01T05:00:00.000Z' },
					'7d': { used: 99, resets: '2099-01-08T00:00:00.000Z' },
				},
			})
			mode = 'unlogged'
			await expect(anthropicSdkUsage.fetchUsage('/tmp/fake-sdk-dir')).rejects.toThrow(/not logged in/)
		} finally {
			anthropicSdk.loadSdk = origLoad
		}
	})
})
