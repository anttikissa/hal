// Attachments a client sent (task 2a), stored per session as
// sessions/<id>/blobs/<blob>.<ext>, and resolved in prompt text.
// A pasted image or long text (tasks qy, 31) waits by its client-chosen
// name in paths.fileDir(name) and is copied into a blob of the session
// whose prompt names it with [image/<name>] or [paste/<name>]; that
// blob then outlives /tmp.
//
// Only blobs the host stored for that session resolve: a blob id is
// checked against its fixed form before it names a file, and is looked
// up only in that session's directory, so nothing from a client ever
// becomes a path of its own. History holds references (ImageBlock),
// never the bytes; providers read them through image() per request.

import type { Event } from '../common/protocol.ts'
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from 'fs'
import { attachments, type Marker } from '../common/attachments.ts'
import type { ImageBlock, UserBlock } from '../common/blocks.ts'
import type { HistoryRecord } from '../common/replay.ts'
import { paths } from './paths.ts'

export type Stored = { blob: string; mediaType: string; bytes: number; marker: string }

function dir(sessionId: string): string {
	return `${paths.sessionDir(sessionId)}/blobs`
}

// Whether the bytes are what the media type says: an image's magic
// number, or text that is valid UTF-8.
function looksLike(mediaType: string, bytes: Uint8Array): boolean {
	let head = (s: string, at = 0) => [...s].every((c, i) => bytes[at + i] === c.charCodeAt(0))
	if (mediaType === 'image/png') return head('\x89PNG\r\n\x1a\n')
	if (mediaType === 'image/jpeg') return head('\xff\xd8\xff')
	if (mediaType === 'image/gif') return head('GIF8')
	if (mediaType === 'image/webp') return head('RIFF') && head('WEBP', 8)
	if (mediaType === 'application/octet-stream') return true
	try {
		new TextDecoder('utf-8', { fatal: true }).decode(bytes)
		return true
	} catch {
		return false
	}
}

function check(mediaType: string, bytes: Uint8Array): void {
	if (!attachments.types[mediaType] && mediaType !== 'application/octet-stream')
		throw new Error(`unsupported attachment type ${JSON.stringify(mediaType)}`)
	let max = attachments.limit(mediaType)
	if (!bytes.length) throw new Error('attachment is empty')
	if (bytes.length > max) throw new Error(`attachment larger than ${max / 1024 / 1024} MB`)
	if (!blobs.looksLike(mediaType, bytes)) throw new Error(`attachment is not ${mediaType}`)
}

