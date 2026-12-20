import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import type { HistoryRecord } from '../common/replay.ts'
import { forms, type Answers } from '../common/forms.ts'
import { picker } from '../common/picker.ts'
import { transcript, type Transcript } from '../common/transcript.ts'
import { history } from './history.ts'
import { host } from './host.ts'
import { turns } from './turns.ts'
import { liveFiles } from './live-file.ts'
import { sessions } from './sessions.ts'
import { synthetic } from './synthetic.ts'
import { intro } from './intro.ts'
import { telemetry } from './telemetry.ts'
import { profile } from './profile.ts'
import { apiKeys } from './api-keys.ts'
import { auth } from './auth.ts'
import { config } from './config.ts'
import { paths } from './paths.ts'
import { models } from './models.ts'
import { client, until } from './host-fixture.test.ts'

const savedHome = paths.state.home
const origOnError = liveFiles.onError
const origModels = synthetic.models
const origPause = synthetic.pauseMs
const originalFetch = models.fetchList
const originalKnown = models.known
const keyNames = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENCODE_API_KEY', 'OPENROUTER_API_KEY'] as const
const savedKeys = keyNames.map((key) => process.env[key])
let home = ''

beforeEach(() => {
	home = mkdtempSync(`${tmpdir()}/hal-questions-`)
	paths.state.home = home
	paths.init()
	for (let key of keyNames) delete process.env[key]
	liveFiles.onError = () => {}
	telemetry.store().accepted = true
	config.update({ telemetry: false })
	synthetic.models = { ...origModels }
	synthetic.pauseMs = 0
	models.fetchList = async (provider) => models.known().filter((id) => id.startsWith(provider + '/'))
	models.known = () => [
		'anthropic/claude-sonnet-5-5',
		'openrouter/anthropic/claude-opus-5.5',
		'anthropic/claude-opus-5-5',
		'openai/gpt-6-sol',
		'opencode-go/test-go',
	]
})

afterEach(() => {
	host.reset()
	sessions.closeAll()
	history.state.running.clear()
	config.reset()
	auth.close()
	synthetic.models = origModels
	synthetic.pauseMs = origPause
	models.fetchList = originalFetch
	models.known = originalKnown
	liveFiles.onError = origOnError
	keyNames.forEach((key, i) => {
		if (savedKeys[i] === undefined) delete process.env[key]
		else process.env[key] = savedKeys[i]
	})
	if (savedHome === undefined) paths.state.home = undefined
	else paths.state.home = savedHome
	rmSync(home, { recursive: true, force: true })
})

function created(c: ReturnType<typeof client>, model = 'hal/intro'): string {
	c.conn.send({ type: 'create', cwd: home, model })
	return c.of('snapshot').at(-1).sessionId
}

async function opened(id: string) {
	let c = client()
	c.conn.send({ type: 'open', sessionId: id })
	await until(() => c.views.get(id))
	return c
}

const texts = (t: Transcript) => t.items.flatMap((i) => (i.type === 'text' && !i.synthetic ? [i.text] : []))

test('hal/intro asks a name, any client answers, the first answer wins and the model uses it', async () => {
	let a = client()
	let id = created(a)
	let b = await opened(id)
	a.conn.send({ type: 'submit', sessionId: id, text: '/intro' })
	await until(() => field(b, id)?.name === 'name')
	let q = transcript.question(b.views.get(id))!
	expect(a.views.get(id)!.state).toEqual({ type: 'blocked', reason: 'question' })
	expect(a.of('turn-end')).toEqual([])
	// A message sent meanwhile waits in the inbox; the question stays open.
	a.conn.send({ type: 'submit', sessionId: id, text: 'hello?' })
	expect(a.views.get(id)!.inbox.map((m) => m.text)).toEqual(['hello?'])
	expect(transcript.question((await opened(id)).views.get(id))?.id).toBe(q.id)

	b.conn.send({ type: 'answer', sessionId: id, question: q.id, answers: { name: 'Dave' } })
	a.conn.send({ type: 'answer', sessionId: id, question: q.id, answers: { name: 'Eve' } })
	expect(a.of('rejected').at(-1)).toMatchObject({ command: 'answer', reason: expect.stringMatching(/not open/) })
	await until(() => !['name', undefined].includes(transcript.question(a.views.get(id))?.form.fields[0]?.name))
	let view = a.views.get(id)!
	expect(view.state).toEqual({ type: 'blocked', reason: 'question' })
	expect(texts(view).at(-1)).toContain('Dave')
	expect(view.items.find((i) => i.type === 'question' && i.id === q.id)).toMatchObject({ answers: { name: 'Dave' } })
	expect((await opened(id)).views.get(id)).toEqual(view)
	expect(b.views.get(id)).toEqual(view)
})

