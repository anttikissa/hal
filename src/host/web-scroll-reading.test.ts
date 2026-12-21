// Checks that the browser keeps the text being read in place as content
// changes above and below it (task tzg).
import { expect } from 'bun:test'
import type { StreamEvent } from '../common/blocks.ts'
import { blobs } from './blobs.ts'
import { history } from './history.ts'
import { tabs } from './tabs.ts'
import { turns } from './turns.ts'
import { server } from './server.ts'
import { web } from './web.ts'
import { useWeb, base, cookieParts, providerHome } from './web-fixture.test.ts'
import { browser, browserTest, useChrome } from './web-chrome-fixture.test.ts'

useWeb()
useChrome()

for (let anchoring of [true, false])
	browserTest(
		`an unpinned reader keeps the same text through content layout changes${anchoring ? '' : ', without scroll anchoring'}`,
		async () => {
			providerHome()
			let b = await browser(),
				release = () => {},
				finish = () => {}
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
				if (!anchoring)
					await b.evaluate(
						`document.head.append(Object.assign(document.createElement('style'), { textContent: '* { overflow-anchor: none !important }' }))`,
					)
				let advance = new Promise<void>((r) => {
						release = r
					}),
					end = new Promise<void>((r) => {
						finish = r
					})
				turns.stream = () =>
					(async function* (): AsyncGenerator<StreamEvent> {
						yield {
							type: 'text',
							text:
								'| Key | Description |\n|---|---|\n' +
								Array.from(
									{ length: 50 },
									(_, i) => `| Row ${i} | ${'A description with several words. '.repeat(6)} |`,
								).join('\n') +
								'\n',
						}
						await advance
						yield { type: 'text', text: `| ${'W'.repeat(60)} | Last row |\n\nFinished table.` }
						await end
						yield { type: 'done', reason: 'end' }
					})()
				await b.waitFor(
					`(() => { let t = document.querySelector('textarea'); t.value = 'go'; t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return !document.querySelector('#notice').textContent })()`,
				)
				await b.waitFor(`document.querySelector('.Transcript')?.innerText.includes('Row 48')`)
				release()
				await b.waitFor(`document.querySelector('.Transcript')?.innerText.includes('Finished table.')`)
				await b.evaluate(`(async () => {
				let t = document.querySelector('.Transcript');
				window.reading = [...t.querySelectorAll('td span')].find(e => e.textContent === 'Row 25');
				t.scrollTop += reading.getBoundingClientRect().top - t.getBoundingClientRect().top - t.clientHeight / 2;
				await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
				window.readingTop = reading.getBoundingClientRect().top;
			})()`)
				for (let change of [
					`let p = document.createElement('div'); p.id = 'above-reader'; p.style.height = '180px'; rows.prepend(p)`,
					`document.querySelector('#above-reader').style.height = '340px'`,
					`let p = document.createElement('div'); p.style.height = '180px'; rows.append(p)`,
				]) {
					await b.evaluate(`(() => { let rows = document.querySelector('.Transcript .rows'); ${change} })()`)
					await b.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
					expect(await b.evaluate(`Math.abs(reading.getBoundingClientRect().top - readingTop)`)).toBeLessThanOrEqual(1)
				}
				await b.evaluate(`(async () => {
				let t = document.querySelector('.Transcript');
				t.scrollTop = t.scrollHeight-t.clientHeight-20;
				await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
				let p = document.createElement('div'); p.style.height = '200px'; t.querySelector('.rows').append(p);
				await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
			})()`)
				expect(
					await b.evaluate(
						`((t) => t.scrollHeight - t.clientHeight - t.scrollTop)(document.querySelector('.Transcript'))`,
					),
				).toBe(20)
			} finally {
				release()
				finish()
				await b.close()
			}
		},
		20000,
	)

browserTest(
	'a screenshot above an upward swipe loads after a tab switch without moving the reply',
	async () => {
		providerHome()
		let id = tabs.create('/tmp'),
			other = tabs.create('/tmp')
		let { blob } = blobs.store(
			id,
			'image/png',
			'iVBORw0KGgoAAAANSUhEUgAAAHgAAAEEAQAAAADLiM1xAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAG0lEQVR4nO3BgQAAAADDoPlT3+AEVQEAAAB8AxBAAAFGOA0dAAAAAElFTkSuQmCC',
		)
		history.append(id, {
			type: 'user',
			blocks: [
				{ type: 'text', text: 'screenshot' },
				{ type: 'image', blob, mediaType: 'image/png' },
			],
		})
		history.append(id, { type: 'assistant', block: { type: 'text', text: 'Reading this reply.\n'.repeat(100) } })
		history.append(id, { type: 'turn_end', status: 'completed', usage: {} })
		let b = await browser()
		try {
			await server.serve()
			web.start()
			await b.call('Network.setCookie', { ...(await cookieParts()), url: base() })
			await b.call('Emulation.setDeviceMetricsOverride', {
				width: 393,
				height: 852,
				deviceScaleFactor: 1,
				mobile: true,
			})
			await b.call('Page.navigate', { url: `${base()}/${other}` })
			let link = `document.querySelector('.track a[href="/${id}"]')`
			await b.waitFor(`!!${link}`)
			await b.evaluate(`${link}.click()`)
			await b.waitFor(`!!document.querySelector('.Card.image img') && !!document.querySelector('.Card.assistant')`)
			let drift = await b.evaluate(`(async () => {
			let t=document.querySelector('.Transcript'), img=t.querySelector('.image img'), reply=t.querySelector('.Card:last-of-type')
			t.style.overflowAnchor='none'
			let frame=()=>new Promise(r=>requestAnimationFrame(r))
			img.loading='eager'
			await img.decode()
			let errors=[]
			for (let scrollFirst of [true,false]) {
				img.style.display='none'
				await frame(); await frame()
				t.scrollTop=650
				await frame(); await frame()
				let before=reply.getBoundingClientRect().top
				if (scrollFirst) await new Promise(r=>setTimeout(r,0))
				t.scrollTop-=24
				img.style.display=''
				await frame(); await frame()
				errors.push(reply.getBoundingClientRect().top-before-24)
			}
			return errors
		})()`)
			expect(drift).toEqual([0, 0])
		} finally {
			await b.close()
		}
	},
	20000,
)
