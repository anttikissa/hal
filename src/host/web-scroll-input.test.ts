// Browser tests of real mouse input on the transcript: what counts as the
// reader scrolling (scroll.ts, the hand).

import { expect } from 'bun:test'
import type { StreamEvent } from '../common/blocks.ts'
import { tabs } from './tabs.ts'
import { turns } from './turns.ts'
import { server } from './server.ts'
import { web } from './web.ts'
import { useWeb, base, cookieParts, providerHome } from './web-fixture.test.ts'
import { browser, browserTest, useChrome } from './web-chrome-fixture.test.ts'

useWeb()
useChrome()

browserTest('real mouse input leaves the bottom only when it scrolls', async () => {
	providerHome()
	let b = await browser()
	try {
		await server.serve()
		web.start()
		let id = tabs.create('/tmp')
		await b.call('Network.setCookie', { ...(await cookieParts()), url: base() })
		await b.call('Emulation.setDeviceMetricsOverride', {
			width: 1200,
			height: 800,
			deviceScaleFactor: 1,
			mobile: false,
		})
		await b.call('Page.navigate', { url: `${base()}/${id}` })
		await b.waitFor(`!!document.querySelector('textarea') && !!document.querySelector('.StatusRow')`)
		turns.stream = () =>
			(async function* (): AsyncGenerator<StreamEvent> {
				yield { type: 'text', text: 'Some text to select.' }
				yield { type: 'done', reason: 'end' }
			})()
		await b.waitFor(
			`(() => { let t = document.querySelector('textarea'); t.value = 'go'; t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return !document.querySelector('#notice').textContent })()`,
		)
		await b.waitFor(`document.querySelector('.activity')?.textContent.includes('idle')`)
		let frames = `new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`
		let at = await b.evaluate(`(() => {
			window.t = document.querySelector('.Transcript')
			window.card = t.querySelector('.Card:last-of-type')
			window.gap = () => t.scrollHeight - t.clientHeight - t.scrollTop
			card.style.minHeight = '3000px'
			let r = t.getBoundingClientRect()
			return { x: r.left + r.width / 2, y: r.top + r.height / 2, right: r.right, top: r.top, bottom: r.bottom }
		})()`)
		await b.evaluate(frames)
		let mouse = (type: string, x: number, y: number, more: object = {}) =>
			b.call('Input.dispatchMouseEvent', {
				type,
				x,
				y,
				button: 'left',
				buttons: type === 'mouseReleased' ? 0 : 1,
				clickCount: 1,
				...more,
			})
		let growth = `(async () => {
			card.style.minHeight = '2900px'
			void t.scrollTop
			card.style.minHeight = '3300px'
			card.append(document.createElement('br'))
			await ${frames}
			let out = Math.round(gap())
			card.style.minHeight = '3000px'
			await ${frames}
			return out
		})()`
		await mouse('mousePressed', at.x, at.y)
		await mouse('mouseReleased', at.x, at.y)
		expect(await b.evaluate(growth)).toBe(0)
		await mouse('mouseWheel', at.x, at.y, { button: 'none', buttons: 0, deltaX: 0, deltaY: 120 })
		expect(await b.evaluate(growth)).toBe(0)
		// Held for longer than input coasts, then dragged.
		await mouse('mousePressed', at.right - 5, at.bottom - 40)
		await Bun.sleep(300)
		await mouse('mouseMoved', at.right - 5, at.top + 100)
		await b.evaluate(frames)
		await mouse('mouseReleased', at.right - 5, at.top + 100)
		await Bun.sleep(300)
		let top = await b.evaluate('t.scrollTop')
		expect(await b.evaluate('gap()')).toBeGreaterThan(500)
		await b.evaluate(growth)
		expect(await b.evaluate('t.scrollTop')).toBe(top)
	} finally {
		await b.close()
	}
})
