// Viewport bridge for the web app. The app shell itself stays in normal
// document flow at 100% height so iOS pans smoothly across keyboard and
// QWERTY <-> Emoji switches without visualViewport chasing or tremble.
// `page()` keeps --app-* custom properties fresh for overlays (dialogs,
// popovers) and the composer's max-height, skipping visualViewport scroll
// writes while no overlay is open. `statusTap()` maintains the 1px
// scrollY park bridge for iOS status-bar taps (including frame-1 taps
// while the keyboard is open) and tracks panned keyboard state in
// html.kb, --kb, and --kb-top.

export type Box = { width: number; height: number; offsetLeft: number; offsetTop: number }

type Events = {
	addEventListener: (type: string, listener: () => void) => void
	removeEventListener: (type: string, listener: () => void) => void
}
type Source = Box & Events

export type TapOptions = {
	isJumping?: () => boolean
	onKeyboardGrow?: () => void
}

function css(box: Box): Record<string, string> {
	return {
		'--app-width': `${box.width}px`,
		'--app-height': `${box.height}px`,
		'--app-left': `${box.offsetLeft}px`,
		'--app-top': `${box.offsetTop}px`,
	}
}

// Mirrors `source` into `style` now and on every change. Answers the
// function that stops.
function sync(source: Source | undefined, style: Pick<CSSStyleDeclaration, 'setProperty'>): () => void {
	if (!source) return () => {}
	let write = () => {
		if (!(source.width > 0 && source.height > 0)) return
		for (let [k, v] of Object.entries(css(source))) style.setProperty(k, v)
	}
	write()
	for (let type of ['resize', 'scroll']) source.addEventListener(type, write)
	return () => {
		for (let type of ['resize', 'scroll']) source.removeEventListener(type, write)
	}
}

function hasOverlay(): boolean {
	return !!document.querySelector?.('dialog[open], .Panel.open')
}

// Keeps --app-* updated for overlays and composer max-height without
// causing per-frame style recalcs during native iOS keyboard pans.
function page(): () => void {
	let vv = visualViewport
	if (!vv) return () => {}
	let style = document.documentElement.style
	let last: Record<string, string> = {}
	let write = (includeOffset: boolean) => {
		// iOS WebKit can momentarily report negative heights during transitions.
		if (!(vv.width > 0 && Number.isFinite(vv.height) && vv.height >= 100)) return
		let next = css({
			width: vv.width,
			height: vv.height,
			offsetLeft: includeOffset ? vv.offsetLeft : 0,
			offsetTop: includeOffset ? vv.offsetTop : 0,
		})
		for (let [k, v] of Object.entries(next)) {
			if (last[k] !== v) {
				last[k] = v
				style.setProperty(k, v)
			}
		}
	}
	let onResize = () => write(hasOverlay())
	let onOverlay = () => {
		if (hasOverlay()) write(true)
	}
	write(hasOverlay())
	vv.addEventListener('resize', onResize)
	vv.addEventListener('scroll', onOverlay)
	document.addEventListener('focusin', onOverlay)
	document.addEventListener('toggle', onOverlay, true)
	return () => {
		vv.removeEventListener('resize', onResize)
		vv.removeEventListener('scroll', onOverlay)
		document.removeEventListener('focusin', onOverlay)
		document.removeEventListener('toggle', onOverlay, true)
	}
}

let syncKbNow: ((force?: boolean) => void) | undefined

function syncKb(force = false): void {
	syncKbNow?.(force)
}

