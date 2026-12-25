// Browser test: deep history scrolls through the mounted window of
// rows without the reader's row moving, on an engine without native
// scroll anchoring (iOS Safari).

import { expect } from 'bun:test'
import { history } from './history.ts'
import { pages } from './pages.ts'
import { server } from './server.ts'
import { sessions } from './sessions.ts'
import { tabs } from './tabs.ts'
import { web } from './web.ts'
import { useWeb, base, cookieParts } from './web-fixture.test.ts'
import { browser, browserTest, useChrome } from './web-chrome-fixture.test.ts'

useWeb()
useChrome()

browserTest(
	'without scroll anchoring, deep history scrolls end to end and the row in view never jumps',
	async () => {
		let id = sessions.create({ cwd: '/tmp', model: 'example/model' }).id
		tabs.insert(id, 0)
		for (let t = 0; t < 150; t++) {
			history.append(id, { type: 'user', blocks: [{ type: 'text', text: `prompt ${t}` }] })
			history.append(id, { type: 'assistant', block: { type: 'text', text: `reply ${t}\n\n`.repeat(1 + (t % 7)) } })
			history.append(id, { type: 'turn_end', status: 'completed', usage: {} })
		}
		let b = await browser()
		try {
			await server.serve()
			web.start()
			await b.call('Emulation.setDeviceMetricsOverride', {
				width: 390,
				height: 844,
				deviceScaleFactor: 1,
				mobile: true,
			})
			await b.call('Network.setCookie', { ...(await cookieParts()), url: base() })
			await b.call('Page.navigate', { url: `${base()}/${id}` })
			await b.waitFor(`document.querySelector('main')?.innerText.includes('reply 149')`)
			await b.waitFor(`document.querySelectorAll('.rows > [data-scroll-key]').length === 120`)
			expect(await b.evaluate(`getComputedStyle(document.querySelector('.Transcript')).overflowAnchor`)).toBe('none')
			let before = await b.evaluate(`(async () => {
				let main = document.querySelector('.Transcript'); main.dispatchEvent(new WheelEvent('wheel', {deltaY: -300})); main.scrollTop -= 300;
				await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
				window.readingPlace = () => {
					let rect = main.getBoundingClientRect();
					let row = [...main.querySelectorAll('.rows > [data-scroll-key]')].find(r => r.getBoundingClientRect().bottom > rect.top);
					return [row?.dataset.scrollKey, row?.getBoundingClientRect().top, rect.height, document.querySelector('textarea').getBoundingClientRect().top];
				}; return readingPlace();
			})()`)
			expect(before[0]).toBeTruthy()
			let after = await b.evaluate(`(async () => {
				Object.defineProperty(visualViewport, 'height', { configurable: true, value: -59 });
				visualViewport.dispatchEvent(new Event('resize'));
				await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
				let at = readingPlace(); delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize')); return at;
			})()`)
			expect(after).toEqual(before)
			let stops = await b.evaluate(`(async () => {
				let el = document.querySelector('.Transcript'), rows = el.firstElementChild
				let first = rows.querySelector('[data-scroll-key]'), writes = [], top = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
				let errors = []
				Object.defineProperty(el, 'scrollTop', { ...top, set(value) { writes.push(value); top.set.call(this, value) } })
				el.dispatchEvent(new Event('touchmove'))
				let frame = () => new Promise(r => requestAnimationFrame(r))
				for (let i=0; i<120 && first === rows.querySelector('[data-scroll-key]'); i++) {
					let row = [...rows.children].find(r=>r.getBoundingClientRect().bottom > el.getBoundingClientRect().top)
					let y = row.getBoundingClientRect().top
					top.set.call(el, el.scrollTop-160)
					await frame()
					let delta = row.getBoundingClientRect().top-y
					if (delta !== 160 || getComputedStyle(el).overflowY === 'hidden') errors.push(delta)
				}
				let advanced = first !== rows.querySelector('[data-scroll-key]')
				delete el.scrollTop
				el.dispatchEvent(new Event('touchend'))
				el.dispatchEvent(new Event('scrollend'))
				return { advanced, writes, errors }
			})()`)
			expect(stops).toEqual({ advanced: true, writes: [], errors: [] })
			let walk = (dir: number) =>
				b.evaluate(`(async () => {
				let main = document.querySelector('.Transcript'), frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
				let seen = () => { let top = main.getBoundingClientRect().top; return [...main.querySelectorAll('.rows > [data-scroll-key]')].find(r => r.getBoundingClientRect().bottom > top) }
				let jumps = [], steps = 0, still = 0
				while (steps < 1000 && still < 3) {
					let row = seen(), y = row.getBoundingClientRect().top, before = main.scrollTop
					main.dispatchEvent(new Event('touchmove'))
					main.scrollTop += ${dir} * 900
					let moved = main.scrollTop - before
					main.dispatchEvent(new Event('touchend'))
					await new Promise(r => setTimeout(r, 250)); await frame()
					steps++
					if (!row.isConnected) { jumps.push({ steps, gone: row.dataset.scrollKey }); continue }
					let off = row.getBoundingClientRect().top - (y - moved)
					if (Math.abs(off) > 2) jumps.push({ steps, off: Math.round(off), key: row.dataset.scrollKey })
					still = moved ? 0 : still + 1
				}
				return { steps, jumps: jumps.slice(0, 10), count: jumps.length, text: main.innerText.slice(0, 40), end: main.innerText.slice(-40) }
			})()`)
			let up = await walk(-1)
			expect(up.count).toBe(0)
			expect(up.text).toContain('prompt 0')
			let down = await walk(1)
			expect(down.count).toBe(0)
			expect(down.end).toContain('reply 149')
		} finally {
			await b.close()
		}
	},
	240000,
)

