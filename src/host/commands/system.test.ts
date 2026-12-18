import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'fs'
import { client, created, testHome, until, useHost } from '../host-fixture.test.ts'
import { clock } from '../clock.ts'
import { systemPrompt } from '../system-prompt.ts'
import { projectContext } from '../project-context.ts'
import { sessions } from '../sessions.ts'

useHost()

test('/system counts the UTF-8 bytes of the expanded prompt it displays', async () => {
	let c = client()
	mkdirSync(`${testHome()}/repo/.git`, { recursive: true })
	writeFileSync(`${testHome()}/repo/AGENTS.md`, 'Stay in scope. ✓ <!-- hidden -->')
	projectContext.decide(`${testHome()}/repo`, true)
	writeFileSync(`${testHome()}/extra.md`, 'Included text: ${session_model}')
	let orig = systemPrompt.file
	let now = clock.now
	try {
		systemPrompt.file = () => `${testHome()}/SYSTEM.md`
		writeFileSync(
			`${testHome()}/SYSTEM.md`,
			'You are Hal.\n@extra.md\n::: if $session_model like "fake/*"\nSelected.\n:::\n$agents',
		)
		clock.now = () => Date.UTC(2026, 8, 28, 20)
		let id = created(c, `${testHome()}/repo`)
		c.conn.send({ type: 'submit', sessionId: id, text: '/system' })
		await until(() => c.of('output').at(-1)?.text?.includes('Included text:'))
		let output: string = c.of('output').at(-1).text
		let expected = systemPrompt.build({ cwd: `${testHome()}/repo`, model: 'fake/m1', now: clock.now(), sessionId: id })
		expect(output).toBe(`Expanded prompt: ${Buffer.byteLength(expected)} bytes\n\n${expected}`)
		expect(output).toContain('Included text: fake/m1')
		expect(output).toContain('Stay in scope.')
		expect(output).toContain('<!-- hidden -->')
		writeFileSync(`${testHome()}/SYSTEM.md`, '::: if $session_model like "fake/*"\nUnclosed')
		c.conn.send({ type: 'submit', sessionId: id, text: '/system' })
		await until(() => c.of('output').at(-1)?.error)
		expect(c.of('output').at(-1).text).toMatch(/SYSTEM.md:1: unclosed/)
		let custom = "{ urgent: { type: 'noul', instructions: 'Kiireellinen?' } }"
		sessions.open(id).systemPrompt = custom
		c.conn.send({ type: 'submit', sessionId: id, text: '/system' })
		await until(() => c.of('output').at(-1)?.text?.includes(custom))
		expect(c.of('output').at(-1).text).toBe(`Expanded prompt: ${Buffer.byteLength(custom)} bytes\n\n${custom}`)
	} finally {
		systemPrompt.file = orig
		clock.now = now
	}
})