// iOS scrolls the document to its top when the status bar is tapped,
// and tells the page nothing else. body is calc(100% + 1px) parked at
// scrollY 1 while idle so reaching 0 means a tap; while the keyboard is
// open (html.kb), a frame-1 drop in scrollY without a touch or viewport
// resize means a tap and triggers `top(true)` to blur and jump in
// parallel. Also sets html.kb, --kb, and --kb-top for top padding and
// runs a one-shot settle when QWERTY switches to the taller Emoji bar.
function statusTap(top: (blurKeyboard?: boolean) => void, opts?: TapOptions): () => void {
	let doc = document.documentElement
	let touching = false
	let dragUntil = 0
	let quietUntil = 0
	let field = () => !!document.activeElement?.matches('textarea, input:not([type="file"])')
	let modal = () => hasOverlay()
	let wasField = field()
	let fullW = typeof innerWidth === 'number' ? innerWidth : 0
	let fullH = typeof innerHeight === 'number' ? innerHeight : 0
	let readVvH = () => {
		let vv = visualViewport
		if (vv && Number.isFinite(vv.height) && vv.height >= 100) return vv.height
		return typeof innerHeight === 'number' ? innerHeight : 0
	}
	let lastH = readVvH()
	let lastWinY = typeof scrollY === 'number' ? scrollY : 0
	let parkTimer: ReturnType<typeof setTimeout> | undefined
	let blurTimer1: ReturnType<typeof setTimeout> | undefined
	let blurTimer2: ReturnType<typeof setTimeout> | undefined

	let schedulePark = (ms = 450) => {
		clearTimeout(parkTimer)
		parkTimer = setTimeout(park, ms)
	}
	let park = () => {
		if (touching) return schedulePark(250)
		let ok = !field() && !doc.classList.contains('kb') && !modal() && !document.hidden
		if (scrollY !== 1 && ok) scrollTo(0, 1)
	}
	let tabsContentHeight = () => {
		let tabs = document.querySelector?.('.Tabs') as HTMLElement | null
		if (!tabs) return 0
		let padTop = typeof getComputedStyle === 'function' ? parseFloat(getComputedStyle(tabs).paddingTop) || 0 : 0
		return Math.max(0, Math.round(tabs.offsetHeight - padTop))
	}
	let syncKeyboard = (force = false) => {
		if (!force && opts?.isJumping?.()) return
		if (typeof innerWidth === 'number' && innerWidth !== fullW) {
			fullW = innerWidth
			fullH = typeof innerHeight === 'number' ? innerHeight : fullH
		}
		let h = readVvH()
		if (h > fullH) fullH = h
		let kb = field() && !modal() && h < fullH - 120
		let wasKb = doc.classList.contains('kb')
		if (kb) {
			clearTimeout(parkTimer)
			quietUntil = performance.now() + 600
			let totalH = Math.max(fullH, doc.offsetHeight || 0)
			let pan = Math.max(0, Math.round(totalH - h))
			let topPad = Math.max(0, pan - tabsContentHeight())
			doc.style.setProperty('--kb', `${pan}px`)
			doc.style.setProperty('--kb-top', `${topPad}px`)
		} else {
			doc.style.removeProperty('--kb')
			doc.style.removeProperty('--kb-top')
		}
		if (kb !== wasKb) {
			doc.classList.toggle('kb', kb)
			if (kb) opts?.onKeyboardGrow?.()
			else {
				quietUntil = performance.now() + 600
				schedulePark(450)
			}
		}
		// iOS sometimes raises the keyboard without panning the page (e.g. a field that kept focus while
		// the app was in the background), hiding the composer. Pan to the end whenever it is hidden.
		let buried = (document.activeElement?.getBoundingClientRect?.().bottom ?? 0) > h
		if (kb && ((kb === wasKb && h < lastH - 10) || (buried && (scrollY || 0) + h < (doc.scrollHeight || 0) - 2))) {
			opts?.onKeyboardGrow?.()
			scrollTo(0, Math.max(0, (doc.scrollHeight || 0) - h))
		}
		lastH = h
		lastWinY = typeof scrollY === 'number' ? scrollY : 0
	}
	syncKbNow = syncKeyboard

	let settle = () => {
		syncKeyboard()
		if (!doc.classList.contains('kb')) {
			quietUntil = performance.now() + 600
			schedulePark(450)
		}
	}
	let onFocusIn = () => {
		if (!field()) return
		wasField = true
		clearTimeout(parkTimer)
		quietUntil = performance.now() + 600
		syncKeyboard()
	}
	let onFocusOut = () => {
		let hadField = wasField
		wasField = false
		if (!hadField) return
		quietUntil = performance.now() + 600
		clearTimeout(blurTimer1)
		clearTimeout(blurTimer2)
		blurTimer1 = setTimeout(syncKeyboard, 0)
		blurTimer2 = setTimeout(syncKeyboard, 350)
		schedulePark(500)
	}
	let onScroll = () => {
		let y = scrollY
		let prevY = lastWinY
		lastWinY = y
		let now = performance.now()
		let vvH = readVvH()

		// Frame-1 status-bar tap while keyboard is open: scrollY drops without touch or viewport resize.
		if (
			y > 0 &&
			doc.classList.contains('kb') &&
			field() &&
			!modal() &&
			!opts?.isJumping?.() &&
			!touching &&
			now >= dragUntil &&
			now >= quietUntil &&
			y < prevY - 2 &&
			Math.abs(vvH - lastH) <= 2
		) {
			quietUntil = now + 700
			top(true)
			return
		}

		if (y > 0) return
		if (touching || now < dragUntil) {
			if (!doc.classList.contains('kb')) schedulePark(Math.max(450, Math.round(dragUntil - now) + 100))
			return
		}
		if (now >= quietUntil && !modal()) {
			quietUntil = now + 700
			top(field())
		}
		if (!doc.classList.contains('kb')) schedulePark(450)
	}
	let onTouchStart = () => {
		touching = true
	}
	let onTouchEnd = (e?: Event) => {
		let te = e as TouchEvent | undefined
		touching = (te?.touches?.length ?? 0) > 0
		if (!touching) {
			dragUntil = performance.now() + (e?.type === 'touchcancel' ? 700 : 400)
			if (scrollY === 0 && !doc.classList.contains('kb')) schedulePark(450)
		}
	}
	let onWheel = () => {
		dragUntil = performance.now() + 400
	}
	let onVis = () => {
		if (!document.hidden) settle()
	}

	let vv = visualViewport
	let on: [EventTarget | null, string, (e?: Event) => void][] = [
		[window, 'scroll', onScroll],
		[window, 'resize', () => syncKeyboard()],
		[window, 'pageshow', settle],
		[document, 'focusin', onFocusIn],
		[document, 'focusout', onFocusOut],
		[document, 'touchstart', onTouchStart],
		[document, 'touchend', onTouchEnd],
		[document, 'touchcancel', onTouchEnd],
		[document, 'wheel', onWheel],
		[document, 'visibilitychange', onVis],
		[vv, 'resize', settle],
	]
	for (let [t, k, f] of on) t?.addEventListener(k, f as EventListener, { passive: true })
	quietUntil = performance.now() + 200
	requestAnimationFrame(park)
	return () => {
		clearTimeout(parkTimer)
		clearTimeout(blurTimer1)
		clearTimeout(blurTimer2)
		if (syncKbNow === syncKeyboard) syncKbNow = undefined
		for (let [t, k, f] of on) t?.removeEventListener(k, f as EventListener)
		doc.classList.remove('kb')
		doc.style.removeProperty('--kb')
		doc.style.removeProperty('--kb-top')
	}
}

export const viewport = { css, sync, page, statusTap, syncKb }