test('an open question survives a restart, is not continued by the new host, and its answer still works', async () => {
	let a = client()
	let id = created(a)
	a.conn.send({ type: 'submit', sessionId: id, text: '/intro' })
	await until(() => transcript.question(a.views.get(id)))
	let q = transcript.question(a.views.get(id))!
	host.reset()
	sessions.closeAll()
	history.state.running.clear()
	await turns.recover()
	let b = await opened(id)
	expect(b.views.get(id)!.state).toEqual({ type: 'blocked', reason: 'question' })
	expect(transcript.question(b.views.get(id))?.id).toBe(q.id)
	expect(b.views.get(id)!.items.filter((i) => i.type === 'question')).toHaveLength(1)
	b.conn.send({ type: 'answer', sessionId: id, question: q.id, answers: { name: '' } })
	await until(() => field(b, id)?.name === 'login')
})

test('Escape while a question waits pauses the turn; continuing asks again', async () => {
	synthetic.models.asker = () => ({ ask: { text: 'Name?', fields: [{ type: 'text', name: 'name' }] } })
	let a = client()
	let id = created(a, 'hal/asker')
	a.conn.send({ type: 'submit', sessionId: id, text: 'hi' })
	await until(() => transcript.question(a.views.get(id)))
	let first = transcript.question(a.views.get(id))!
	a.conn.send({ type: 'pause', sessionId: id })
	await until(() => a.views.get(id)!.state.type === 'paused')
	expect(transcript.question(a.views.get(id))).toBeUndefined()
	a.conn.send({ type: 'answer', sessionId: id, question: first.id, answers: { name: 'late' } })
	expect(a.of('rejected').at(-1)).toMatchObject({ command: 'answer' })
	a.conn.send({ type: 'continue', sessionId: id })
	await until(() => transcript.question(a.views.get(id)))
	expect(transcript.question(a.views.get(id))!.id).not.toBe(first.id)
})

test('a secret reaches whoever asked but history only records that it was given; bad answers are refused', async () => {
	let heard: (Answers | undefined)[] = []
	synthetic.models.login = (records, answers) => {
		heard.push(answers)
		if (!records.some((r) => r.type === 'answer'))
			return {
				ask: {
					text: 'Log in',
					fields: [
						{ type: 'secret', name: 'key', label: 'API key' },
						{ type: 'choice', name: 'save', options: ['yes', 'no'] },
					],
				},
			}
		return { say: answers?.key ? 'logged in' : 'no key' }
	}
	let a = client()
	let id = created(a, 'hal/login')
	a.conn.send({ type: 'submit', sessionId: id, text: 'log me in' })
	await until(() => transcript.question(a.views.get(id)))
	let q = transcript.question(a.views.get(id))!
	for (let answers of [
		{ key: 'k' },
		{ key: 'k', save: 'maybe' },
		{ key: 'k', save: 'yes', extra: 'x' },
		{ key: 1, save: 'yes' },
	]) {
		a.conn.send({ type: 'answer', sessionId: id, question: q.id, answers })
	}
	expect(a.of('rejected')).toHaveLength(4)
	a.conn.send({ type: 'answer', sessionId: id, question: q.id, answers: { key: 'sk-SECRET', save: 'yes' } })
	await until(() => a.of('turn-end').length)
	expect(heard.at(-1)).toEqual({ key: 'sk-SECRET', save: 'yes' })
	expect(texts(a.views.get(id)!)).toEqual(['logged in'])
	expect(readFileSync(history.file(id), 'utf8')).not.toContain('sk-SECRET')
	expect(JSON.stringify(a.events)).not.toContain('sk-SECRET')
	expect(a.of('answer')[0]).toMatchObject({ answers: { save: 'yes' }, secrets: ['key'] })
})

const field = (c: ReturnType<typeof client>, id: string) => transcript.question(c.views.get(id))?.form.fields[0]

async function reply(c: ReturnType<typeof client>, id: string, name: string, value: string, next?: string) {
	await until(() => field(c, id)?.name === name)
	c.conn.send({
		type: 'answer',
		sessionId: id,
		question: transcript.question(c.views.get(id))!.id,
		answers: name === 'toolCards' ? { toolCards: value, thinkingCards: value } : { [name]: value },
	})
	if (next) await until(() => field(c, id)?.name === next)
}