browserTest(
	'paged history prefills and flings upward without hitting a top wall or negative headroom',
	async () => {
		let savedBudget = pages.budget
		pages.budget = 4000
		let id = sessions.create({ cwd: '/tmp', model: 'example/model' }).id
		tabs.insert(id, 0)
		for (let t = 0; t < 160; t++) {
			history.append(id, { type: 'user', blocks: [{ type: 'text', text: `turn ${t}` }] })
			history.append(id, {
				type: 'assistant',
				block: { type: 'text', text: `body ${t}\n\n`.repeat(3 + (t % 5)) },
			})
			history.append(id, { type: 'turn_end', status: 'completed', usage: {} })
		}
		let b = await browser()
		try {
			await server.serve()
			web.start()
			await b.call('Emulation.setDeviceMetricsOverride', {
				width: 393,
				height: 793,
				deviceScaleFactor: 1,
				mobile: true,
			})
			await b.call('Network.setCookie', { ...(await cookieParts()), url: base() })
			await b.call('Page.navigate', { url: `${base()}/${id}` })
			// Snapshot holds only a small tail; idle fill fetches earlier history and reserves headroom.
			await b.waitFor(`document.querySelectorAll('.rows > [data-scroll-key]').length >= 100`)
			await b.waitFor(`(parseFloat(document.querySelector('.Transcript > .rows').style.marginTop) || 0) >= 8000`)
			let res = await b.evaluate(`(async () => {
				let el = document.querySelector('.Transcript'), rows = el.firstElementChild
				let topDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
				let blockSE = e => e.stopImmediatePropagation()
				let writes = 0, walls = 0, minMargin = Infinity, internal = false
				for (let fling = 0; fling < 4; fling++) {
					el.addEventListener('scrollend', blockSE, true)
					Object.defineProperty(el, 'scrollTop', {
						...topDesc,
						set(v) { if (!internal) writes++; topDesc.set.call(this, v) },
					})
					el.dispatchEvent(new Event('touchmove', { bubbles: true }))
					for (let f = 0; f < 25; f++) {
						let step = Math.round(320 * Math.pow(0.92, f))
						internal = true
						el.scrollTop = Math.max(0, el.scrollTop - step)
						internal = false
						if (el.scrollTop <= 1) walls++
						minMargin = Math.min(minMargin, parseFloat(rows.style.marginTop) || 0)
						if (f === 3) el.dispatchEvent(new Event('touchend', { bubbles: true }))
						await new Promise(r => requestAnimationFrame(r))
					}
					delete el.scrollTop
					el.removeEventListener('scrollend', blockSE, true)
					el.dispatchEvent(new Event('scrollend'))
					await new Promise(r => setTimeout(r, 250))
				}
				return { writes, walls, minMargin: Math.round(minMargin), first: rows.querySelector('[data-scroll-key]')?.dataset.scrollKey }
			})()`)
			expect(res.writes).toBe(0)
			expect(res.walls).toBe(0)
			expect(res.minMargin).toBeGreaterThanOrEqual(0)
		} finally {
			pages.budget = savedBudget
			await b.close()
		}
	},
	60000,
)
