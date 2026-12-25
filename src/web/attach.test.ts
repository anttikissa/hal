import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { connection } from '../common/connection.ts'
import { drafts } from '../common/drafts.ts'
import type { Event } from '../common/protocol.ts'
import { settings } from '../common/settings.ts'
import { uploads } from '../common/uploads.ts'
import { config } from '../host/config.ts'
import { paths } from '../host/paths.ts'
import { webPage } from '../host/web-page.ts'
import { attachments } from '../common/attachments.ts'
import { app } from './app.ts'
import { attach } from './attach.ts'

// The message box's attachments without a browser: `insert` puts text
// at a caret kept here, as the Composer does in the textarea.

const sessionId = '1-abc'
const meta = { id: sessionId, cwd: '/w', model: 'fake/m', createdAt: '2026-09-26T00:00:00Z' }
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7])
let sent: any[] = []
let uploaded: {
	sessionId: string
	name: string
	body: Blob
	resolve: (r: { blob: string; marker: string }) => void
	reject: (e: Error) => void
}[] = []
let caret = 0
const orig = {
	send: connection.send,
	connected: connection.connected,
	store: drafts.store,
	rewrite: app.rewrite,
	upload: attach.send,
}

beforeEach(() => {
	sent = []
	uploaded = []
	caret = 0
	app.reset()
	drafts.reset()
	settings.state.raw = {}
	connection.send = (c: any) => void sent.push(c)
	connection.connected = () => true
	attach.send = (sessionId, name, body) =>
		new Promise((resolve, reject) => void uploaded.push({ sessionId, name, body, resolve, reject }))
	drafts.store = { load: () => undefined, save: () => {} }
	app.onEvent({ type: 'snapshot', sessionId, snapshot: { meta, history: [], state: { type: 'idle' } } } as Event)
})

afterEach(() => {
	Object.assign(connection, { send: orig.send, connected: orig.connected })
	attach.send = orig.upload
	drafts.store = orig.store
	app.rewrite = orig.rewrite
	drafts.reset()
	app.reset()
})

const insert = (text: string) => {
	let t = app.state.text
	text = uploads.pad(text, t.slice(0, caret))
	app.input(t.slice(0, caret) + text + t.slice(caret))
	caret += text.length
}
const type = (text: string) => insert(text)
const tick = () => new Promise((r) => setTimeout(r, 0))
const item = (b: Blob) => ({ kind: 'file', type: b.type, getAsFile: () => b })
const clip = (items: any[], text = '') => ({ items, getData: (t: string) => (t === 'text/plain' ? text : '') })

test('a pasted image shows its final marker at the caret at once and uploads over HTTP under that name', async () => {
	type('ab')
	caret = 1
	expect(
		attach.paste(
			clip([
				{ kind: 'string', type: 'text/html', getAsFile: () => null },
				item(new Blob([png], { type: 'image/png' })),
			]),
			insert,
		),
	).toBe(true)
	let name = /^a \[image\/([0-9a-z]{6}\.png)\] b$/.exec(app.state.text)![1]!
	await tick()
	expect(uploaded).toHaveLength(1)
	expect(sent.filter((c) => c.type === 'attach')).toEqual([])
	let [u] = uploaded
	expect([u!.sessionId, u!.name, new Uint8Array(await u!.body.arrayBuffer())]).toEqual([sessionId, name, png])
	u!.resolve({ blob: name.slice(0, 6), marker: `[image/${name}]` })
	await tick()
	expect(app.state.text).toBe(`a [image/${name}] b`)
	expect(drafts.text(sessionId)).toBe(app.state.text)
})

test('a refused upload leaves an error text', async () => {
	attach.files([new File([png], 'a.png', { type: 'image/png' })], insert)
	await tick()
	expect(uploaded).toHaveLength(1)
	uploaded[0]!.reject(new Error('attachment is not image/png'))
	await tick()
	expect(app.state.text).not.toContain('[image/')
	expect(app.state.text).toContain('attachment is not image/png')
})

test('Send during an upload waits and goes with the marker', async () => {
	type('see ')
	attach.files([new File([png], 'a.png', { type: 'image/png' })], insert)
	app.send()
	expect(sent.filter((c) => c.type === 'submit')).toEqual([])
	expect(app.notice()).toBeTruthy()
	await tick()
	let marker = `[image/${uploaded[0]!.name}]`
	uploaded[0]!.resolve({ blob: 'b', marker })
	await tick()
	expect(sent.find((c) => c.type === 'submit')).toMatchObject({ text: `see ${marker} ` })
	expect(app.state.text).toBe('')
})

test('long pasted text becomes a text attachment; short text pastes natively', async () => {
	let long = Array.from({ length: 9 }, (_, i) => `l${i}`).join('\n')
	expect(attach.paste(clip([], 'short\ntext'), insert)).toBe(false)
	expect(attach.paste(clip([], long), insert)).toBe(true)
	expect(app.state.text).toMatch(/^\[paste\/[0-9a-z]{6}\.txt\] $/)
	await tick()
	expect(app.state.text).toBe(`[paste/${uploaded[0]!.name}] `)
	expect(await uploaded[0]!.body.text()).toBe(long)
})

