// Browser performance and crash-visibility guards at 400+ tabs on a phone
// viewport: closed tab sheet mounts 0 rows, offscreen tabs do not animate,
// tabs events preserve SVG identity, transcript images lazy-load, initial
// paint is dark, and crashes surface a visible Guru Meditation overlay.

import { expect } from 'bun:test'
import type { Tab } from '../common/protocol.ts'
import { blobs } from './blobs.ts'
import { host } from './host.ts'
import { history } from './history.ts'
import { server } from './server.ts'
import { sessions } from './sessions.ts'
import { tabs } from './tabs.ts'
import { web } from './web.ts'
import { useWeb, base, cookieParts } from './web-fixture.test.ts'
import { browser, browserTest, useChrome } from './web-chrome-fixture.test.ts'

useWeb()
useChrome()

const PNG_1X1 = Buffer.from(
	'89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8d' +
		'b00000000049454e44ae426082',
	'hex',
)

function syntheticTabs(firstId: string, count: number, now: number): Tab[] {
	return Array.from({ length: count }, (_, i) => {
		let id = i === 0 ? firstId : `${100 + i}-tab`
		if (i === 1 || i === 2 || (i > 110 && i <= 160))
			return {
				id,
				name: `Working ${i}`,
				cwd: '/tmp',
				model: 'example/model',
				state: { type: 'running', phase: 'streaming' },
			}
		if (i > 2 && i <= 50)
			return {
				id,
				name: `Asking ${i}`,
				cwd: '/tmp',
				model: 'example/model',
				state: { type: 'idle' },
				question: 'ordinary',
				attention: true,
				attentionAt: now - i * 60_000,
			}
		if (i > 50 && i <= 100)
			return {
				id,
				name: `Done ${i}`,
				cwd: '/tmp',
				model: 'example/model',
				state: { type: 'idle' },
				attention: true,
				attentionAt: now - (i - 50) * 30_000,
			}
		if (i > 100 && i <= 110)
			return {
				id,
				name: `Failed ${i}`,
				cwd: '/tmp',
				model: 'example/model',
				state: { type: 'error', message: 'boom' },
				attention: true,
				attentionAt: now - 15_000,
			}
		return { id, name: `Idle ${i}`, cwd: '/tmp', model: 'example/model', state: { type: 'idle' } }
	})
}

