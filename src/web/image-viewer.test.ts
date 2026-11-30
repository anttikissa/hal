// Tests for in-app image viewer link matching and gesture math.

import { expect, test } from 'bun:test'
import { imageViewer } from './image-viewer.ts'

const base = 'https://hal.example/55-pad'

test('fromLink opens same-origin image pages, image blobs, shared images and x-safari Hal links', () => {
	expect(imageViewer.fromLink({ href: '/image/oiuvyp.png' }, base)).toEqual({
		src: '/raw/oiuvyp.png',
		originalUrl: '/raw/oiuvyp.png',
		downloadName: 'oiuvyp.png',
		label: 'image/oiuvyp.png',
		pageUrl: '/image/oiuvyp.png',
	})

	expect(
		imageViewer.fromLink({ href: '/blob/55-pad/oiuvyp', hasImg: true, imgAlt: '[image 492 kB png]' }, base),
	).toEqual({
		src: '/blob/55-pad/oiuvyp',
		originalUrl: '/blob/55-pad/oiuvyp',
		downloadName: 'oiuvyp.png',
		label: 'oiuvyp.png',
		sizeText: '492 kB',
	})

	expect(imageViewer.fromLink({ href: '/file/shots/screen.webp' }, base)).toEqual({
		src: '/raw/shots/screen.webp',
		originalUrl: '/raw/shots/screen.webp',
		downloadName: 'screen.webp',
		label: 'file/shots/screen.webp',
		pageUrl: '/file/shots/screen.webp',
	})

	expect(imageViewer.fromLink({ href: 'x-safari-https://hal.example/image/abc123.jpg' }, base)).toEqual({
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
