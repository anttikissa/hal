/// <reference lib="dom" />
// Full-screen dark image viewer overlay (task f01): intercepts plain taps
// on Hal image links without leaving the page or moving transcript scroll.
// Tap the image to hide or show the fixed overlays, swipe down to close at
// 1x zoom, pinch / double-tap / wheel to zoom, drag to pan while zoomed.

import { createEffect, createMemo, createSignal, flush, onSettled, Show, untrack } from 'solid-js'
import { app } from '../app.ts'
import { imageViewer, type ViewerImage, type ViewerTransform } from '../image-viewer.ts'
import { Icon } from './Icon.tsx'

type Point = { x: number; y: number }
type Mode = 'none' | 'tap' | 'dismiss' | 'pan' | 'pinch' | 'ignore'

const rest: ViewerTransform = { scale: 1, x: 0, y: 0, dragY: 0 }

export function ImageViewer() {
	let box!: HTMLDialogElement
	let stage!: HTMLDivElement
	let imgEl: HTMLImageElement | undefined
	let opener: HTMLElement | undefined

	let [item, setItem] = createSignal<ViewerImage | undefined>(undefined)
	let [chrome, setChrome] = createSignal(true)
	let [dims, setDims] = createSignal<{ w: number; h: number } | undefined>(undefined)
	let [failed, setFailed] = createSignal(false)
	let [tf, setTf] = createSignal<ViewerTransform>(rest)
	let [dragging, setDragging] = createSignal(false)
	let [animating, setAnimating] = createSignal(false)
	let [closing, setClosing] = createSignal(false)

	// Synchronous mirror of `tf()` so rapid pointer events never read a
	// pre-flush Solid 2 signal value.
	let live: ViewerTransform = { ...rest }
	let applyTf = (next: ViewerTransform) => {
		live = next
		setTf(next)
	}

	let pointers = new Map<number, Point>()
	let mode: Mode = 'none'
	let downPt: Point = { x: 0, y: 0 }
	let downAt = 0
	let startTf: ViewerTransform = rest
	let pinchStart = { dist: 1, mx: 0, my: 0, scale: 1, x: 0, y: 0 }
	let vel = { y: 0, t: 0, vy: 0 }
	let lastTap: { time: number; x: number; y: number } | undefined
	let tapTimer: ReturnType<typeof setTimeout> | undefined
	let closeTimer: ReturnType<typeof setTimeout> | undefined

	let clearTimers = () => {
		if (tapTimer) clearTimeout(tapTimer)
		if (closeTimer) clearTimeout(closeTimer)
		tapTimer = undefined
		closeTimer = undefined
	}

	let stageMetrics = () => {
		let r = stage.getBoundingClientRect()
		let bw = imgEl?.offsetWidth || r.width
		let bh = imgEl?.offsetHeight || r.height
		return {
			vw: r.width || innerWidth,
			vh: r.height || innerHeight,
			bw,
			bh,
			cx: r.left + r.width / 2,
			cy: r.top + r.height / 2,
		}
	}

	let reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches

	let finishClose = () => {
		clearTimers()
		pointers.clear()
		mode = 'none'
		setClosing(false)
		setDragging(false)
		setAnimating(false)
		imageViewer.close()
	}

	let dismissAnimated = () => {
		clearTimers()
		if (reduced()) return finishClose()
		let { vh } = stageMetrics()
		setClosing(true)
		setDragging(false)
		setAnimating(true)
		applyTf({ ...live, dragY: Math.max(vh * 0.45, live.dragY + 180) })
		closeTimer = setTimeout(finishClose, 160)
	}

	let setZoomAnimated = (nextScale: number, fx = 0, fy = 0) => {
		let { vw, vh, bw, bh } = stageMetrics()
		let next = imageViewer.zoomAt(live, nextScale, fx, fy, vw, vh, bw, bh)
		setAnimating(!reduced())
		applyTf({ ...next, dragY: 0 })
	}

	let resetZoom = () => setZoomAnimated(1, 0, 0)

	let startPinch = () => {
		let [a, b] = [...pointers.values()]
		if (!a || !b) return
		let { cx, cy } = stageMetrics()
		mode = 'pinch'
		setDragging(false)
		setAnimating(false)
		pinchStart = {
			dist: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
			mx: (a.x + b.x) / 2 - cx,
			my: (a.y + b.y) / 2 - cy,
			scale: live.scale,
			x: live.x,
			y: live.y,
		}
		if (live.dragY) applyTf({ ...live, dragY: 0 })
	}

	let onPointerDown = (e: PointerEvent) => {
		if (closing() || (e.pointerType === 'mouse' && e.button !== 0)) return
		if (e.target instanceof Element && e.target.closest('a, button')) return
		try {
			stage.setPointerCapture(e.pointerId)
		} catch {}
		pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
		setAnimating(false)
		if (pointers.size === 2) {
			clearTimers()
			lastTap = undefined
			startPinch()
			return
		}
		if (pointers.size > 2) return
		downPt = { x: e.clientX, y: e.clientY }
		downAt = performance.now()
		startTf = { ...live }
		vel = { y: 0, t: downAt, vy: 0 }
		mode = startTf.scale > 1.02 ? 'pan' : 'tap'
	}

	let onPointerMove = (e: PointerEvent) => {
		if (!pointers.has(e.pointerId) || closing()) return
		pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
		if (mode === 'pinch' && pointers.size >= 2) {
			let [a, b] = [...pointers.values()]
			if (!a || !b) return
			let { vw, vh, bw, bh, cx, cy } = stageMetrics()
			let dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y))
			let mx = (a.x + b.x) / 2 - cx
			let my = (a.y + b.y) / 2 - cy
			let scale = Math.max(1, Math.min(6, pinchStart.scale * (dist / pinchStart.dist)))
			let ratio = scale / pinchStart.scale
			let pan = imageViewer.clampPan(
				mx - (pinchStart.mx - pinchStart.x) * ratio,
				my - (pinchStart.my - pinchStart.y) * ratio,
				scale,
				vw,
				vh,
				bw,
				bh,
			)
			applyTf({ scale, x: pan.x, y: pan.y, dragY: 0 })
			return
		}
		if (pointers.size !== 1) return
		let dx = e.clientX - downPt.x
		let dy = e.clientY - downPt.y
		if (mode === 'tap') {
			if (Math.hypot(dx, dy) < 8) return
			if (dy > 0 && dy >= Math.abs(dx) * 0.8) {
				clearTimers()
				lastTap = undefined
				mode = 'dismiss'
				setDragging(true)
			} else {
				mode = 'ignore'
				return
			}
		}
		if (mode === 'dismiss') {
			let dragY = Math.max(0, dy)
			let now = performance.now()
			let dt = now - vel.t
			if (dt > 8) vel = { y: dragY, t: now, vy: (dragY - vel.y) / dt }
			applyTf({ scale: 1, x: 0, y: 0, dragY })
			return
		}
		if (mode === 'pan') {
			let { vw, vh, bw, bh } = stageMetrics()
			let pan = imageViewer.clampPan(startTf.x + dx, startTf.y + dy, startTf.scale, vw, vh, bw, bh)
			applyTf({ scale: startTf.scale, x: pan.x, y: pan.y, dragY: 0 })
		}
	}

	let handleTap = (x: number, y: number) => {
		let now = performance.now()
		if (lastTap && now - lastTap.time <= 240 && Math.hypot(x - lastTap.x, y - lastTap.y) <= 32) {
			clearTimers()
			lastTap = undefined
			let { cx, cy } = stageMetrics()
			setZoomAnimated(live.scale > 1.05 ? 1 : 2.5, x - cx, y - cy)
			return
		}
		lastTap = { time: now, x, y }
		clearTimers()
		tapTimer = setTimeout(() => {
			lastTap = undefined
			tapTimer = undefined
			setChrome((c) => !c)
		}, 240)
	}

	let onPointerEnd = (e: PointerEvent) => {
		if (!pointers.has(e.pointerId)) return
		let lifted = pointers.get(e.pointerId)!
		pointers.delete(e.pointerId)
		try {
			if (stage.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId)
		} catch {}

		if (mode === 'pinch') {
			if (pointers.size === 1) {
				let rem = [...pointers.values()][0]!
				downPt = { ...rem }
				startTf = { ...live }
				mode = startTf.scale > 1.02 ? 'pan' : 'ignore'
			} else if (pointers.size === 0) {
				mode = 'none'
				if (live.scale < 1.05) setZoomAnimated(1, 0, 0)
			}
			return
		}
		if (mode === 'dismiss') {
			mode = 'none'
			if (imageViewer.shouldDismiss(live.dragY, vel.vy)) return dismissAnimated()
			setDragging(false)
			setAnimating(!reduced())
			applyTf({ ...rest })
			return
		}
		if (mode === 'pan') {
			let moved = Math.hypot(lifted.x - downPt.x, lifted.y - downPt.y)
			mode = 'none'
			if (moved < 8 && performance.now() - downAt < 320) handleTap(lifted.x, lifted.y)
			return
		}
		if (mode === 'tap') {
			mode = 'none'
			if (performance.now() - downAt < 350) handleTap(lifted.x, lifted.y)
			return
		}
		mode = 'none'
	}

	let onWheel = (e: WheelEvent) => {
		if (closing()) return
		e.preventDefault()
		let { vw, vh, bw, bh, cx, cy } = stageMetrics()
		let factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002))
		let next = imageViewer.zoomAt(live, live.scale * factor, e.clientX - cx, e.clientY - cy, vw, vh, bw, bh)
		setAnimating(false)
		applyTf({ ...next, dragY: 0 })
	}

	let onKeyDown = (e: KeyboardEvent) => {
		if (e.altKey || e.ctrlKey || e.metaKey) return
		if (e.key === '+' || e.key === '=') {
			e.preventDefault()
			setZoomAnimated(live.scale * 1.4, 0, 0)
		} else if (e.key === '-' || e.key === '_') {
			e.preventDefault()
			setZoomAnimated(live.scale / 1.4, 0, 0)
		} else if (e.key === '0') {
			e.preventDefault()
			resetZoom()
		} else if (e.key === 'h' || (e.key === ' ' && !(e.target instanceof Element && e.target.closest('a, button')))) {
			e.preventDefault()
			setChrome((c) => !c)
		}
	}

	onSettled(() => {
		imageViewer.changed = () => setItem(imageViewer.state.item)
		setItem(imageViewer.state.item)
		// Plain clicks on Hal image links open the dark overlay in place;
		// Cmd-click, middle-click and copy-link keep native browser behavior.
		let onClick = (e: MouseEvent) => {
			if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
			let a = e.target instanceof Element ? e.target.closest('a') : null
			if (!a) return
			let img = a.querySelector('img')
			let found = imageViewer.fromLink(
				{
					href: a.getAttribute('href') ?? '',
					hasImg: !!img,
					imgAlt: img?.getAttribute('alt') ?? undefined,
					download: a.hasAttribute('download'),
					insideViewer: !!a.closest('.ImageViewer'),
				},
				location.href,
			)
			if (!found) return
			e.preventDefault()
			opener = a
			imageViewer.open(found)
			flush()
		}
		let blockGesture = (e: Event) => e.preventDefault()
		document.addEventListener('click', onClick, true)
		stage.addEventListener('gesturestart', blockGesture, { passive: false })
		stage.addEventListener('wheel', onWheel, { passive: false })
		return () => {
			clearTimers()
			document.removeEventListener('click', onClick, true)
			stage.removeEventListener('gesturestart', blockGesture)
			stage.removeEventListener('wheel', onWheel)
		}
	})

	createEffect(item, (cur) =>
		untrack(() => {
			clearTimers()
			pointers.clear()
			mode = 'none'
			if (cur) {
				setChrome(true)
				setDims(undefined)
				setFailed(false)
				setDragging(false)
				setAnimating(false)
				setClosing(false)
				applyTf({ ...rest })
				if (!box.open) box.showModal()
			} else if (box.open) {
				box.close()
				if (opener?.isConnected) opener.focus({ preventScroll: true })
				opener = undefined
			}
		}),
	)

	let meta = createMemo(() => imageViewer.formatMeta(dims(), item()?.sizeText))
	let backdropOpacity = () => (closing() ? 0 : imageViewer.dragBackdrop(tf().dragY))
	let imgTransform = () => {
		let t = tf()
		if (t.dragY > 0) return `translate3d(0, ${t.dragY}px, 0) scale(${imageViewer.dragScale(t.dragY)})`
		if (t.scale === 1 && t.x === 0 && t.y === 0) return 'none'
		return `translate3d(${t.x}px, ${t.y}px, 0) scale(${t.scale})`
	}
	let onCancel = (e: Event) => {
		e.preventDefault()
		finishClose()
	}

	return (
		<dialog
			ref={(e) => (box = e)}
			class={['ImageViewer', 'page', { quiet: !chrome() || dragging() || closing(), closing: closing() }]}
			aria-label={item()?.label ?? 'Image viewer'}
			onCancel={onCancel}
			onKeyDown={onKeyDown}
		>
			<div class={['backdrop', { animated: animating() }]} style={{ opacity: String(backdropOpacity()) }} />
			<div
				ref={(e) => (stage = e)}
				class="stage"
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={onPointerEnd}
				onPointerCancel={onPointerEnd}
			>
				<Show when={item()}>
					{(cur) => (
						<Show
							when={!failed()}
							fallback={
								<div class="error-box">
									<p>Could not load image.</p>
									<a href={cur().originalUrl} target="_blank" rel="noopener">
										Open original
									</a>
								</div>
							}
						>
							<img
								ref={(e) => (imgEl = e)}
								class={{ animated: animating() }}
								src={cur().src}
								alt={cur().label}
								draggable={false}
								style={{ transform: imgTransform(), opacity: closing() ? '0' : undefined }}
								onLoad={(e) => {
									setFailed(false)
									if (e.currentTarget.naturalWidth)
										setDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })
								}}
								onError={() => {
									setFailed(true)
									app.imageFailed()
								}}
							/>
						</Show>
					)}
				</Show>
			</div>
			<Show when={item()}>
				{(cur) => (
					<>
						<header class="overlay top">
							<div class="meta">
								<span class="name">{cur().label}</span>
								<Show when={meta()}>{(m) => <span class="detail">{` (${m()})`}</span>}</Show>
							</div>
							<button type="button" class="close" aria-label="Close" onClick={finishClose}>
								<Icon name="close" />
							</button>
						</header>
						<footer class="overlay bottom">
							<div class="actions">
								<a href={cur().originalUrl} target="_blank" rel="noopener">
									Open original
								</a>
								<a class="download" href={cur().originalUrl} download={cur().downloadName}>
									Download
								</a>
								<Show when={cur().pageUrl}>
									{(p) => (
										<a class="file-link" href={p()} target="_blank" rel="noopener">
											File info
										</a>
									)}
								</Show>
								<Show when={tf().scale > 1.02}>
									<button type="button" class="zoom-reset" aria-label="Reset zoom" onClick={resetZoom}>
										{tf().scale.toFixed(1)}×
									</button>
								</Show>
							</div>
						</footer>
					</>
				)}
			</Show>
		</dialog>
	)
}