// The bytes of an attachment's base64 `data`; throws why it is refused.
function decode(mediaType: string, data: string): Buffer {
	if (!attachments.types[mediaType] && mediaType !== 'application/octet-stream')
		throw new Error(`unsupported attachment type ${JSON.stringify(mediaType)}`)
	let max = attachments.limit(mediaType)
	// Checked before decoding: base64 is 4 characters per 3 bytes.
	if (data.length > Math.ceil(max / 3) * 4) throw new Error(`attachment larger than ${max / 1024 / 1024} MB`)
	if (data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error('attachment data is not base64')
	let bytes = Buffer.from(data, 'base64')
	check(mediaType, bytes)
	return bytes
}

// Checks and stores one attachment; throws the reason it is refused.
function store(sessionId: string, mediaType: string, data: string): Stored {
	let bytes = blobs.decode(mediaType, data)
	let ext = attachments.types[mediaType] ?? 'bin'
	mkdirSync(blobs.dir(sessionId), { recursive: true })
	let blob: string
	do blob = Buffer.from(crypto.getRandomValues(new Uint8Array(6))).toString('hex')
	while (blobs.find(sessionId, blob))
	writeFileSync(`${blobs.dir(sessionId)}/${blob}.${ext}`, bytes, { mode: 0o600 })
	let lines = mediaType === 'text/plain' ? bytes.toString('utf8').replace(/\n$/, '').split('\n').length : 0
	return { blob, mediaType, bytes: bytes.length, marker: attachments.marker(blob, mediaType, lines) }
}

function sameFile(a: string, b: string): boolean {
	let sa = statSync(a, { throwIfNoEntry: false }),
		sb = statSync(b, { throwIfNoEntry: false })
	if (!sa?.isFile() || !sb?.isFile() || sa.size !== sb.size) return false
	let fa = openSync(a, 'r'),
		fb = openSync(b, 'r')
	try {
		let ba = Buffer.allocUnsafe(65536),
			bb = Buffer.allocUnsafe(65536)
		for (let pos = 0; pos < sa.size;) {
			let n = readSync(fa, ba, 0, ba.length, pos)
			let m = readSync(fb, bb, 0, n, pos)
			if (n !== m || ba.subarray(0, n).compare(bb.subarray(0, m)) !== 0) return false
			pos += n
		}
		return true
	} finally {
		closeSync(fa)
		closeSync(fb)
	}
}

function stageBytes(name: string, mediaType: string, bytes: Uint8Array): Stored {
	if (attachments.nameType(name) !== mediaType)
		throw new Error(`file name ${JSON.stringify(name)} does not fit ${mediaType}`)
	check(mediaType, bytes)
	let path = `${paths.fileDir(name)}/${name}`
	if (existsSync(path)) {
		if (!Buffer.from(bytes).equals(readFileSync(path))) throw new Error(`file name ${name} is taken`)
	} else {
		try {
			mkdirSync(paths.fileDir(name), { recursive: true, mode: 0o700 })
			writeFileSync(path, bytes, { mode: 0o600 })
		} catch (e) {
			// Another directory when this one cannot be written (paths.repickTmpDir).
			if (!paths.repickTmpDir()) throw e
			return blobs.stageBytes(name, mediaType, bytes)
		}
	}
	return { blob: name.slice(0, 6), mediaType, bytes: bytes.length, marker: attachments.named(name) }
}

// Checks a pasted image or text and keeps it as
// paths.fileDir(name)/<name>; throws why it is refused. The same bytes
// again (a resend) are fine; other bytes under a taken name are not.
function stage(name: string, mediaType: string, data: string): Stored {
	if (attachments.nameType(name) !== mediaType)
		throw new Error(`file name ${JSON.stringify(name)} does not fit ${mediaType}`)
	return blobs.stageBytes(name, mediaType, blobs.decode(mediaType, data))
}

// Streams an HTTP upload straight to disk (O(1) RAM for binary files).
async function stageStream(name: string, body: ReadableStream<Uint8Array>): Promise<Stored> {
	let mediaType = attachments.nameType(name)
	if (!mediaType) throw new Error(`invalid file name ${JSON.stringify(name)}`)
	let max = attachments.limit(mediaType)
	let reader = body.getReader()
	if (mediaType !== 'application/octet-stream') {
		let chunks: Uint8Array[] = [],
			size = 0
		try {
			while (true) {
				let { done, value } = await reader.read()
				if (done || !value) break
				size += value.length
				if (size > max) {
					await reader.cancel()
					throw new Error(`attachment larger than ${max / 1024 / 1024} MB`)
				}
				chunks.push(value)
			}
		} finally {
			reader.releaseLock()
		}
		return blobs.stageBytes(name, mediaType, Buffer.concat(chunks, size))
	}
	let openTmp = (): { dir: string; tmp: string; fd: number } => {
		let dir = paths.fileDir(name)
		let tmp = `${dir}/.${name}.${crypto.randomUUID()}.tmp`
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 })
			return { dir, tmp, fd: openSync(tmp, 'wx', 0o600) }
		} catch (e) {
			if (!paths.repickTmpDir()) throw e
			return openTmp()
		}
	}
	let { dir, tmp, fd } = openTmp()
	let size = 0,
		kept = false
	try {
		while (true) {
			let { done, value } = await reader.read()
			if (done || !value) break
			size += value.length
			if (size > max) {
				await reader.cancel()
				throw new Error(`attachment larger than ${max / 1024 / 1024} MB`)
			}
			writeSync(fd, value)
		}
		closeSync(fd)
		fd = -1
		if (!size) throw new Error('attachment is empty')
		let path = `${dir}/${name}`
		if (existsSync(path)) {
			if (!sameFile(path, tmp)) throw new Error(`file name ${name} is taken`)
		} else {
			renameSync(tmp, path)
			kept = true
		}
		return { blob: name.slice(0, 6), mediaType, bytes: size, marker: attachments.named(name) }
	} finally {
		reader.releaseLock()
		if (fd >= 0) closeSync(fd)
		if (!kept)
			try {
				unlinkSync(tmp)
			} catch {}
	}
}

// Pasted file `name` still in paths.fileDir(name), if its bytes are
// what its name says and not too large. Binary files are stat-only.
function staged(name: string): { path: string; size: number; mediaType: string } | undefined {
	let mediaType = attachments.nameType(name)
	if (!mediaType) return undefined
	let path = `${paths.fileDir(name)}/${name}`
	let stat = statSync(path, { throwIfNoEntry: false })
	if (!stat?.isFile() || stat.size > attachments.limit(mediaType)) return undefined
	if (mediaType !== 'application/octet-stream' && !blobs.looksLike(mediaType, readFileSync(path))) return undefined
	return { path, size: stat.size, mediaType }
}

