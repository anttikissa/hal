// Full-screen in-app image viewer state, link matching, and gesture math
// (task f01). Pure decisions stay here so unit tests run without a DOM;
// components/ImageViewer.tsx drives the top-layer dialog from it.

export type ViewerImage = {
	key: string
	src: string
	originalUrl: string
	downloadName: string
	label: string
	pageUrl?: string
	sizeText?: string
}

export type ViewerTransform = {
	scale: number
	x: number
	y: number
	dragX: number
	dragY: number
}

export type LinkLike = {
	href: string
	hasImg?: boolean
	imgAlt?: string
	download?: boolean
	insideViewer?: boolean
}

const imagePagePath = /^\/image\/([0-9a-z]{6}\.(?:png|jpg|jpeg|gif|webp))$/i
const sharedImagePath = /^\/file\/((?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:png|jpg|jpeg|gif|webp))$/i
const blobImagePath = /^\/blob\/([\w-]+)\/([0-9a-z]{6}|[0-9a-f]{12})$/
const labelPattern = /^\[image(?: ([\d.]+ [kM]?B))? (png|jpe?g|gif|webp)\]$/i

const state: { item?: ViewerImage; items: ViewerImage[]; index: number } = { items: [], index: -1 }

function open(item: ViewerImage, items?: ViewerImage[], index?: number): void {
	let list = items?.length ? items : [item]
	let at = index !== undefined && index >= 0 && index < list.length ? index : list.findIndex((x) => x.key === item.key)
	if (at < 0) {
		list = [item]
		at = 0
	}
	imageViewer.state.items = list
	imageViewer.state.index = at
	imageViewer.state.item = list[at]
	imageViewer.changed()
}

function step(delta: -1 | 1): boolean {
	let next = imageViewer.state.index + delta
	if (next < 0 || next >= imageViewer.state.items.length) return false
	imageViewer.state.index = next
	imageViewer.state.item = imageViewer.state.items[next]
	imageViewer.changed()
	return true
}

function close(): void {
	if (!imageViewer.state.item) return
	imageViewer.state.item = undefined
	imageViewer.state.items = []
	imageViewer.state.index = -1
	imageViewer.changed()
}

// Whether a plain click on an <a> should open in the in-app image viewer.
// Leaves external links, [download] links, text blobs, and links inside
// the viewer itself to native browser navigation.
function fromLink(link: LinkLike, baseHref: string): ViewerImage | undefined {
	if (link.download || link.insideViewer || !link.href) return undefined
	let raw = link.href.startsWith('x-safari-') ? link.href.slice('x-safari-'.length) : link.href
	let base: URL, url: URL
	try {
		base = new URL(baseHref)
		url = new URL(raw, base)
	} catch {
		return undefined
	}
	if (url.origin !== base.origin) return undefined
	let img = imagePagePath.exec(url.pathname)
	if (img) {
		let name = img[1]!
		return {
			key: `blob:${name.slice(0, 6).toLowerCase()}`,
			src: `/raw/${name}`,
			originalUrl: `/raw/${name}`,
			downloadName: name,
			label: `image/${name}`,
			pageUrl: url.pathname,
		}
	}
	let shared = sharedImagePath.exec(url.pathname)
	if (shared) {
		let rel = shared[1]!
		return {
			key: `file:${rel}`,
			src: `/raw/${rel}`,
			originalUrl: `/raw/${rel}`,
			downloadName: rel.split('/').pop()!,
			label: `file/${rel}`,
			pageUrl: url.pathname,
		}
	}
	let blob = blobImagePath.exec(url.pathname)
	if (blob && link.hasImg) {
		let parsed = link.imgAlt ? labelPattern.exec(link.imgAlt.trim()) : null
		let ext = parsed?.[2]?.toLowerCase() === 'jpeg' ? 'jpg' : (parsed?.[2]?.toLowerCase() ?? 'png')
		let downloadName = `${blob[2]!}.${ext}`
		return {
			key: `blob:${blob[2]!.toLowerCase()}`,
			src: url.pathname,
			originalUrl: url.pathname,
			downloadName,
			label: downloadName,
			sizeText: parsed?.[1],
		}
	}
	return undefined
}