test('intro resumes through profile, save and a native-search model without Brave setup', async () => {
	let c = client(),
		id = created(c)
	c.conn.send({ type: 'submit', sessionId: id, text: '/intro' })
	process.env.ANTHROPIC_API_KEY = 'test-anthropic-key'
	process.env.OPENAI_API_KEY = 'test-openai-key'
	await until(() => field(c, id)?.name === 'name')
	expect(texts(c.views.get(id)!).join('')).not.toContain('HAL 9001')
	await reply(c, id, 'name', 'Rowan', 'model')
	// A restart between steps keeps answers in history.
	host.reset()
	sessions.closeAll()
	history.state.running.clear()
	c = await opened(id)
	expect(field(c, id)?.name).toBe('model')
	expect(texts(c.views.get(id)!).at(-1)).toContain(
		'Configured: Anthropic API key (ANTHROPIC_API_KEY), OpenAI API key (OPENAI_API_KEY)',
	)
	expect(readFileSync(`${home}/USER.md`, 'utf8')).toBe(
		'<!-- This is a .gitignored file for any personal preferences, appended to system prompt. -->\n# User\n\nName: Rowan\n',
	)
	expect(texts(c.views.get(id)!).join('\n')).toContain(`I saved your name to ${home}/USER.md.`)
	let options = (field(c, id) as { options: string[] }).options
	// Friendly names of the aliases a credential can use, never ids.
	expect(options.slice(0, 2)).toEqual(['Claude Opus 5.5', 'Claude Sonnet 5.5'])
	expect(options.join()).not.toContain('/')
	await reply(c, id, 'model', options[0]!, 'toolCards')
	expect(texts(c.views.get(id)!).join('\n')).toContain('Model set to Claude Opus 5.5 (anthropic/claude-opus-5-5).')
	expect(sessions.open(id).model).toBe('hal/intro')
	expect(c.views.get(id)!.items.find((i) => i.type === 'tool-result')?.output).toContain('That day.\n— Emily Dickinson')
	expect(
		c.views
			.get(id)!
			.items.map((i) => i.type)
			.filter((t) => ['tool', 'tool-result', 'thinking'].includes(t)),
	).toEqual(['tool', 'tool-result', 'thinking'])
	expect(field(c, id)).toMatchObject({ inline: true, cards: 'tool' })
	await reply(c, id, 'toolCards', 'long', 'language')
	expect(texts(c.views.get(id)!).at(-1)).toContain('cardVerbosityShortRows')
	expect(readFileSync(paths.configFile(), 'utf8')).toContain('long')
	await reply(c, id, 'language', 'US English', 'customize')
	expect(field(c, id)).toMatchObject({ initial: 1 })
	await reply(c, id, 'customize', 'Yes', 'theme')
	expect(field(c, id)).toMatchObject({
		options: ['deckard', 'fury-road', 'hal', 'nostromo', 'solarized-night', 'wopr'],
	})
	await reply(c, id, 'theme', 'wopr')
	await until(() => c.of('turn-end').length > 0)
	expect(readFileSync(`${home}/USER.md`, 'utf8')).toBe(
		'<!-- This is a .gitignored file for any personal preferences, appended to system prompt. -->\n# User\n\nName: Rowan\nLanguage and tone: US English\n',
	)
	expect(readFileSync(`${home}/plugins/theme.ts`, 'utf8')).toContain("themes/wopr.ts'")
	expect(texts(c.views.get(id)!).at(-1)).toContain('~/.hal/plugins/theme.ts')
	expect(
		texts(c.views.get(id)!)
			.join('\n')
			.match(/cardVerbosityShortRows/g),
	).toHaveLength(1)
	expect(texts(c.views.get(id)!).at(-1)).toEndWith(
		`Now, I'll hand this session over to ${options[0]}.\n\nWhat would you like to do next?`,
	)
	expect(sessions.open(id).model).toStartWith('anthropic/')
	expect(readFileSync(paths.configFile(), 'utf8')).toContain(sessions.open(id).model)
})

