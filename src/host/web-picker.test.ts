// Browser test of the web model picker: a tapped category at the list's
// bottom shows its rows (task zg).
import { expect } from 'bun:test'
import { server } from './server.ts'
import { sessions } from './sessions.ts'
import { tabs } from './tabs.ts'
import { web } from './web.ts'
import { webAuth } from './web-auth.ts'
import { useWeb, base } from './web-fixture.test.ts'
import { browser, browserTest, useChrome } from './web-chrome-fixture.test.ts'

useWeb()
useChrome()

browserTest('a category opened at the bottom scrolls its rows into view', async () => {
	let id = sessions.create({ cwd: '/tmp', model: 'example/model' }).id
	tabs.insert(id, 0)
	let b = await browser()
	let tap = (name: string) =>
		b.evaluate(`[...document.querySelectorAll('.Picker li')].find((li) => li.textContent.includes('${name}')).click()`)
	try {
		await server.serve()
		web.start()
		await b.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 420, deviceScaleFactor: 1, mobile: false })
		await b.call('Page.navigate', { url: `${base()}/${id}?auth=${webAuth.issue()}` })
		await b.waitFor(`!!document.querySelector('.StatusRow .model')`)
		await b.evaluate(`document.querySelector('.StatusRow .model').click()`)
		await b.waitFor(`document.querySelector('.Picker[open] li')`)
		let initial = await b.evaluate(`document.querySelectorAll('.Picker li').length`)
		await tap('▶ hal')
		await b.waitFor(`document.querySelectorAll('.Picker li').length > ${initial}`)
		await tap('▼ example')
		await b.waitFor(`document.querySelector('.Picker li:last-child').textContent.includes('▶ example')`)
		// The phone case: another row is selected when the tap opens it.
		await b.call('Input.dispatchKeyEvent', {
			type: 'keyDown',
			key: 'ArrowUp',
			code: 'ArrowUp',
			windowsVirtualKeyCode: 38,
		})
		await b.waitFor(`document.querySelector('.Picker li:last-child').getAttribute('aria-selected') === 'false'`)
		// Without the bottom room, so the scroll itself must reveal the row.
		await b.evaluate(
			`(() => { let l = document.querySelector('.Picker ul'); l.style.paddingBottom = '0'; l.scrollTop = 1e6 })()`,
		)
		await tap('▶ example')
		await b.waitFor(`document.querySelector('.Picker li:last-child').textContent.includes('example/model')`)
		expect(
			await b.evaluate(
				`document.querySelector('.Picker li:last-child').getBoundingClientRect().bottom <= document.querySelector('.Picker ul').getBoundingClientRect().bottom + 1`,
			),
		).toBe(true)
		// No button, dialog or scroller allows Safari double-tap zoom (touch-action: auto).
		expect(
			await b.evaluate(
				`[...document.querySelectorAll('button, a, input, textarea, dialog, .Picker ul, .Picker .effort-controls button')].filter((el) => getComputedStyle(el).touchAction === 'auto').map((el) => el.tagName + '.' + el.className)`,
			),
		).toEqual([])
		// Even in a short dialog where .split shrinks to zero, the listbox stays clipped clear of .effort-controls.
		await b.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 220, deviceScaleFactor: 1, mobile: false })
		expect(
			await b.evaluate(
				`(() => { let s = document.querySelector('.Picker .split'), e = document.querySelector('.Picker .effort-controls'); return getComputedStyle(s).overflowY === 'hidden' && s.getBoundingClientRect().bottom <= e.getBoundingClientRect().top + 1 })()`,
			),
		).toBe(true)
	} finally {
		await b.close()
	}
})