test('pasted PDF file uploads rather than pasting clipboard text', async () => {
	let file = new File([new Uint8Array([0x25, 0x50, 0xff])], 'report.pdf', { type: 'application/pdf' })
	expect(attach.paste(clip([item(file)], 'ordinary text'), insert)).toBe(true)
	expect(app.state.text).toMatch(/^\[file\/[0-9a-z]{6}\.pdf\] $/)
	await tick()
	expect(uploaded[0]!.name).toBe(app.state.text.trimEnd().slice(6, -1))
})

test('dropped binary, image and text files become markers at the caret in order', async () => {
	type('ab')
	caret = 1
	let files = [
		new File([png], 'shot.png', { type: 'image/png' }),
		new File(['%PDF-1.4'], 'paper.pdf', { type: 'application/pdf' }),
		new File(['# hi\n'], 'notes.md', { type: '' }),
	]
	attach.files(files, insert)
	let [, image, file, paste] =
		/^a \[image\/([0-9a-z]{6}\.png)\] \[file\/([0-9a-z]{6}\.pdf)\] \[paste\/([0-9a-z]{6}\.md)\] b$/.exec(
			app.state.text,
		)!
	await tick()
	expect(await Promise.all(uploaded.map(async (u) => [u.name, await u.body.text()]))).toEqual([
		[image!, Buffer.from(png).toString()],
		[file!, '%PDF-1.4'],
		[paste!, '# hi\n'],
	])
})

test('binary files allow up to 50 MB while oversized ones show a notice', async () => {
	let video = new File([new Uint8Array(6 * 1024 * 1024)], 'clip.mov', { type: 'video/quicktime' })
	attach.files([video], insert)
	expect(app.state.text).toMatch(/^\[file\/[0-9a-z]{6}\.mov\] $/)
	await tick()
	expect(uploaded).toHaveLength(1)
	let huge = { name: 'huge.mov', type: 'video/quicktime', size: 50 * 1024 * 1024 + 1 } as File
	attach.files([huge], insert)
	expect(uploaded).toHaveLength(1)
	expect(app.notice()).toContain('huge.mov')
	expect(app.notice()).toContain('50 MB')
})

test('a file is an image, text by extension or type, or opaque binary', () => {
	let kind = (name: string, type = '') => attach.kind({ name, type })
	expect(kind('a.jpg', 'image/jpeg')).toBe('image/jpeg')
	// macOS Chrome types TypeScript as video.
	expect(kind('main.ts', 'video/mp2t')).toBe('text/plain')
	expect(kind('data.json', 'application/json')).toBe('text/plain')
	expect(kind('weird', 'text/x-custom')).toBe('text/plain')
	expect(kind('Makefile')).toBe('text/plain')
	expect(kind('logo.svg', 'image/svg+xml')).toBe('text/plain')
	for (let [name, type] of [
		['paper.pdf', 'application/pdf'],
		['photo.heic', 'image/heic'],
		['a.zip', 'application/zip'],
		['blob.bin', ''],
		['movie.mp4', 'video/mp4'],
	])
		expect(kind(name!, type)).toBe('application/octet-stream')
})

test('an oversized image gets a marker immediately and uploads as a fitted JPEG', async () => {
	let image = new File([new Uint8Array(attachments.maxBytes + 1)], 'big.png', { type: 'image/png' })
	let fit = attach.fit
	let fitted: Blob | undefined
	attach.fit = async (blob) => {
		fitted = blob
		return new Blob(['jpeg'], { type: 'image/jpeg' })
	}
	try {
		attach.files([image], insert)
		expect(app.state.text).toMatch(/^\[image\/[0-9a-z]{6}\.jpg\] $/)
		expect(fitted).toBe(image)
		expect(uploaded).toEqual([])
		await tick()
		expect(uploaded).toHaveLength(1)
		expect(uploaded[0]!.name).toEndWith('.jpg')
		expect(await uploaded[0]!.body.text()).toBe('jpeg')
	} finally {
		attach.fit = fit
	}
})

// What the page does on load (main.tsx): read the settings the host
// wrote into it. The host and page share `settings` here, so the host's
// config is dropped first.
async function loadPage(): Promise<void> {
	let html = await (await webPage.page()).text()
	config.reset()
	settings.load(/<script type="application\/json" id="settings">(.*?)<\/script>/s.exec(html)?.[1])
}

test('pasteLines from config.ason reaches the page and decides which paste attaches', async () => {
	let savedHome = paths.state.home
	let home = mkdtempSync(`${tmpdir()}/hal-attach-`)
	paths.state.home = home
	try {
		let three = 'a\nb\nc'
		config.init()
		await loadPage()
		expect(attach.paste(clip([], three), insert)).toBe(false)
		writeFileSync(paths.configFile(), '{ pasteLines: 2 }\n')
		config.init()
		await loadPage()
		expect(attach.paste(clip([], three), insert)).toBe(true)
		await tick()
		expect(await uploaded[0]!.body.text()).toBe(three)
	} finally {
		config.reset()
		if (savedHome === undefined) paths.state.home = undefined
		else paths.state.home = savedHome
		rmSync(home, { recursive: true, force: true })
	}
})