// Pasted file `name` for the web (/image/<name>, /paste/<name>, /file/<name>):
// its path and size from paths.fileDir(name) or once /tmp is cleaned from a
// session blob a prompt copied it into, plus where it lives on disk.
function file(
	name: string,
): { path: string; size: number; mediaType: string; tmp?: string; blobs: string[] } | undefined {
	let mediaType = attachments.nameType(name)
	if (!mediaType) return undefined
	let dirs = existsSync(paths.sessionsDir()) ? readdirSync(paths.sessionsDir()) : []
	let copies = dirs.map((d) => `${paths.sessionsDir()}/${d}/blobs/${name}`).filter((p) => existsSync(p))
	let found = blobs.staged(name)
	if (found) return { ...found, tmp: found.path, blobs: copies }
	let copy = copies[0]
	let stat = copy ? statSync(copy, { throwIfNoEntry: false }) : undefined
	return copy && stat?.isFile() ? { path: copy, size: stat.size, mediaType, blobs: copies } : undefined
}

// The session's blob with this exact id: its file and media type.
function find(sessionId: string, blob: string): { path: string; mediaType: string } | undefined {
	if (!attachments.blobId.test(blob)) return undefined
	for (let [mediaType, ext] of [...Object.entries(attachments.types), ['application/octet-stream', 'bin'] as const]) {
		let path = `${blobs.dir(sessionId)}/${blob}.${ext}`
		if (existsSync(path)) return { path, mediaType }
	}
	return undefined
}

function read(sessionId: string, blob: string): { bytes: Buffer; mediaType: string } | undefined {
	let found = blobs.find(sessionId, blob)
	return found && { bytes: readFileSync(found.path), mediaType: found.mediaType }
}

// A picture's size as displayed. Blobs are immutable, so each header is
// read at most once per host process; the parser loads with the first one,
// off host startup.
const imageSizes = new Map<string, { width: number; height: number } | null>()
function imageSize(sessionId: string, blob: string): { width: number; height: number } | undefined {
	let key = `${sessionId}/${blob}`
	let size = imageSizes.get(key)
	if (size === undefined) {
		let found = blobs.find(sessionId, blob)
		if (!found) return undefined
		let { imageDimensions } = require('../common/image-dimensions.ts') as typeof import('../common/image-dimensions.ts')
		let head = Buffer.alloc(65536)
		let fd = openSync(found.path, 'r')
		try {
			head = head.subarray(0, readSync(fd, head, 0, head.length, 0))
		} finally {
			closeSync(fd)
		}
		size =
			imageDimensions.read(head, found.mediaType) ??
			(head.length === 65536 ? imageDimensions.read(readFileSync(found.path), found.mediaType) : undefined) ??
			null
		imageSizes.set(key, size)
	}
	return size ?? undefined
}

// Records for a client, every picture with its size: history from before
// pictures stored it has none (task tzg). The records may be cached, so
// changed ones are copies.
function sized(sessionId: string, records: HistoryRecord[]): HistoryRecord[] {
	let image = (b: ImageBlock): ImageBlock => (b.width ? b : { ...b, ...blobs.imageSize(sessionId, b.blob) })
	return records.map((r) =>
		r.type === 'user' && r.blocks.some((b) => b.type === 'image' || (b.type === 'tool_result' && (b.image || b.images)))
			? {
					...r,
					blocks: r.blocks.map((b) =>
						b.type === 'image'
							? image(b)
							: b.type === 'tool_result'
								? { ...b, ...(b.image && { image: image(b.image) }), ...(b.images && { images: b.images.map(image) }) }
								: b,
					),
				}
			: r,
	)
}

// A text blob's content, such as a thinking signature (task s1). History
// naming a missing blob is corrupt.
function text(sessionId: string, blob: string): string {
	let found = blobs.read(sessionId, blob)
	if (!found) throw new Error(`no blob ${blob} in ${blobs.dir(sessionId)}`)
	return found.bytes.toString('utf8')
}

function image(id: string, blob: string) {
	let found = blobs.read(id, blob)
	return found && { mediaType: found.mediaType, data: found.bytes.toString('base64') }
}

// The blob a marker names, if it is this session's and of its kind. A
// pasted file's is copied from paths.fileDir() on first use.
function named(sessionId: string, m: Marker): { path: string; mediaType: string } | undefined {
	let found = blobs.find(sessionId, m.blob)
	if (m.file) {
		let mediaType = attachments.nameType(m.file)
		if (
			!mediaType ||
			(m.kind === 'paste'
				? mediaType !== 'text/plain'
				: m.kind === 'file'
					? mediaType !== 'application/octet-stream'
					: !mediaType.startsWith('image/'))
		)
			return undefined
		let own = `${blobs.dir(sessionId)}/${m.file}`
		if (mediaType && existsSync(own)) found = { path: own, mediaType }
		if (found) return found.mediaType === mediaType ? found : undefined
		let fresh = blobs.staged(m.file)
		if (!fresh) return undefined
		mkdirSync(blobs.dir(sessionId), { recursive: true })
		let path = `${blobs.dir(sessionId)}/${m.file}`
		try {
			linkSync(fresh.path, path)
		} catch {
			copyFileSync(fresh.path, path)
			chmodSync(path, 0o600)
		}
		return { path, mediaType: fresh.mediaType }
	}
	return found &&
		(m.kind === 'paste'
			? found.mediaType === 'text/plain'
			: m.kind === 'file'
				? found.mediaType === 'application/octet-stream'
				: found.mediaType.startsWith('image/'))
		? found
		: undefined
}

