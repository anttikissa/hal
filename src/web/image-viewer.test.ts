// Tests for in-app image viewer link matching and gesture math.

import { expect, test } from 'bun:test'
import { imageViewer } from './image-viewer.ts'

const base = 'https://hal.example/55-pad'

test('fromLink opens same-origin image pages, image blobs, shared images and x-safari Hal links', () => {
	expect(imageViewer.fromLink({ href: '/image/oiuvyp.png' }, base)).toEqual({
		key: 'blob:oiuvyp',
		src: '/raw/oiuvyp.png',
		originalUrl: '/raw/oiuvyp.png',
		downloadName: 'oiuvyp.png',
		label: 'image/oiuvyp.png',
		pageUrl: '/image/oiuvyp.png',
	})

	expect(
		imageViewer.fromLink({ href: '/blob/55-pad/oiuvyp', hasImg: true, imgAlt: '[image 492 kB png]' }, base),
	).toEqual({
		key: 'blob:oiuvyp',
		src: '/blob/55-pad/oiuvyp',
		originalUrl: '/blob/55-pad/oiuvyp',
		downloadName: 'oiuvyp.png',
		label: 'oiuvyp.png',
		sizeText: '492 kB',
	})

	expect(imageViewer.fromLink({ href: '/file/shots/screen.webp' }, base)).toEqual({
		key: 'file:shots/screen.webp',
		src: '/raw/shots/screen.webp',
		originalUrl: '/raw/shots/screen.webp',
		downloadName: 'screen.webp',
		label: 'file/shots/screen.webp',
		pageUrl: '/file/shots/screen.webp',
	})

	expect(imageViewer.fromLink({ href: 'x-safari-https://hal.example/image/abc123.jpg' }, base)).toEqual({
		key: 'blob:abc123',
		src: '/raw/abc123.jpg',
		originalUrl: '/raw/abc123.jpg',
		downloadName: 'abc123.jpg',
		label: 'image/abc123.jpg',
		pageUrl: '/image/abc123.jpg',
	})
})

test('fromLink skips text blobs, non-image files, downloads, external origins and links inside the viewer', () => {
	expect(imageViewer.fromLink({ href: '/blob/55-pad/oiuvyp', hasImg: false }, base)).toBeUndefined()
	expect(imageViewer.fromLink({ href: '/paste/0005ab.txt' }, base)).toBeUndefined()
	expect(imageViewer.fromLink({ href: '/file/notes.md' }, base)).toBeUndefined()
	expect(imageViewer.fromLink({ href: '/image/oiuvyp.png', download: true }, base)).toBeUndefined()
	expect(imageViewer.fromLink({ href: '/image/oiuvyp.png', insideViewer: true }, base)).toBeUndefined()
	expect(imageViewer.fromLink({ href: 'https://other.example/image/oiuvyp.png' }, base)).toBeUndefined()
	expect(imageViewer.fromLink({ href: 'x-safari-https://other.example/image/oiuvyp.png' }, base)).toBeUndefined()
})

test('collect deduplicates prompt image links and matching CardPicture blobs while preserving order and metadata', () => {
	let links = [
		{ href: '/paste/0001ab.txt' },
		{ href: '/image/8ycbvs.png' },
		{ href: '/image/ircka4.png' },
		{ href: '/blob/55-pad/8ycbvs', hasImg: true, imgAlt: '[image 120 kB png]' },
		{ href: '/blob/55-pad/ircka4', hasImg: true, imgAlt: '[image 94 kB jpg]' },
	]
	let fromCard = imageViewer.collect(links, 4, base)
	expect(fromCard?.index).toBe(1)
	expect(fromCard?.items).toEqual([
		{
			key: 'blob:8ycbvs',
			src: '/raw/8ycbvs.png',
			originalUrl: '/raw/8ycbvs.png',
			downloadName: '8ycbvs.png',
			label: 'image/8ycbvs.png',
			pageUrl: '/image/8ycbvs.png',
			sizeText: '120 kB',
		},
		{
			key: 'blob:ircka4',
			src: '/raw/ircka4.png',
			originalUrl: '/raw/ircka4.png',
			downloadName: 'ircka4.png',
			label: 'image/ircka4.png',
			pageUrl: '/image/ircka4.png',
			sizeText: '94 kB',
		},
	])
	expect(imageViewer.collect(links, 0, base)).toBeUndefined()
})

