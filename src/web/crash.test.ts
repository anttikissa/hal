// Unit tests for the browser Guru Meditation crash reporter (src/web/crash.ts).

import { afterEach, describe, expect, test } from 'bun:test'
import { crash } from './crash.ts'

afterEach(() => crash.resetForTest())

describe('crash reporter', () => {
	test('formatTime formats local timestamps without ISO T or Z', () => {
		let text = crash.formatTime(new Date(2026, 11, 14, 6, 37, 5).getTime())
		expect(text).toBe('2026-12-14 06:37:05')
		expect(text).not.toContain('T')
		expect(text).not.toContain('Z')
	})

	test('isBenignResizeObserver ignores only errorless ResizeObserver loop notifications', () => {
		expect(
			crash.isBenignResizeObserver({
				error: null,
				message: 'ResizeObserver loop completed with undelivered notifications.',
			} as ErrorEvent),
		).toBe(true)
		expect(
			crash.isBenignResizeObserver({
				error: new Error('real error'),
				message: 'ResizeObserver loop completed with undelivered notifications.',
			} as ErrorEvent),
		).toBe(false)
		expect(
			crash.isBenignResizeObserver({
				error: null,
				message: 'Script error.',
			} as ErrorEvent),
		).toBe(false)
	})

	test('report records complete error details and caps history at 10 entries', () => {
		let err = new TypeError('cannot read property x')
		crash.report('Uncaught error', err)
		expect(crash.entries()).toHaveLength(1)
		expect(crash.entries()[0]!.code).toBe('00000003.0000DEAD')
		expect(crash.entries()[0]!.message).toContain('TypeError: cannot read property x')
		expect(crash.entries()[0]!.detail).toContain('crash.test.ts')

		for (let i = 0; i < 12; i++) crash.show('Unhandled rejection', `boom ${i}`)
		expect(crash.entries()).toHaveLength(10)
		expect(crash.entries().at(-1)!.message).toBe('boom 11')
	})
})