// Collects unique gallery images from a scope's links in document order,
// deduplicating [image/<name>] links against their matching CardPicture blob
// while keeping metadata (pageUrl, sizeText) from both.
function collect(
	links: LinkLike[],
	clickedIndex: number,
	baseHref: string,
): { items: ViewerImage[]; index: number } | undefined {
	let items: ViewerImage[] = []
	let byKey = new Map<string, number>()
	let active = -1
	for (let i = 0; i < links.length; i++) {
		let parsed = imageViewer.fromLink(links[i]!, baseHref)
		if (!parsed) continue
		let existing = byKey.get(parsed.key)
		if (existing === undefined) {
			byKey.set(parsed.key, items.length)
			items.push(parsed)
			if (i === clickedIndex) active = items.length - 1
		} else {
			let cur = items[existing]!
			items[existing] = {
				...cur,
				pageUrl: cur.pageUrl ?? parsed.pageUrl,
				sizeText: cur.sizeText ?? parsed.sizeText,
			}
			if (i === clickedIndex) active = existing
		}
	}
	if (active < 0) return undefined
	return { items, index: active }
}

function clamp(n: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, n))
}

// Keep a zoomed image covering its container instead of drifting off-screen.
function clampPan(
	x: number,
	y: number,
	scale: number,
	vw: number,
	vh: number,
	bw: number,
	bh: number,
): { x: number; y: number } {
	if (scale <= 1) return { x: 0, y: 0 }
	let maxX = Math.max(0, (bw * scale - vw) / 2)
	let maxY = Math.max(0, (bh * scale - vh) / 2)
	return { x: clamp(x, -maxX, maxX), y: clamp(y, -maxY, maxY) }
}

// Scale around focal point (fx, fy) measured from the stage center.
function zoomAt(
	cur: Pick<ViewerTransform, 'scale' | 'x' | 'y'>,
	nextScale: number,
	fx: number,
	fy: number,
	vw: number,
	vh: number,
	bw: number,
	bh: number,
): { scale: number; x: number; y: number } {
	let scale = clamp(nextScale, 1, 6)
	if (scale <= 1.02) return { scale: 1, x: 0, y: 0 }
	let ratio = scale / cur.scale
	let pan = imageViewer.clampPan(fx - (fx - cur.x) * ratio, fy - (fy - cur.y) * ratio, scale, vw, vh, bw, bh)
	return { scale, ...pan }
}

// Swipe-down dismiss threshold: either dragged far enough or flicked downward.
function shouldDismiss(dragY: number, velocityY: number): boolean {
	return dragY >= 96 || (dragY >= 24 && velocityY >= 0.45)
}

// Horizontal swipe feedback at 1x zoom: 1:1 toward an existing neighbor, gentle
// rubber-band resistance at the first and last image.
function swipeOffset(dx: number, canPrev: boolean, canNext: boolean): number {
	return (dx > 0 && canPrev) || (dx < 0 && canNext) ? dx : dx * 0.25
}

// Horizontal swipe release: -1 for previous, 1 for next, 0 to snap back.
function swipeStep(dragX: number, velocityX: number, vw: number, canPrev: boolean, canNext: boolean): -1 | 0 | 1 {
	let dist = Math.min(80, Math.max(40, vw * 0.2))
	if (dragX < 0 && canNext && (-dragX >= dist || (-dragX >= 20 && -velocityX >= 0.4))) return 1
	if (dragX > 0 && canPrev && (dragX >= dist || (dragX >= 20 && velocityX >= 0.4))) return -1
	return 0
}

function dragBackdrop(dragY: number): number {
	return Math.max(0.18, 1 - Math.max(0, dragY) / 360)
}

function dragScale(dragY: number): number {
	return 1 - Math.min(Math.max(0, dragY) / 1400, 0.12)
}

function formatMeta(dims?: { w: number; h: number }, sizeText?: string): string {
	return [dims ? `${dims.w} × ${dims.h}` : '', sizeText ?? ''].filter(Boolean).join(', ')
}

export const imageViewer = {
	state,
	changed: (): void => {},
	open,
	step,
	close,
	fromLink,
	collect,
	clampPan,
	zoomAt,
	shouldDismiss,
	swipeOffset,
	swipeStep,
	dragBackdrop,
	dragScale,
	formatMeta,
}
