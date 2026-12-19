// Verify that the intro shows real cards without interactive transcript controls.

import { expect } from 'bun:test'
import { history } from './history.ts'
import { server } from './server.ts'
import { sessions } from './sessions.ts'
import { web } from './web.ts'
import { webAuth } from './web-auth.ts'
import { useWeb, base } from './web-fixture.test.ts'
import { browser, browserTest, useChrome } from './web-chrome-fixture.test.ts'
import { themeSamples } from '../common/theme-samples.ts'

useWeb()
useChrome()

browserTest(
	'theme preview shows inert transcript cards with ids, commands and results',
	async () => {
		let id = sessions.create({ cwd: '/tmp', model: 'example/model' }).id
		let hal = themeSamples.styles()
		history.append(id, {
			type: 'question',
			id: 'theme',
			form: {
				text: 'Theme?',
				fields: [
					{
						type: 'choice',
						name: 'theme',
						options: ['hal', 'other'],
						samples: { hal, other: hal.toReversed().map((s) => ({ ...s, canvas: [0, 0, 0] })) },
					},
				],
			},
			from: { command: 'intro', args: '' },
		})
		let b = await browser()
		try {
			await server.serve()
			web.start()
			await b.call('Page.navigate', { url: `${base()}/${id}?auth=${webAuth.issue()}` })
			await b.waitFor(`!!document.querySelector('.Question .Card.assistant')`)
			let cards = `Array.from(document.querySelectorAll('.Question .Card'))`
			expect(
				await b.evaluate(`${cards}.every(c=>getComputedStyle(c.querySelector('.stamp')).boxShadow==='none')`),
			).toBe(true)
			expect(await b.evaluate(`${cards}.map(c=>c.querySelector('.link').dataset.ref)`)).toEqual([
				'u1',
				'r2',
				't3',
				't5',
				'm7',
				't8',
				'a10',
			])
			expect(
				await b.evaluate(
					`${cards}.every(c=>c.closest('[inert]') && !c.querySelector('a[data-ref]') && c.scrollWidth<=c.clientWidth)`,
				),
			).toBe(true)
			expect(await b.evaluate(`getComputedStyle(document.querySelector('.Question')).backgroundColor`)).toBe(
				'rgb(0, 0, 0)',
			)
			expect(
				await b.evaluate(`${cards}.map(c=>getComputedStyle(c.querySelector('.CardHeader .label'),'::after').content)`),
			).toEqual(Object.values(themeSamples.captions).map((c) => `"  ${c}"`))
			expect(await b.evaluate(`${cards}[5].querySelector('.label').textContent`)).toBe('To Engineering (tab 3)')
			expect(await b.evaluate(`${cards}[5].querySelector('.content').innerText`)).toBe('Roger. Check the ducts.')
			expect(
				await b.evaluate(
					`${cards}.slice(4,6).every(c=>getComputedStyle(c.querySelector('.content').firstElementChild).color===getComputedStyle(${cards}[4]).color)`,
				),
			).toBe(true)
			let text = await b.evaluate(`${cards}[3].innerText`)
			expect(text).toContain('thermal-scan --save thermal-scan.png')
			expect(text).toContain('Seven heat signatures detected.')
			let color = `getComputedStyle(${cards}[0]).color`
			let before = await b.evaluate(color)
			let canvas = `getComputedStyle(document.querySelector('.Question .rows')).backgroundColor`
			let background = await b.evaluate(canvas)
			await b.call('Input.dispatchKeyEvent', {
				type: 'keyDown',
				key: 'ArrowDown',
				code: 'ArrowDown',
				windowsVirtualKeyCode: 40,
			})
			await b.waitFor(`${color} !== ${JSON.stringify(before)}`)
			expect(await b.evaluate(canvas)).not.toBe(background)
		} finally {
			await b.close()
		}
	},
	10000,
)