browserTest(
	'400 tabs on a phone keep closed sheet empty, bound animations onscreen, preserve SVGs, and lazy-load images',
	async () => {
		let id = tabs.create('/tmp')
		let { blob } = blobs.store(id, 'image/png', PNG_1X1.toString('base64'))
		history.append(id, {
			type: 'user',
			blocks: [{ type: 'image', blob, mediaType: 'image/png' }],
		})
		let b = await browser()
		try {
			await server.serve()
			web.start()
			await b.call('Network.setCookie', { ...(await cookieParts()), url: base() })
			await b.call('Emulation.setDeviceMetricsOverride', {
				width: 393,
				height: 800,
				deviceScaleFactor: 3,
				mobile: true,
			})
			await b.call('Page.navigate', { url: `${base()}/${id}` })
			await b.waitFor(`!!document.querySelector('.Tabs .strip .tab') && !!document.querySelector('.Card.image img')`)

			// Dark initial canvas & theme-color meta (no white flash).
			let theme = await b.evaluate(`(() => ({
				meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content') ?? '',
				bg: getComputedStyle(document.documentElement).backgroundColor,
				imgLoading: document.querySelector('.Card.image img')?.getAttribute('loading'),
				imgDecoding: document.querySelector('.Card.image img')?.getAttribute('decoding'),
			}))()`)
			expect(theme.meta).toMatch(/^#[0-9a-f]{6}$/)
			expect(theme.bg).not.toBe('rgb(255, 255, 255)')
			expect(theme.bg).not.toBe('rgba(0, 0, 0, 0)')
			expect(theme.imgLoading).toBe('lazy')
			expect(theme.imgDecoding).toBe('async')

			// Deliver 400 tabs with 115 animated-eligible statuses (50 asking, 50 fresh done, 10 failed, 5 working).
			let now = Date.now()
			let list = syntheticTabs(id, 400, now)
			for (let c of host.state.clients) c.deliver({ type: 'tabs', tabs: list })
			await b.waitFor(`document.querySelector('.Tabs .count .num')?.textContent === '400'`)
			await b.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)

			let initial = await b.evaluate(`(() => {
				let anims = document.getAnimations().filter(a => a.effect?.target?.closest?.('.Tabs'))
				let transformAnims = anims.filter(a => a.effect?.getKeyframes?.().some(k => 'transform' in k && k.transform !== undefined))
				return {
					mountedRailTabs: document.querySelectorAll('.Tabs .track .tab').length,
					railSvgs: document.querySelectorAll('.Tabs .track svg').length,
					sheetRows: document.querySelectorAll('.Tabs .sheet li').length,
					sheetListSvgs: document.querySelectorAll('.Tabs .sheet ul svg').length,
					blinks: document.querySelectorAll('.Tabs .marker.blink').length,
					tabAnims: anims.length,
					transformAnims: transformAnims.length,
					dot: document.querySelector('.Tabs .count .dot')?.dataset.mark ?? '',
				}
			})()`)
			expect(initial.mountedRailTabs).toBeGreaterThan(0)
			expect(initial.mountedRailTabs).toBeLessThanOrEqual(25)
			expect(initial.railSvgs).toBeLessThanOrEqual(25)
			expect(initial.sheetRows).toBe(0)
			expect(initial.sheetListSvgs).toBe(0)
			expect(initial.blinks).toBeGreaterThan(0)
			expect(initial.blinks).toBeLessThanOrEqual(15)
			expect(initial.tabAnims).toBeLessThanOrEqual(15)
			expect(initial.transformAnims).toBe(0)
			expect(initial.dot).toBe('failed')

			// A tabs update changing one unrelated tab must preserve existing visible SVG nodes.
			await b.evaluate(`window.__svgRef = document.querySelector('.Tabs .track .tab[data-id="103-tab"] svg')`)
			let nextList = list.map((t, i) => (i === 350 ? { ...t, name: 'Updated 350' } : { ...t }))
			for (let c of host.state.clients) c.deliver({ type: 'tabs', tabs: nextList })
			await b.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
			expect(
				await b.evaluate(
					`document.querySelector('.Tabs .track .tab[data-id="103-tab"] svg') === window.__svgRef && window.__svgRef !== null`,
				),
			).toBe(true)

			// Scrolling far right shifts the virtualized rail window: old tabs unmount, target mounts, working dot uses CSS span (0 SVGs).
			await b.evaluate(`document.querySelector('.Tabs .track').scrollTo({ left: 56 * 120, behavior: 'instant' })`)
			await b.waitFor(`!!document.querySelector('.Tabs .track .tab[data-id="220-tab"]')`)
			await b.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
			let scrolled = await b.evaluate(`(() => ({
				mountedRailTabs: document.querySelectorAll('.Tabs .track .tab').length,
				blinks: document.querySelectorAll('.Tabs .marker.blink').length,
				firstMounted: !!document.querySelector('.Tabs .track .tab[data-id="103-tab"]'),
				nearMounted: !!document.querySelector('.Tabs .track .tab[data-id="220-tab"]'),
				nearHasDotMark: !!document.querySelector('.Tabs .track .tab[data-id="220-tab"] .dot-mark'),
				nearSvgCount: document.querySelectorAll('.Tabs .track .tab[data-id="220-tab"] svg').length,
			}))()`)
			expect(scrolled.mountedRailTabs).toBeLessThanOrEqual(25)
			expect(scrolled.firstMounted).toBe(false)
			expect(scrolled.nearMounted).toBe(true)
			expect(scrolled.nearHasDotMark).toBe(true)
			expect(scrolled.nearSvgCount).toBe(0)
			expect(scrolled.blinks).toBeGreaterThan(0)
			expect(scrolled.blinks).toBeLessThanOrEqual(15)

			// Opening the tab sheet mounts rows on demand; closing unmounts them back to 0.
			await b.evaluate(`document.querySelector('.Tabs .count').click()`)
			await b.waitFor(
				`document.querySelector('.Tabs .sheet').open && document.querySelectorAll('.Tabs .sheet li').length === 400`,
			)
			await b.evaluate(`document.querySelector('.Tabs .sheet .sheet-close').click()`)
			await b.waitFor(
				`!document.querySelector('.Tabs .sheet').open && document.querySelectorAll('.Tabs .sheet li').length === 0`,
			)
		} finally {
			await b.close()
		}
	},
	25_000,
)