test('with no credential the intro offers /login, pauses for it and goes on once signed in', async () => {
	let c = client(),
		id = created(c)
	c.conn.send({ type: 'submit', sessionId: id, text: '/intro' })
	await reply(c, id, 'name', '', 'login')
	// Nothing answered, nothing saved.
	expect(profile.text()).toBe('')
	await reply(c, id, 'login', 'OpenCode API key', 'key')
	await until(() => c.views.get(id)!.state.type === 'paused')
	expect(c.of('command').at(-1)?.text).toBe('/login opencode')
	// The intro's paused turn end comes first, then the login it started.
	let records = history.readSync(id)
	expect(records.findLastIndex((r) => r.type === 'turn_end')).toBeLessThan(
		records.findLastIndex((r) => r.type === 'command'),
	)
	await reply(c, id, 'key', 'test-key', 'model')
	expect(field(c, id)).toMatchObject({ options: ['Test Go', 'Choose another model...', 'Continue without a model'] })
	let q = transcript.question(c.views.get(id))!
	let form = forms.start(q.id, q.form)
	c.conn.send(forms.command(id, form, { type: 'submit', answers: { model: 'Choose another model...' } }))
	await until(() => c.of('models').length)
	let event = c.of('models')[0]
	let st = picker.receive(event)
	st = picker.step(st, { key: 't', text: 'test-go' }, event.items).state
	let pick = picker.command(id, st, { type: 'submit', item: st.selected, answers: {} })
	expect(pick).toMatchObject({ type: 'answer', question: q.id, answers: { model: 'opencode-go/test-go' } })
	c.conn.send(pick)
	await until(() => field(c, id)?.name === 'search')
	expect(sessions.open(id).model).toBe('hal/intro')
	expect(field(c, id)).toMatchObject({ initial: 1, options: ['Yes', 'Maybe later'] })
	await reply(c, id, 'search', 'Yes', 'key')
	await reply(c, id, 'key', 'secret-BRAVE-123', 'toolCards')
	expect(apiKeys.get('brave')).toBe('secret-BRAVE-123')
	expect(statSync(paths.authFile()).mode & 0o777).toBe(0o600)
	expect(readFileSync(history.file(id), 'utf8')).not.toContain('secret-BRAVE-123')
	expect(JSON.stringify(c.events)).not.toContain('secret-BRAVE-123')
	await reply(c, id, 'toolCards', 'short', 'language')
	await reply(c, id, 'language', '', 'customize')
	await reply(c, id, 'customize', 'No')
	await until(() => c.of('turn-end').some((e) => e.status === 'completed'))
	expect(apiKeys.get('opencode-go')).toBe('test-key')
	expect(sessions.open(id).model).toBe('opencode-go/test-go')
	expect(readFileSync(paths.configFile(), 'utf8')).toContain('opencode-go/test-go')
})

test('continuing without a model skips Brave and leaves ELIZA available', async () => {
	apiKeys.save('openrouter', 'test-key')
	let c = client(),
		id = created(c)
	c.conn.send({ type: 'submit', sessionId: id, text: '/intro' })
	await reply(c, id, 'name', '', 'model')
	expect(field(c, id)).toMatchObject({ options: expect.arrayContaining([expect.stringContaining('(OpenRouter)')]) })
	await reply(c, id, 'model', 'Continue without a model', 'toolCards')
	await reply(c, id, 'toolCards', 'short', 'language')
	await reply(c, id, 'language', '', 'customize')
	await reply(c, id, 'customize', 'No')
	await until(() => c.of('turn-end').some((e) => e.status === 'completed'))
	expect(texts(c.views.get(id)!).at(-1)).toContain('Start ELIZA')
	expect(sessions.open(id).model).toBe('hal/intro')
})

test('Maybe later, an empty key or Escape leaves Brave setup silently', async () => {
	process.env.OPENCODE_API_KEY = 'test-key'
	for (let skip of ['later', 'empty', 'escape']) {
		let c = client(),
			id = created(c)
		c.conn.send({ type: 'submit', sessionId: id, text: '/intro' })
		await reply(c, id, 'name', '', 'model')
		await reply(c, id, 'model', 'opencode-go/test-go', 'search')
		if (skip === 'later') await reply(c, id, 'search', 'Maybe later')
		else {
			await reply(c, id, 'search', 'Yes', 'key')
			if (skip === 'escape') c.conn.send({ type: 'pause', sessionId: id })
			else await reply(c, id, 'key', '  ')
		}
		await reply(c, id, 'toolCards', 'short')
		await reply(c, id, 'language', '', 'customize')
		await reply(c, id, 'customize', 'No')
		await until(() => c.of('turn-end').some((e) => e.status === 'completed'))
		expect(texts(c.views.get(id)!).join('\n')).not.toContain('run /intro again to set up Brave Search')
		expect(texts(c.views.get(id)!).at(-1)).not.toContain('/login')
		expect(apiKeys.get('brave')).toBeUndefined()
	}
})