// The markers in `text` that name no blob of the session.
function unknown(sessionId: string, text: string): string[] {
	return attachments.markers(text).flatMap((m) => (blobs.named(sessionId, m) ? [] : [m.text]))
}

// Prompt texts as user blocks: the texts as written, then one image
// block per image marker (each blob once). Paste markers stay markers
// in history, so transcripts and recalled prompts show [paste/…], not
// a 5 MB file; the model gets the text through expand(). Markers that
// name no blob of this session (or the wrong kind) are listed in
// `unknown`. Image markers stay in the text too, so the model can tell
// which image the words are about. A paste is copied into the session
// here (blobs.named), before /tmp can lose it.
function resolve(sessionId: string, texts: string[]): { blocks: UserBlock[]; unknown: string[] } {
	let images: ImageBlock[] = []
	let unknown: string[] = []
	for (let text of texts) {
		for (let m of attachments.markers(text)) {
			let found = blobs.named(sessionId, m)
			if (!found) unknown.push(m.text)
			else if (m.kind === 'image' && !images.some((b) => b.blob === m.blob))
				images.push({
					type: 'image',
					blob: m.blob,
					mediaType: found.mediaType,
					bytes: statSync(found.path).size,
					...blobs.imageSize(sessionId, m.blob),
				})
		}
	}
	return { blocks: [...texts.map((text) => ({ type: 'text' as const, text })), ...images], unknown }
}

// `text` as the model reads it: each paste marker naming a paste of
// this session replaced by the paste's text. Other markers stay.
function expand(sessionId: string, text: string): string {
	let parts: string[] = []
	let from = 0
	for (let m of attachments.markers(text)) {
		if (m.kind !== 'paste' && m.kind !== 'file') continue
		let found = blobs.named(sessionId, m)
		if (!found) continue
		let path =
			m.file && existsSync(`${paths.fileDir(m.file)}/${m.file}`) ? `${paths.fileDir(m.file)}/${m.file}` : found.path
		parts.push(
			text.slice(from, m.at),
			m.kind === 'file' ? `${m.text} (read with bash: ${path})` : readFileSync(found.path, 'utf8'),
		)
		from = m.at + m.text.length
	}
	if (!from) return text
	parts.push(text.slice(from))
	return parts.join('')
}

// Raw tool output and thinking signatures are not attachments: no 5 MB
// upload limit applies.
// Store it under the same checked, session-owned blob naming scheme.
function storeOutput(sessionId: string, text: string): { blob: string; path: string } {
	mkdirSync(blobs.dir(sessionId), { recursive: true, mode: 0o700 })
	let blob: string
	do blob = Buffer.from(crypto.getRandomValues(new Uint8Array(6))).toString('hex')
	while (blobs.find(sessionId, blob))
	let path = `${blobs.dir(sessionId)}/${blob}.txt`
	writeFileSync(path, text, { mode: 0o600, flag: 'wx' })
	return { blob, path }
}

// A paste's text for a prompt shown inline (task ghs), answering a
// client's paste-text command: only a name attachments.fileName
// allows (file checks), only text, at most pasteMax bytes.
function pasteText(sessionId: string, name: string): Event & { type: 'paste-text' } {
	let found = blobs.file(name)
	let error =
		!found || found.mediaType !== 'text/plain'
			? `no paste ${name}`
			: found.size > blobs.pasteMax
				? `paste ${name} is too big to show inline (${found.size} bytes): ${found.tmp ?? found.blobs[0]}`
				: undefined
	return error
		? { type: 'paste-text', sessionId, name, error }
		: { type: 'paste-text', sessionId, name, text: readFileSync(found!.path, 'utf8') }
}

export const blobs = {
	pasteMax: 1_000_000,
	imageSize,
	sized,
	pasteText,
	dir,
	looksLike,
	decode,
	store,
	storeOutput,
	stage,
	stageBytes,
	stageStream,
	staged,
	file,
	find,
	read,
	text,
	image,
	named,
	unknown,
	resolve,
	expand,
}