test('open, step and close navigate within gallery bounds', () => {
	let a = imageViewer.fromLink({ href: '/image/8ycbvs.png' }, base)!
	let b = imageViewer.fromLink({ href: '/image/ircka4.png' }, base)!
	imageViewer.open(a, [a, b], 0)
	expect(imageViewer.state.index).toBe(0)
	expect(imageViewer.state.item).toEqual(a)
	expect(imageViewer.step(-1)).toBe(false)
	expect(imageViewer.step(1)).toBe(true)
	expect(imageViewer.state.index).toBe(1)
	expect(imageViewer.state.item).toEqual(b)
	expect(imageViewer.step(1)).toBe(false)
	expect(imageViewer.step(-1)).toBe(true)
	expect(imageViewer.state.item).toEqual(a)
	imageViewer.close()
	expect(imageViewer.state.item).toBeUndefined()
	expect(imageViewer.state.items).toEqual([])
})

test('swipeOffset applies rubber-band resistance only at gallery edges', () => {
	expect(imageViewer.swipeOffset(-60, false, true)).toBe(-60)
	expect(imageViewer.swipeOffset(-60, false, false)).toBe(-15)
	expect(imageViewer.swipeOffset(60, true, false)).toBe(60)
	expect(imageViewer.swipeOffset(60, false, false)).toBe(15)
})

test('swipeStep advances on distance or fast horizontal flick within bounds', () => {
	expect(imageViewer.swipeStep(-80, 0, 390, false, true)).toBe(1)
	expect(imageViewer.swipeStep(-25, -0.5, 390, false, true)).toBe(1)
	expect(imageViewer.swipeStep(-25, -0.1, 390, false, true)).toBe(0)
	expect(imageViewer.swipeStep(-120, -1, 390, false, false)).toBe(0)
	expect(imageViewer.swipeStep(80, 0, 390, true, false)).toBe(-1)
	expect(imageViewer.swipeStep(25, 0.5, 390, true, false)).toBe(-1)
	expect(imageViewer.swipeStep(120, 1, 390, false, true)).toBe(0)
})

test('zoomAt anchors the focal point and clamps pan inside scaled bounds', () => {
	let zoomed = imageViewer.zoomAt({ scale: 1, x: 0, y: 0 }, 2, 100, -50, 400, 800, 400, 600)
	expect(zoomed.scale).toBe(2)
	// Focal point (100, -50) shifts by -(2 - 1) * focal, clamped to maxX=200, maxY=200.
	expect(zoomed.x).toBe(-100)
	expect(zoomed.y).toBe(50)

	// Extreme focal point clamps to the scaled edge.
	let edge = imageViewer.zoomAt({ scale: 1, x: 0, y: 0 }, 2, 500, 500, 400, 800, 400, 600)
	expect(edge).toEqual({ scale: 2, x: -200, y: -200 })

	// Near 1x snaps cleanly back to origin.
	expect(imageViewer.zoomAt(zoomed, 1.01, 0, 0, 400, 800, 400, 600)).toEqual({ scale: 1, x: 0, y: 0 })
})

test('shouldDismiss triggers on a long pull or a fast downward flick, not small nudges', () => {
	expect(imageViewer.shouldDismiss(10, 0)).toBe(false)
	expect(imageViewer.shouldDismiss(95, 0.1)).toBe(false)
	expect(imageViewer.shouldDismiss(96, 0)).toBe(true)
	expect(imageViewer.shouldDismiss(30, 0.5)).toBe(true)
	expect(imageViewer.shouldDismiss(20, 1.2)).toBe(false)
})
