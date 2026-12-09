import { expect, test } from 'bun:test'
import { viewport } from './viewport.ts'

test('the page follows the visual viewport as the keyboard opens, until stopped; without one nothing is written', () => {
	let listeners = new Map<string, () => void>()
	let source = {
		width: 390,
		height: 800,
		offsetLeft: 0,
		offsetTop: 0,
		addEventListener: (type: string, f: () => void) => void listeners.set(type, f),
		removeEventListener: (type: string, f: () => void) => void (listeners.get(type) === f && listeners.delete(type)),
	}
	let css: Record<string, string> = {}
	let stop = viewport.sync(source, { setProperty: (k: string, v: string | null) => void (css[k] = v ?? '') })
	expect(css).toEqual({ '--app-width': '390px', '--app-height': '800px', '--app-left': '0px', '--app-top': '0px' })
	// The keyboard shrinks the viewport, then Safari pans it down.
	source.height = 450
	listeners.get('resize')!()
	source.offsetTop = 120
	listeners.get('scroll')!()
	expect(css).toEqual({ '--app-width': '390px', '--app-height': '450px', '--app-left': '0px', '--app-top': '120px' })
	// Pinching/panning while typing changes width too: the app follows the
	// visible rectangle so overlays stay on screen.
	source.width = 195
	source.height = 225
	source.offsetLeft = 90
	listeners.get('resize')!()
	listeners.get('scroll')!()
	expect(css).toEqual({ '--app-width': '195px', '--app-height': '225px', '--app-left': '90px', '--app-top': '120px' })
	stop()
	expect(listeners.size).toBe(0)
	let written = 0
	viewport.sync(undefined, { setProperty: () => void written++ })()
	expect(written).toBe(0)
})

test('statusTap tracks keyboard pan, settles Emoji growth, ignores settle window, and detects frame-1 status taps', () => {
	let emitter = () => {
		let map = new Map<string, Set<(e?: unknown) => void>>()
		return {
			addEventListener: (t: string, f: (e?: unknown) => void) => (map.get(t) ?? map.set(t, new Set()).get(t)!).add(f),
			removeEventListener: (t: string, f: (e?: unknown) => void) => void map.get(t)?.delete(f),
			emit: (t: string, e?: unknown) => map.get(t)?.forEach((f) => f(e)),
		}
	}
	let g = globalThis as Record<string, unknown>
	let keys = [
		'window',
		'document',
		'visualViewport',
		'innerWidth',
		'innerHeight',
		'scrollY',
		'scrollTo',
		'getComputedStyle',
		'requestAnimationFrame',
		'setTimeout',
		'clearTimeout',
	]
	let saved = Object.fromEntries(keys.map((k) => [k, g[k]]))
	let savedNow = performance.now
	let now = 1000
	let win = emitter()
	let vv = Object.assign(emitter(), { width: 390, height: 852, offsetLeft: 0, offsetTop: 0 })
	let classes = new Set<string>()
	let vars: Record<string, string> = {}
	let tabsEl = { offsetHeight: 147 }
	let doc = Object.assign(emitter(), {
		hidden: false,
		activeElement: null as { matches: (s: string) => boolean } | null,
		querySelector: (s: string) => (s === '.Tabs' ? tabsEl : null),
		documentElement: {
			offsetHeight: 852,
			scrollHeight: 853,
			classList: {
				contains: (c: string) => classes.has(c),
				toggle: (c: string, on?: boolean) => (on ? classes.add(c) : classes.delete(c)),
				remove: (c: string) => classes.delete(c),
			},
			style: {
				setProperty: (k: string, v: string) => void (vars[k] = v),
				removeProperty: (k: string) => void delete vars[k],
			},
		},
	})
	let timers = new Map<number, () => void>()
	let nextId = 1
	let scrollCalls: number[] = []
	try {
		performance.now = () => now
		g.window = win
		g.document = doc
		g.visualViewport = vv
		g.innerWidth = 390
		g.innerHeight = 852
		g.scrollY = 1
		g.scrollTo = (_x: number, y: number) => {
			scrollCalls.push(y)
			g.scrollY = y
		}
		g.getComputedStyle = () => ({ paddingTop: '59px' })
		g.requestAnimationFrame = (f: () => void) => (f(), 0)
		g.setTimeout = (f: () => void) => {
			let id = nextId++
			timers.set(id, f)
			return id
		}
		g.clearTimeout = (id: number) => void timers.delete(id)
		let flushTimers = () => {
			let run = [...timers.values()]
			timers.clear()
			for (let f of run) f()
		}
		let tops: boolean[] = []
		let grows = 0
		let stop = viewport.statusTap((blur) => tops.push(!!blur), {
			onKeyboardGrow: () => grows++,
		})
		// Focus composer and open keyboard (pan = 852 - 516 = 336; tabs content = 147 - 59 = 88 -> kb-top = 248).
		doc.activeElement = { matches: (s) => s.includes('textarea') }
		doc.emit('focusin')
		vv.height = 516
		g.scrollY = 336
		vv.emit('resize')
		expect(classes.has('kb')).toBe(true)
		expect(vars).toEqual({ '--kb': '336px', '--kb-top': '248px' })
		expect(grows).toBe(1)

		// Switching QWERTY -> Emoji shrinks viewport further and triggers one-shot bottom settle.
		vv.height = 472
		vv.emit('resize')
		expect(vars).toEqual({ '--kb': '380px', '--kb-top': '292px' })
		expect(grows).toBe(2)
		expect(scrollCalls.at(-1)).toBe(853 - 472)

		// Frame-1 status-bar tap while keyboard is open: scrollY drops past quiet window -> top(true).
		now += 1000
		g.scrollY = 350
		win.emit('scroll')
		expect(tops).toEqual([true])

		// Blur composer and close keyboard; scrollY=0 during settle window is ignored.
		doc.activeElement = null
		doc.emit('focusout')
		vv.height = 852
		g.scrollY = 0
		win.emit('scroll')
		flushTimers()
		expect(classes.has('kb')).toBe(false)
		expect(vars).toEqual({})
		now += 450
		g.scrollY = 0
		win.emit('scroll')
		expect(tops).toEqual([true])

		// Viewport resize extends the quiet window by another 600 ms.
		vv.emit('resize')
		now += 500
		g.scrollY = 0
		win.emit('scroll')
		expect(tops).toEqual([true])

		// Once settled, an idle status-bar tap reaching scrollY 0 triggers top(false).
		now += 200
		g.scrollY = 0
		win.emit('scroll')
		expect(tops).toEqual([true, false])
		stop()
	} finally {
		performance.now = savedNow
		for (let k of keys) {
			if (saved[k] === undefined) delete g[k]
			else g[k] = saved[k]
		}
	}
})
