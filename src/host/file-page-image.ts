// Standalone dark full-screen image viewer page (task f01), rendered by
// host/file-page.ts for /image/<name> and image files under /file/<path>.
// Same gestures and fixed hideable overlays as the in-app web viewer, with
// a SHA-256 CSP hash for its inline script.

import { createHash } from 'crypto'

const closeSvg = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 4 16 16M16 4 4 16"/></svg>'

// Tap toggles the fixed overlays, swipe down closes at 1x zoom,
// pinch / double-tap / wheel zoom and pan inside scaled bounds.
const imageScript = `(() => {
const body = document.body
const stage = document.querySelector('.stage')
const img = stage.querySelector('img')
const backdrop = document.querySelector('.backdrop')
const resetBtn = document.querySelector('.zoom-reset')
const closeEl = document.querySelector('.close')
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches
const goBack = () => { if (history.length > 1) history.back(); else location.href = '/' }
closeEl.onclick = (e) => { if (history.length > 1) { e.preventDefault(); history.back() } }

let scale = 1, x = 0, y = 0, dragY = 0, closing = false, quiet = false, dragging = false
let mode = 'none', downX = 0, downY = 0, downAt = 0, sx = 0, sy = 0
let pinch = { dist: 1, mx: 0, my: 0, scale: 1, x: 0, y: 0 }
let vel = { y: 0, t: 0, vy: 0 }
let lastTap = null, tapTimer = 0
const pts = new Map()

const clamp = (n, a, b) => Math.max(a, Math.min(b, n))
const metrics = () => {
	const r = stage.getBoundingClientRect()
	return { vw: r.width || innerWidth, vh: r.height || innerHeight, bw: img.offsetWidth || r.width, bh: img.offsetHeight || r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }
}
const clampPan = (px, py, s, m) => {
	if (s <= 1) return [0, 0]
	const mx = Math.max(0, (m.bw * s - m.vw) / 2), my = Math.max(0, (m.bh * s - m.vh) / 2)
	return [clamp(px, -mx, mx), clamp(py, -my, my)]
}
const apply = (anim) => {
	img.classList.toggle('animated', !!anim && !reduced())
	backdrop.classList.toggle('animated', !!anim && !reduced())
	if (dragY > 0) {
		const s = 1 - Math.min(dragY / 1400, 0.12)
		img.style.transform = 'translate3d(0,' + dragY + 'px,0) scale(' + s + ')'
		backdrop.style.opacity = closing ? '0' : String(Math.max(0.18, 1 - dragY / 360))
	} else {
		img.style.transform = scale === 1 && !x && !y ? 'none' : 'translate3d(' + x + 'px,' + y + 'px,0) scale(' + scale + ')'
		backdrop.style.opacity = closing ? '0' : '1'
	}
	img.style.opacity = closing ? '0' : ''
	body.classList.toggle('quiet', quiet || dragging || closing)
	if (resetBtn) {
		resetBtn.hidden = scale <= 1.02
		if (scale > 1.02) resetBtn.textContent = scale.toFixed(1) + '×'
	}
}
const zoomAt = (nextScale, fx, fy, anim) => {
	const m = metrics()
	const s = clamp(nextScale, 1, 6)
	if (s <= 1.02) { scale = 1; x = 0; y = 0 }
	else {
		const ratio = s / scale
		;[x, y] = clampPan(fx - (fx - x) * ratio, fy - (fy - y) * ratio, s, m)
		scale = s
	}
	dragY = 0
	apply(anim)
}
const dismiss = () => {
	clearTimeout(tapTimer)
	if (reduced()) return goBack()
	closing = true; dragging = false
	dragY = Math.max(metrics().vh * 0.45, dragY + 180)
	apply(true)
	setTimeout(goBack, 160)
}
const startPinch = () => {
	const [a, b] = [...pts.values()]
	if (!a || !b) return
	const m = metrics()
	mode = 'pinch'; dragging = false; dragY = 0
	pinch = { dist: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)), mx: (a.x + b.x) / 2 - m.cx, my: (a.y + b.y) / 2 - m.cy, scale, x, y }
	apply(false)
}
const handleTap = (px, py) => {
	const now = performance.now()
	if (lastTap && now - lastTap.t <= 240 && Math.hypot(px - lastTap.x, py - lastTap.y) <= 32) {
		clearTimeout(tapTimer); lastTap = null
		const m = metrics()
		zoomAt(scale > 1.05 ? 1 : 2.5, px - m.cx, py - m.cy, true)
		return
	}
	lastTap = { t: now, x: px, y: py }
	clearTimeout(tapTimer)
	tapTimer = setTimeout(() => { lastTap = null; quiet = !quiet; apply(false) }, 240)
}

stage.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false })
stage.addEventListener('pointerdown', (e) => {
	if (closing || (e.pointerType === 'mouse' && e.button !== 0)) return
	try { stage.setPointerCapture(e.pointerId) } catch {}
	pts.set(e.pointerId, { x: e.clientX, y: e.clientY })
	if (pts.size === 2) { clearTimeout(tapTimer); lastTap = null; return startPinch() }
	if (pts.size > 2) return
	downX = e.clientX; downY = e.clientY; downAt = performance.now(); sx = x; sy = y
	vel = { y: 0, t: downAt, vy: 0 }
	mode = scale > 1.02 ? 'pan' : 'tap'
})
stage.addEventListener('pointermove', (e) => {
	if (!pts.has(e.pointerId) || closing) return
	pts.set(e.pointerId, { x: e.clientX, y: e.clientY })
	if (mode === 'pinch' && pts.size >= 2) {
		const [a, b] = [...pts.values()]
		const m = metrics()
		const dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y))
		const mx = (a.x + b.x) / 2 - m.cx, my = (a.y + b.y) / 2 - m.cy
		const s = clamp(pinch.scale * (dist / pinch.dist), 1, 6)
		const ratio = s / pinch.scale
		;[x, y] = clampPan(mx - (pinch.mx - pinch.x) * ratio, my - (pinch.my - pinch.y) * ratio, s, m)
		scale = s; dragY = 0
		return apply(false)
	}
	if (pts.size !== 1) return
	const dx = e.clientX - downX, dy = e.clientY - downY
	if (mode === 'tap') {
		if (Math.hypot(dx, dy) < 8) return
		if (dy > 0 && dy >= Math.abs(dx) * 0.8) { clearTimeout(tapTimer); lastTap = null; mode = 'dismiss'; dragging = true }
		else { mode = 'ignore'; return }
	}
	if (mode === 'dismiss') {
		dragY = Math.max(0, dy)
		const now = performance.now(), dt = now - vel.t
		if (dt > 8) vel = { y: dragY, t: now, vy: (dragY - vel.y) / dt }
		return apply(false)
	}
	if (mode === 'pan') {
		;[x, y] = clampPan(sx + dx, sy + dy, scale, metrics())
		apply(false)
	}
})
const endPointer = (e) => {
	if (!pts.has(e.pointerId)) return
	const p = pts.get(e.pointerId)
	pts.delete(e.pointerId)
	try { if (stage.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId) } catch {}
	if (mode === 'pinch') {
		if (pts.size === 1) { const r = [...pts.values()][0]; downX = r.x; downY = r.y; sx = x; sy = y; mode = scale > 1.02 ? 'pan' : 'ignore' }
		else if (pts.size === 0) { mode = 'none'; if (scale < 1.05) zoomAt(1, 0, 0, true) }
		return
	}
	if (mode === 'dismiss') {
		mode = 'none'
		if (dragY >= 96 || (dragY >= 24 && vel.vy >= 0.45)) return dismiss()
		dragging = false; dragY = 0; return apply(true)
	}
	if (mode === 'pan') {
		const moved = Math.hypot(p.x - downX, p.y - downY)
		mode = 'none'
		if (moved < 8 && performance.now() - downAt < 320) handleTap(p.x, p.y)
		return
	}
	if (mode === 'tap') {
		mode = 'none'
		if (performance.now() - downAt < 350) handleTap(p.x, p.y)
		return
	}
	mode = 'none'
}
stage.addEventListener('pointerup', endPointer)
stage.addEventListener('pointercancel', endPointer)
stage.addEventListener('wheel', (e) => {
	if (closing) return
	e.preventDefault()
	const m = metrics()
	zoomAt(scale * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), e.clientX - m.cx, e.clientY - m.cy, false)
}, { passive: false })
if (resetBtn) resetBtn.onclick = () => zoomAt(1, 0, 0, true)
document.addEventListener('keydown', (e) => {
	if (e.altKey || e.ctrlKey || e.metaKey) return
	if (e.key === 'Escape') { e.preventDefault(); goBack() }
	else if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomAt(scale * 1.4, 0, 0, true) }
	else if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomAt(scale / 1.4, 0, 0, true) }
	else if (e.key === '0') { e.preventDefault(); zoomAt(1, 0, 0, true) }
	else if (e.key === 'h' || (e.key === ' ' && !e.target.closest('a, button'))) { e.preventDefault(); quiet = !quiet; apply(false) }
})
})()`
const imageHash = createHash('sha256').update(imageScript).digest('base64')

