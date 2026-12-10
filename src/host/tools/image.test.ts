// Tests the IMAGE tool's backends and fallback against fake servers only.
import { afterEach, expect, test } from 'bun:test'
import { existsSync } from 'fs'
import { clock } from '../clock.ts'
import { limits } from '../limits.ts'
import { completed, fake, sse, subscriptionToken, useFakeOpenai, writeAuth } from '../openai-fixture.test.ts'
import { ImageSkip, tool } from './image.ts'

useFakeOpenai()
const saved = { backends: tool.backends, agyRun: tool.agyRun }
afterEach(() => Object.assign(tool, saved))

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='
const imageReply = () =>
	sse(
		{ type: 'response.output_item.done', item: { type: 'image_generation_call', status: 'completed', result: png } },
		completed(),
	)
const ctx = () => ({ cwd: fake.home, sessionId: 'img-test', signal: new AbortController().signal }) as any
const run = (input: object) => tool.run({ prompt: 'a red bicycle', ...input }, ctx()) as Promise<any>

test('ChatGPT sign-in makes the image through Codex', async () => {
	writeAuth({ openai: { accessToken: subscriptionToken, refreshToken: 'r', expires: Date.now() + 3600_000 } })
	fake.reply = imageReply
	let r = await run({ out: 'pics/a.png', size: 'landscape' })
	expect(r.isError).toBeUndefined()
	expect(r.text).toContain(`Saved ${fake.home}/pics/a.png (1x1) by OpenAI`)
	expect(r.image.mediaType).toBe('image/png')
	expect(existsSync(`${fake.home}/pics/a.png`)).toBe(true)
	let seen = fake.seen.at(-1)!
	expect(seen.path).toBe('/codex/responses')
	expect(seen.body.tools).toEqual([{ type: 'image_generation', output_format: 'png', size: '1536x1024' }])
	expect(seen.body.tool_choice).toEqual({ type: 'image_generation' })
})

test('an API key makes the image through the API', async () => {
	writeAuth({ openai: { apiKey: 'sk-test' } })
	fake.reply = imageReply
	let r = await run({ out: 'b.png' })
	expect(r.isError).toBeUndefined()
	expect(fake.seen.at(-1)!.path).toBe('/v1/responses')
})

test('a rate limit falls through, and one error lists every reason with the first reset', async () => {
	writeAuth({ openai: { apiKey: 'sk-test' } })
	fake.reply = () => new Response('{"error":{"message":"slow down"}}', { status: 429 })
	let later = clock.now() + 3600_000
	tool.backends = [
		tool.backends[0]!,
		async () => {
			throw new ImageSkip('Second: rate limited', later)
		},
	]
	let r = await run({})
	expect(r.isError).toBe(true)
	expect(r.text).toContain('OpenAI (account 1): rate limited: slow down')
	expect(r.text).toContain('Second: rate limited')
	expect(r.text).toContain('First reset:')
	expect(limits.on('openai', 'account 1')).toBeGreaterThan(clock.now())
})

test('a fallback backend makes the image when OpenAI has no login', async () => {
	tool.backends = [tool.backends[0]!, async () => ({ bytes: Buffer.from(png, 'base64'), by: 'Fake' })]
	let r = await run({ out: 'c.png' })
	expect(r.text).toContain('by Fake')
})

test('an Antigravity quota skips that account until its reset', async () => {
	writeAuth({
		agy: [
			{ email: 'a@example.com', geminiDir: fake.home },
			{ email: 'b@example.com', geminiDir: fake.home },
		],
	})
	let tried: string[] = []
	tool.agyRun = async (_job, account) => {
		tried.push(account.name)
		if (account.name === 'a@example.com')
			throw new ImageSkip('rate limited', tool.agyQuota('HTTP 429 RESOURCE_EXHAUSTED: reset after 1h2m3s'))
		return Buffer.from(png, 'base64')
	}
	tool.backends = [tool.backends[1]!]
	let r = await run({ out: 'd.png' })
	expect(r.text).toContain('by Antigravity (b@example.com)')
	expect(limits.on('agy/image', 'a@example.com') - clock.now()).toBeGreaterThan(3700_000)
	await run({ out: 'e.png' })
	expect(tried).toEqual(['a@example.com', 'b@example.com', 'b@example.com'])
})
