// Pictures never move the text being read (task tzg): every one a client
// gets comes with its size, so its space is reserved before it loads.
import { expect, test } from 'bun:test'
import { statSync } from 'fs'
import type { ImageBlock } from '../common/blocks.ts'
import { imageBox } from '../common/image-box.ts'
import { imageDimensions } from '../common/image-dimensions.ts'
import { blobs } from './blobs.ts'
import { client, created, fresh, until, useHost } from './host-fixture.test.ts'
import { history } from './history.ts'

useHost()

// The start of a 1206x2622 phone screenshot.
const png = Buffer.alloc(33)
png.write('\x89PNG\r\n\x1a\n\0\0\0\rIHDR', 'latin1')
png.writeUInt32BE(1206, 16)
png.writeUInt32BE(2622, 20)

test('every picture reaches the client with its space reserved', async () => {
	let c = client()
	let id = created(c)
	let box = `aspect-ratio: 1206 / 2622; width: min(1206px, ${(24 * 1206) / 2622}rem)`

	let { marker } = blobs.store(id, 'image/png', png.toString('base64'))
	expect(imageBox.style(blobs.resolve(id, [marker]).blocks[1] as ImageBlock)).toBe(box)

	// Old history holds none: opening the session and paging back add it.
	let old = (): ImageBlock => {
		let { blob, mediaType, bytes } = blobs.store(id, 'image/png', png.toString('base64'))
		return { type: 'image', blob, mediaType, bytes }
	}
	history.append(id, {
		type: 'user',
		blocks: [{ type: 'text', text: 'old' }, old(), { type: 'tool_result', id: 'a', output: '', image: old() }],
	})
	history.append(id, { type: 'user', blocks: [{ type: 'tool_result', id: 'b', output: '', images: [old(), old()] }] })
	let shown = (await fresh(id)).items.flatMap((i) => (i.type === 'image' ? [imageBox.style(i)] : []))
	expect(shown).toEqual(Array(4).fill(box))
	c.conn.send({ type: 'history', sessionId: id, before: statSync(history.file(id)).size })
	await until(() => c.of('history').length)
	let paged = JSON.stringify(c.of('history')[0].records)
	expect(paged.match(/"type":"image"/g)).toHaveLength(4)
	expect(paged.match(/"width":1206,"height":2622/g)).toHaveLength(4)
})

test('a photo stored on its side has its displayed size', () => {
	let jpeg = (orientation: number) =>
		Buffer.from(
			'ffd8ffe100224578696600004d4d002a00000008000101120003000000010' +
				orientation.toString(16).padStart(3, '0') +
				'000000000000ffc0000b080bd00fc0010111 00'.replace(' ', ''),
			'hex',
		)
	expect(imageDimensions.read(jpeg(1), 'image/jpeg')).toEqual({ width: 4032, height: 3024 })
	expect(imageDimensions.read(jpeg(6), 'image/jpeg')).toEqual({ width: 3024, height: 4032 })
})
