import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { auth } from './auth.ts'
import { command as loginCommand } from './commands/login.ts'
import { command as logoutCommand } from './commands/logout.ts'
import { limits } from './limits.ts'
import { loginClaudeSdk } from './login-claude-sdk.ts'
import { paths } from './paths.ts'
import { statusUsage } from './status-usage.ts'
import { usage } from './usage.ts'

let dir: string
const ctx = {
	sessionId: '01-sdk',
	model: 'anthropic/claude-opus-5-5',
	cwd: '/tmp',
	setCwd: () => {},
	setModel: () => {},
	say: () => {},
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'hal-claude-sdk-login-'))
	paths.state.home = dir
	auth.close()
	limits.close()
	usage.close()
})

afterEach(() => {
	auth.close()
	limits.close()
	usage.close()
	paths.state.home = undefined
	rmSync(dir, { recursive: true, force: true })
})

describe('claude-sdk folder accounts', () => {
	test('setup creates 0700 folder, rejects traversal names, and registers a subscription account', async () => {
		expect(() => loginClaudeSdk.setup('../escape')).toThrow(/invalid claude-sdk account name/)
		expect(() => loginClaudeSdk.setup('a/b')).toThrow(/invalid claude-sdk account name/)
		expect(() => loginClaudeSdk.setup('')).toThrow(/invalid claude-sdk account name/)

		let res = await loginCommand.run('claude-sdk personal', undefined, ctx)
		expect(res.say).toContain('CLAUDE_CONFIG_DIR=')
		expect(res.say).toContain('auth login')

		let folder = paths.claudeSdkDir('personal')
		expect(statSync(folder).mode & 0o777).toBe(0o700)
		expect(statSync(paths.claudeSdkDir()).mode & 0o777).toBe(0o700)

		let cred = await auth.anthropic('claude-opus-5-5', { session: '01-sdk' })
		expect(cred).toEqual({ type: 'sdk', value: folder, account: 'personal', email: undefined })

		// Recorded usage shows in /status without calling OAuth /api/oauth/usage.
		usage.record('anthropic', 'personal', { '5h': { used: 22, resets: new Date(Date.now() + 3600_000).toISOString() } })
		let rows = await statusUsage.rows('01-sdk', 'anthropic/claude-opus-5-5')
		expect(rows).toHaveLength(1)
		expect(rows[0]!.account).toBe('personal')
		expect(rows[0]!.apiKey).toBe(false)
		expect(rows[0]!.windows['5h']?.used).toBe(22)
		expect(rows[0]!.error).toBeUndefined()
	})

	test('rotates across multiple claude-sdk accounts, skips rejected ones, and supports /logout', async () => {
		loginClaudeSdk.setup('first')
		loginClaudeSdk.setup('second')

		let c1 = await auth.anthropic('claude-opus-5-5', { session: '01-sdk' })
		expect(c1.account).toBe('first')

		auth.rejected('first', 'anthropic')
		let c2 = await auth.anthropic('claude-opus-5-5', { session: '01-sdk' })
		expect(c2.account).toBe('second')

		// Re-running setup clears the broken mark.
		loginClaudeSdk.setup('first')
		let c3 = await auth.anthropic('claude-opus-5-5', { session: '02-sdk' })
		expect(c3.account).toBe('first')

		let out = await logoutCommand.run('a1', undefined, ctx)
		expect(out.say).toContain('first')
		expect(auth.all('anthropic').list.map((a) => a.name)).toEqual(['second'])
	})

	test('/login claude-sdk asks for a name when omitted and completes claude-sdk', async () => {
		expect(loginCommand.complete?.('claude-s', ctx)).toContain('claude-sdk')
		let ask = await loginCommand.run('claude-sdk', undefined, ctx)
		expect(ask.ask?.fields?.[0]?.name).toBe('name')
		let done = await loginCommand.run('claude-sdk', { name: 'work' }, ctx)
		expect(done.say).toContain('work')
		expect(auth.all('anthropic').list.map((a) => a.name)).toEqual(['work'])
	})
})