browserTest(
	'crashes show a Guru Meditation overlay on JS errors and unclean process reloads, never on normal reloads',
	async () => {
		let id = sessions.create({ cwd: '/tmp', model: 'example/model' }).id
		tabs.insert(id, 0)
		let b = await browser()
		try {
			await server.serve()
			web.start()
			await b.call('Network.setCookie', { ...(await cookieParts()), url: base() })
			await b.call('Page.navigate', { url: `${base()}/${id}` })
			await b.waitFor(`!!document.querySelector('.Chat')`)
			expect(await b.evaluate(`!!document.querySelector('.GuruMeditation')`)).toBe(false)

			// Normal reload writes clean state on pagehide and never shows a crash screen.
			await b.call('Page.reload', {})
			await b.waitFor(`!!document.querySelector('.Chat')`)
			await Bun.sleep(250)
			expect(await b.evaluate(`!!document.querySelector('.GuruMeditation')`)).toBe(false)

			// Uncaught runtime error immediately opens the Guru Meditation overlay with full details.
			await b.evaluate(`setTimeout(() => { throw new Error('kaboom-test-crash') }, 0)`)
			await b.waitFor(`!!document.querySelector('.GuruMeditation')`)
			let crashText = await b.evaluate(`document.querySelector('.GuruMeditation')?.textContent ?? ''`)
			expect(crashText).toContain('Software Failure')
			expect(crashText).toContain('Guru Meditation #00000003.0000DEAD')
			expect(crashText).toContain('kaboom-test-crash')
			expect(b.diagnostics.some((d) => d.includes('kaboom-test-crash'))).toBe(true)
			b.diagnostics.length = 0

			// Dismiss clears it.
			await b.evaluate(
				`[...document.querySelectorAll('.GuruMeditation button')].find(b => b.textContent === 'Dismiss').click()`,
			)
			await b.waitFor(`!document.querySelector('.GuruMeditation')`)

			// Simulate an unclean foreground browser process termination (no pagehide/visibilitychange) before reload.
			await b.call('Page.enable', {})
			let added = await b.call('Page.addScriptToEvaluateOnNewDocument', {
				source: `sessionStorage.setItem('hal.alive', JSON.stringify({ id: 'dead-tab', state: 'visible', at: Date.now() - 5000, path: '/${id}', version: 'test' }))`,
			})
			let identifier = added.result.identifier as string
			try {
				await b.call('Page.reload', {})
				await b.waitFor(`!!document.querySelector('.GuruMeditation')`)
				let jetsamText = await b.evaluate(`document.querySelector('.GuruMeditation')?.textContent ?? ''`)
				expect(jetsamText).toContain('Guru Meditation #8000000B.0000DEAD')
				expect(jetsamText).toContain('Browser process crash')
			} finally {
				await b.call('Page.removeScriptToEvaluateOnNewDocument', { identifier })
			}
		} finally {
			await b.close()
		}
	},
	25_000,
)
