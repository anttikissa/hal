// Verify request image limits without changing the original files.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { crc32, deflateSync } from 'zlib'
import { blobs } from './blobs.ts'
import { imageFit } from './image-fit.ts'
import { paths } from './paths.ts'
import { sessions } from './sessions.ts'

let home = ''
let priorHome = paths.state.home

function makePng(width: number, height: number, noisy = false): Buffer {
	let chunk = (type: string, data: Buffer) => {
		let body = Buffer.concat([Buffer.from(type, 'latin1'), data])
		let n = (v: number) => Buffer.from([v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255])
		return Buffer.concat([n(data.length), body, n(crc32(body))])
	}
	let ihdr = Buffer.alloc(13)
	ihdr.writeUInt32BE(width, 0)
	ihdr.writeUInt32BE(height, 4)
	ihdr.set([8, 2, 0, 0, 0], 8) // 8-bit RGB
	let raw = Buffer.alloc(height * (1 + width * 3))
	for (let y = 0; y < height; y++) {
		let row = y * (1 + width * 3)
		raw[row] = 0
		for (let x = 0; x < width; x++) {
			let i = row + 1 + x * 3
			raw[i] = noisy ? (x * 73 + y * 139 + ((x * y) % 97)) & 255 : (x + y) & 255
			raw[i + 1] = noisy ? (x * 191 + y * 41) & 255 : (x * 2) & 255
			raw[i + 2] = noisy ? (x * 29 + y * 211) & 255 : (y * 3) & 255
		}
	}
	return Buffer.concat([
		Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
		chunk('IHDR', ihdr),
		chunk('IDAT', deflateSync(raw, { level: 0 })),
		chunk('IEND', Buffer.alloc(0)),
	])
}

beforeEach(() => {
	home = mkdtempSync(`${tmpdir()}/hal-image-fit-`)
	paths.state.home = home
})

afterEach(() => {
	sessions.closeAll()
	if (priorHome === undefined) paths.state.home = undefined
	else paths.state.home = priorHome
	rmSync(home, { recursive: true, force: true })
})

test('only a binding limit converts an original image', async () => {
	let id = sessions.create({ cwd: home, model: 'anthropic/test' }).id
	let png = makePng(240, 180, true)
	let { blob } = blobs.store(id, 'image/png', png.toString('base64'))
	expect(await imageFit.prepareOne(id, blob, 2576, 3750000, 'webp')).toEqual(blobs.image(id, blob))
	for (let format of ['webp', 'jpeg'] as const) {
		let image = await imageFit.prepareOne(id, blob, Infinity, 15000, format)
		expect(image?.mediaType).toBe('image/' + format)
		expect(Buffer.from(image!.data, 'base64').length).toBeLessThanOrEqual(15000)
		expect(await imageFit.prepareOne(id, blob, Infinity, 15000, format)).toEqual(image)
	}
	expect(blobs.read(id, blob)!.bytes).toEqual(png)
})
