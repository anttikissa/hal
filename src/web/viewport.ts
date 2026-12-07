// The page fits the visual viewport. iOS Safari ignores
// interactive-widget=resizes-content (WebKit bug 259770): when the
// on-screen keyboard opens it shrinks and pans the visual viewport while
// the layout viewport, and so 100dvh, stays full height, which would
// hide the composer under the keyboard or the tab strip off the top.
// So the visual viewport's height and offset go into CSS custom
// properties (--app-height, --app-top) that size and translate the app;
// without visualViewport the CSS keeps 100dvh. Chrome and Firefox
// honor the meta tag, and the same numbers are right there too.

export type Box = { width: number; height: number; offsetLeft: number; offsetTop: number }

type Events = {
	addEventListener: (type: string, listener: () => void) => void
	removeEventListener: (type: string, listener: () => void) => void
}
type Source = Box & Events

// offsetTop is how far the browser has panned the visual viewport down
// the layout viewport; translating the app there puts it back on screen.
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
	// Safari reports the keyboard as a resize, then the offset as it
	// settles as a scroll.
	for (let type of ['resize', 'scroll']) source.addEventListener(type, write)
	return () => {
		for (let type of ['resize', 'scroll']) source.removeEventListener(type, write)
	}
}

function page(): () => void {
	return sync(visualViewport ?? undefined, document.documentElement.style)
}

// iOS scrolls the document to its top when the status bar is tapped,
// and tells the page nothing else. The document is 1px taller than the
// screen (index.html) and parked at scrollY 1, so reaching 0 means a tap
// and `top` runs. Keyboard and viewport changes can also move the
// document, so 0 within 600 ms of one is ignored, then re-parked.
function statusTap(top: () => void): () => void {
	let quietUntil = 0
	let field = () => !!document.activeElement?.matches('textarea, input:not([type="file"])')
	let park = () => {
		if (scrollY !== 1 && !field()) scrollTo(0, 1)
	}
	let settle = () => {
		quietUntil = performance.now() + 600
		setTimeout(park, 300)
	}
	// Typing restores the locked layout (index.html, html.typing): the
	// keyboard must not be able to pan a scrollable document.
	let typing = () => {
		let on = field()
		if (on === document.documentElement.classList.contains('typing')) return
		quietUntil = performance.now() + 600
		if (on) scrollTo(0, 0)
		document.documentElement.classList.toggle('typing', on)
	}
	let focus = () => {
		typing()
		settle()
	}
	// A drag at the transcript's top can carry over to the document and
	// reach 0 too; a status-bar tap sends the page no touches.
	let touching = false,
		dragUntil = 0
	let onScroll = () => {
		if (scrollY > 0) return
		if (touching || performance.now() < dragUntil) return requestAnimationFrame(park)
		if (performance.now() > quietUntil && !field()) top()
		requestAnimationFrame(park)
	}
	let down = () => (touching = true)
	let up = () => {
		touching = false
		dragUntil = performance.now() + 400
	}
	let vv = visualViewport
	let on: [EventTarget | null, string, () => void][] = [
		[window, 'scroll', onScroll],
		[window, 'pageshow', settle],
		[document, 'focusin', focus],
		[
			document,
			'focusout',
			() => {
				quietUntil = performance.now() + 600
				setTimeout(focus)
			},
		],
		[document, 'touchstart', down],
		[document, 'touchend', up],
		[document, 'touchcancel', up],
		[vv, 'resize', settle],
	]
	for (let [t, k, f] of on) t?.addEventListener(k, f, { passive: true })
	focus()
	return () => {
		for (let [t, k, f] of on) t?.removeEventListener(k, f)
		document.documentElement.classList.remove('typing')
	}
}

export const viewport = { css, sync, page, statusTap }