test('/intro switches a tab back to hal/intro and asks for a name directly', async () => {
	apiKeys.save('brave', 'existing-key')
	synthetic.models.asker = () => ({ say: 'ok' })
	let c = client(),
		id = created(c, 'hal/asker')
	c.conn.send({ type: 'submit', sessionId: id, text: '/intro' })
	await until(() => field(c, id)?.name === 'name')
	expect(sessions.open(id).model).toBe('hal/intro')
	await reply(c, id, 'name', '', 'login')
	await reply(c, id, 'login', 'Skip', 'toolCards')
	await reply(c, id, 'toolCards', 'short', 'language')
	await reply(c, id, 'language', '', 'customize')
	await reply(c, id, 'customize', 'No')
	await until(() => c.of('turn-end').some((e) => e.status === 'completed'))
	expect(texts(c.views.get(id)!).at(-1)).toContain('/intro')
	// A rerun offers the saved name.
	profile.save({ Name: 'Rowan' })
	c.conn.send({ type: 'submit', sessionId: id, text: '/intro' })
	await until(() => field(c, id)?.name === 'name')
	expect(texts(c.views.get(id)!).join('')).not.toContain('HAL 9001')
	expect(field(c, id)).toMatchObject({ initial: 'Rowan' })
	// An emptied field removes the saved value; Escape keeps it.
	profile.save({ 'Language and tone': 'Terse' })
	await reply(c, id, 'name', '', 'login')
	await reply(c, id, 'login', 'Skip', 'toolCards')
	await reply(c, id, 'toolCards', 'short', 'language')
	expect(field(c, id)).toMatchObject({ initial: 'Terse' })
	c.conn.send({ type: 'pause', sessionId: id })
	await reply(c, id, 'customize', 'No')
	await until(() => c.of('turn-end').filter((e) => e.status === 'completed').length === 2)
	expect(profile.text()).toBe(
		'<!-- This is a .gitignored file for any personal preferences, appended to system prompt. -->\n# User\n\nLanguage and tone: Terse\n',
	)
	expect(texts(c.views.get(id)!).join('\n')).toContain('I removed your name from')
})

test('the first run only welcomes; text typed outside a question asks whether to go on; No ends the intro', () => {
	let ts = new Date().toISOString()
	let welcome = intro.run([{ type: 'user', blocks: [{ type: 'text', text: 'hi' }], ts }])
	expect(welcome.ask).toBeUndefined()
	expect(welcome.say).toContain('Type /intro')
	let records: HistoryRecord[] = [
		{ type: 'user', blocks: [{ type: 'text', text: 'hi' }], ts },
		{
			type: 'assistant',
			block: { type: 'text', text: 'Hello — I am HAL 9001, the no-bloat agent harness. You can call me Hal.' },
			ts,
		},
		{ type: 'user', blocks: [{ type: 'text', text: 'open the pod bay doors' }], ts },
	]
	let first = intro.run(records)
	expect(first.say).toBe(
		'I see you typed: "open the pod bay doors" — but I\'m not a language model, so I can\'t understand you.',
	)
	expect(first.ask).toMatchObject({ text: 'Continue with the intro?', fields: [{ name: 'intro' }] })
	expect(
		intro.run([...records, { type: 'answer', question: 'q', answers: { intro: 'Yes' }, ts }]).ask?.fields[0]?.name,
	).toBe('name')
	let no = intro.run([...records, { type: 'answer', question: 'q', answers: { intro: 'No' }, ts }])
	expect(no.ask).toBeUndefined()
})

test('saving the profile rewrites only its fields and keeps everything else byte for byte', () => {
	let original =
		'# User\nFreeform notes, kept verbatim.\nName: <name>\n\n## Working preferences\n\nLikes quiet rooms.\nName: stale'
	writeFileSync(`${home}/USER.md`, original)
	profile.save({ Name: 'Rowan', 'Language and tone': 'Terse' })
	expect(readFileSync(`${home}/USER.md`, 'utf8')).toBe(
		'# User\nFreeform notes, kept verbatim.\nName: Rowan\nLanguage and tone: Terse\n\n## Working preferences\n\nLikes quiet rooms.',
	)
	expect(statSync(`${home}/USER.md`).mode & 0o777).toBe(0o600)
})
