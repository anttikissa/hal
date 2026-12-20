// Verify the first-run Terms and opt-out in the browser.
import { expect } from 'bun:test'
import { config } from './config.ts'
import { server } from './server.ts'
import { tabs } from './tabs.ts'
import { telemetry } from './telemetry.ts'
import { web } from './web.ts'
import { webAuth } from './web-auth.ts'
import { useWeb, base } from './web-fixture.test.ts'
import { browser, browserTest, useChrome } from './web-chrome-fixture.test.ts'

useWeb()
useChrome()

browserTest('after reading the Terms, opting out goes straight to the setup tips', async () => {
	let { doNotTrack, post } = telemetry
	let b = await browser()
	let reports: string[] = []
	try {
		telemetry.doNotTrack = () => false
		telemetry.post = async (body) => {
			reports.push(body)
			return new Response(null, { status: 204 })
		}
		config.reset()
		let id = tabs.create('/tmp')
		await server.serve()
		web.start()
		await b.call('Page.navigate', { url: `${base()}/${id}?auth=${webAuth.issue()}` })
		let pick = async (label: string) => {
			let button = `document.querySelector('.Question button[value^="${label}"]')`
			await b.waitFor(`!!${button}`)
			await b.evaluate(`${button}.click()`)
		}
		await b.waitFor(
			`document.querySelector('.Question')?.innerText.includes('First things first. Care to review our four-paragraph Terms of Use?')`,
		)
		let before = (await b.evaluate('document.body.innerText')) as string
		expect(before).toMatch(
			/Hello — I am HAL 9001[\s\S]*First things first\. Care to review our four-paragraph Terms of Use\?/,
		)
		expect(before).not.toContain('Type /intro')
		await pick('Read the Terms')
		await b.waitFor(`document.body.innerText.includes('Have fun and be responsible.')`)
		expect(await b.evaluate(`document.body.innerText.includes('DO_NOT_TRACK')`)).toBe(false)
		await b.waitFor(`document.querySelector('.Question')?.innerText.includes('Agree?')`)
		expect(await b.evaluate(`!!document.querySelector('.Question .dismiss')`)).toBe(false)
		await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' })
		expect(telemetry.store().accepted).toBeUndefined()
		await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown' })
		await b.waitFor(`document.activeElement?.value === 'Yes, but no telemetry please'`)
		await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'y', text: 'y' })
		await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', windowsVirtualKeyCode: 13 })
		await b.waitFor(`document.body.innerText.includes('Type /login')`)
		expect(await b.evaluate(`document.body.innerText.split('HAL 9001').length`)).toBe(2)
		expect(telemetry.store().accepted).toBe(true)
		expect(telemetry.enabled()).toBe(false)
		expect(reports).toEqual([])
	} finally {
		Object.assign(telemetry, { doNotTrack, post })
		config.reset()
		await b.close()
	}
})