function escape(s: string): string {
	return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

function render(name: string, rawUrl: string, alt: string, headerHtml: string, css: string): Response {
	let html = `<!doctype html><html class="page"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escape(name)}</title><style>${css}
:where(*) { touch-action: manipulation; }
* { box-sizing: border-box; }
html { color-scheme: dark; background: var(--canvas); color: var(--text); overscroll-behavior: none; }
body { margin: 0; background: var(--canvas); color: var(--text); font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow: hidden; height: 100dvh; }
.backdrop { position: fixed; inset: 0; background: var(--canvas); }
.backdrop.animated { transition: opacity 180ms cubic-bezier(0.23, 1, 0.32, 1); }
.stage { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; touch-action: none; user-select: none; -webkit-user-select: none; overflow: hidden; }
.stage img { max-width: 100%; max-height: 100%; object-fit: contain; transform-origin: center center; will-change: transform; }
.stage img.animated { transition: transform 180ms cubic-bezier(0.23, 1, 0.32, 1), opacity 160ms cubic-bezier(0.23, 1, 0.32, 1); }
.overlay { position: fixed; left: 0; right: 0; z-index: 1; background: color-mix(in oklab, var(--canvas) 92%, transparent); color: var(--text); transition: opacity 160ms cubic-bezier(0.23, 1, 0.32, 1), transform 160ms cubic-bezier(0.23, 1, 0.32, 1), visibility 0s; }
.overlay.top { top: 0; display: flex; align-items: center; gap: 12px; padding: max(10px, env(safe-area-inset-top)) max(12px, env(safe-area-inset-right)) 10px max(12px, env(safe-area-inset-left)); border-bottom: 1px solid color-mix(in oklab, var(--border) 35%, transparent); }
.overlay.bottom { bottom: 0; padding: 10px max(12px, env(safe-area-inset-right)) max(10px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left)); border-top: 1px solid color-mix(in oklab, var(--border) 35%, transparent); }
body.quiet .overlay { opacity: 0; pointer-events: none; visibility: hidden; transition: opacity 140ms cubic-bezier(0.23, 1, 0.32, 1), transform 140ms cubic-bezier(0.23, 1, 0.32, 1), visibility 0s linear 140ms; }
body.quiet .overlay.top { transform: translateY(-8px); }
body.quiet .overlay.bottom { transform: translateY(8px); }
.meta { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.meta .label { color: var(--quiet); }
.close { flex: none; width: 44px; height: 44px; display: inline-flex; align-items: center; justify-content: center; background: var(--button); color: var(--text); border: 1px solid color-mix(in oklab, var(--border) 45%, transparent); border-radius: 0; text-decoration: none; }
.close svg { width: 20px; height: 20px; stroke: currentColor; stroke-width: 2; stroke-linecap: round; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; }
.actions a, .actions button { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; color: var(--text); font: inherit; border-radius: 0; cursor: pointer; }
.actions a { padding: 0 4px; text-decoration: underline; text-underline-offset: 2px; }
.actions a.download, .actions button.zoom-reset { background: var(--button); border: 1px solid color-mix(in oklab, var(--border) 45%, transparent); padding: 0 14px; text-decoration: none; }
.actions button.zoom-reset { margin-left: auto; }
.actions button[hidden] { display: none; }
@media (prefers-reduced-motion: reduce) { .overlay, body.quiet .overlay, .stage img.animated, .backdrop.animated { transition: none; } body.quiet .overlay.top, body.quiet .overlay.bottom { transform: none; } }
</style></head><body class="image-viewer"><div class="backdrop"></div><main class="stage"><img src="${escape(rawUrl)}" alt="${escape(alt)}" draggable="false"></main><header class="overlay top"><div class="meta">${headerHtml}</div><a class="close" href="/" aria-label="Close">${closeSvg}</a></header><footer class="overlay bottom"><div class="actions"><a href="${escape(rawUrl)}">Open original</a><a class="download" href="${escape(rawUrl)}" download="${escape(name)}">Download</a><button type="button" class="zoom-reset" hidden>1.0×</button></div></footer><script>${imageScript}</script></body></html>`
	return new Response(html, {
		headers: {
			'content-type': 'text/html; charset=utf-8',
			// Where the file lives changes when a prompt copies it.
			'cache-control': 'no-store',
			'content-security-policy': `default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'sha256-${imageHash}'`,
		},
	})
}

export const filePageImage = { render }
