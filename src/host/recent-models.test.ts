// The ranking the user asked for: regulars first, a new version replaces
// the old one at once, a weekly model stays, a one-day trial never shows.

import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { clock } from './clock.ts'
import { recentModels } from './recent-models.ts'

let dir = mkdtempSync(`${tmpdir()}/hal-recent-`)
let spies: { mockRestore(): void }[] = []
afterEach(() => {
	for (let s of spies) s.mockRestore()
	rmSync(dir, { recursive: true, force: true })
})

test('ranks by days of use, one entry per model line', () => {
	let now = new Date(2026, 0, 1, 12).getTime()
	spies = [
		spyOn(clock, 'now').mockImplementation(() => now),
		spyOn(recentModels, 'file').mockReturnValue(`${dir}/recent-models.ason`),
	]
	for (let i = 0; i < 28; i++, now += 86_400_000) {
		recentModels.used('a/opus-5-5')
		if (i % 7 === 0) recentModels.used('go/deepseek-v4.1-flash')
		if (i === 26) for (let n = 0; n < 50; n++) recentModels.used('go/trial-1')
	}
	let all = ['a/opus-5-5', 'a/opus-5-6', 'go/deepseek-v4.1-flash', 'go/trial-1']
	expect(recentModels.list(all)).toEqual(['a/opus-5-5', 'go/deepseek-v4.1-flash'])
	recentModels.used('a/opus-5-6')
	expect(recentModels.list(all)).toEqual(['a/opus-5-6', 'go/deepseek-v4.1-flash'])
	expect(recentModels.list(['a/opus-5-6'])).toEqual(['a/opus-5-6'])
	now += 31 * 86_400_000
	expect(recentModels.list(all)).toEqual([])
})
