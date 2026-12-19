// hal/intro (task vc): the first-run guide, a scripted model that asks
// with forms. It keeps no step counter: its own durable messages mark a
// run's start and the save, answer records the rest.
import { resolve } from 'path'
import type { StreamEvent } from '../common/blocks.ts'
import { card, type Kind } from '../common/card.ts'
import { forms, type Answers, type Field, type Form } from '../common/forms.ts'
import { replay, type HistoryRecord } from '../common/replay.ts'
import { sendKeys } from '../common/send-keys.ts'
import { settings } from '../common/settings.ts'
import { apiKeys } from './api-keys.ts'
import { config } from './config.ts'
import { introAccounts } from './intro-accounts.ts'
import { liveFiles } from './live-file.ts'
import { models } from './models.ts'
import { nativeTool } from './native-tool.ts'
import { profile } from './profile.ts'
import { provider } from './provider.ts'
import { sessions } from './sessions.ts'
import { slash } from './slash.ts'
import { theme } from './commands/theme.ts'
import { synthetic, type Reply } from './synthetic.ts'

// Example answers the language field rotates through, most useful
// first: tones (some like the Claude and ChatGPT style presets),
// languages as a native speaker would ask, and fun ones.
// intro.languages() mixes them, favoring the useful ones early.
const PLACEHOLDERS = [
	'Simplified Technical English, please',
	'US English; spaces around em dash',
	'Avoid em dashes and the word "load-bearing"',
	'Use plain ASCII punctuation: -, \', "',
	'No yapping',
	'Concise. Skip the pleasantries.',
	'British spelling, no fluff',
	'Bullet points, not essays',
	'Be blunt; tell me when I’m wrong',
	'No emoji, no exclamation marks',
	'Terse as a Unix man page',
	'Explain like I’m new to this',
	'Teach me as you go',
	'Friendly but brief',
	'Nerdy is fine; show your sources',
	'Formal, like a lawyer wrote it',
	'¡En español, porfa!',
	'Suomeksi, kiitos',
	'En français, stp',
	'Auf Deutsch, bitte',
	'In italiano, per favore',
	'Em português, por favor',
	'In het Nederlands graag',
	'På svenska, tack',
	'Po polsku, proszę',
	'日本語でお願いします',
	'한국어로 해 주세요',
	'请用中文',
	'Á íslensku, takk',
	'Yn Gymraeg, plîs',
	'As Gaeilge, le do thoil',
	'Euskaraz, mesedez',
	'Eesti keeles, palun',
	'Magyarul, légyszi',
	'Türkçe lütfen',
	'Στα ελληνικά, παρακαλώ',
	'Українською, будь ласка',
	'Nói tiếng Việt nhé',
	'Kwa Kiswahili, tafadhali',
	'Esperante, mi petas',
	'Latine, quaeso',
	'o toki kepeken toki pona',
	'tlhIngan Hol Dajatlh’a’?',
	'Ey up, talk like a Yorkshireman',
	'Arr, talk like a pirate!',
	'Full Aussie, mate',
	'Broad Scots, if ye please',
	'Shakespearean, forsooth',
	'Speak like Yoda, you must',
	'Like a 1940s noir detective',
	'Narrate it like a nature documentary',
	'Dry British sarcasm',
	'Like a grumpy senior engineer',
	'Haiku when possible',
	'Deadpan, like a Kaurismäki film',
	'Punk zine energy, zero corporate speak',
	'Like a 90s BBS sysop',
	'lowercase only. no caps. ever.',
	'Hunter S. Thompson, minus the drugs',
	'Talk to me like a fellow hacker',
	'Logic only, like Spock',
	'Stoic: what can I control here?',
	'Cryptic, like the Log Lady',
	'RTFM energy, but kind',
	'Like a Bond villain explaining the plan',
	'Like Clippy, but actually useful',
	'Monty Python absurdism welcome',
	'Question every assumption, comrade',
	'Calm, like an airline pilot',
	'A Zen koan when I’m stuck',
	'Don’t panic: Hitchhiker’s Guide style',
	'Like a burnt-out sysadmin at 3 a.m.',
	'Slow and grave, like Tarkovsky',
	'Solarpunk optimism',
	'Dungeon master: narrate my quest',
]

// A weighted shuffle: sorting by random × (rank + 5) keeps the
// earlier entries early while any one can still come up.
const ranked = (list: string[]): string[] =>
	list
		.map((s, i) => ({ s, k: Math.random() * (i + 5) }))
		.sort((a, b) => a.k - b.k)
		.map((x) => x.s)

// A fresh order for each run: the first example always first, a wink
// about where the examples live fourth, the rest in a weighted shuffle.
function languages(): string[] {
	let [first, ...rest] = PLACEHOLDERS
	let mixed = ranked(rest)
	return [first!, mixed[0]!, mixed[1]!, 'Psst — check out these examples in src/host/intro.ts', ...mixed.slice(2)]
}

const greeting = 'Hello — I am HAL 9001, the no-bloat agent harness. You can call me Hal.'
// The automatic first run only says this; the user types the commands.
const welcome = `${greeting}

Type /intro to personalize your experience. (You can also do this later.)

Type /login to set up a provider.`
const saved = 'I saved your '
const closing = "Now you're all set."
const restart = 'Starting the intro.'
const hasAgy = (): boolean =>
	Boolean(Object.hasOwn(provider.state.providers, 'agy') && provider.state.providers.agy?.available?.())
const subscriptions = (): string =>
	hasAgy()
		? 'Hal works with your Claude, ChatGPT, OpenCode Go and Antigravity (agy) subscriptions: /login signs in. API keys work too, in environment variables or through /login.'
		: 'Hal works with your Claude, ChatGPT and OpenCode Go subscriptions: /login signs in. API keys work too, in environment variables or through /login.'
const yesNo = (name: string, text: string): Form => ({
	text,
	fields: [{ type: 'choice', name, options: ['Yes', 'No'], initial: 0 }],
})
async function* thinking(): AsyncGenerator<StreamEvent> {
	let sample = `For two lines, Dickinson has me convinced she thinks a word dies the moment it's spoken.
Then she slips in "Some say." Wait. Whose opinion did I just take for hers?

Look at the hinge between the two halves: "Some say. / I say".
She keeps the verb and changes the speaker. Now she gets three lines to answer them,
exactly as many as she gave them to make their case.

There's a way to test her claim. The Bash command has finished. The process is gone.
But if you're still turning over what she meant by "dead",
where is that word living now?`
	yield* synthetic.typed(sample, 'thinking')
	yield { type: 'done', reason: 'end' }
}

async function* recital(sessionId: string, text: string): AsyncGenerator<StreamEvent> {
	yield* synthetic.typed([text, "Now let's write some poetry."].filter(Boolean).join('\n\n'))
	await Bun.sleep(4 * synthetic.pauseMs)
	yield* nativeTool
		.expand(
			{
				type: 'tool_call',
				id: `intro-${crypto.randomUUID()}`,
				name: 'tool',
				input: {
					cmd: `BASH /* Recite A Word by Emily Dickinson */
!!START
for line in "" "A word is dead" "When it is said," "Some say." "I say it just" "Begins to live" "That day."; do echo "$line"; sleep ${synthetic.pauseMs / 400}; done; echo "— Emily Dickinson"
!!END`,
				},
			},
			{ sessionId, cwd: sessions.open(sessionId).cwd, model: 'hal/intro' },
		)
		.map((c) => ({ ...c, type: 'tool_call' as const }))
	yield { type: 'done', reason: 'tool_use' }
}

function answered(records: HistoryRecord[], field: string): string | undefined {
	for (let i = records.length - 1; i >= 0; i--) {
		let record = records[i]!
		if (record.type === 'answer' && Object.hasOwn(record.answers, field)) return record.answers[field]
		// Escape skips an intro question: it reads as an empty answer.
		if (
			record.type === 'answer' &&
			record.canceled &&
			records.some(
				(q) => q.type === 'question' && q.id === record.question && q.form.fields.some((f) => f.name === field),
			)
		)
			return ''
	}
	return undefined
}

// Whether the last reply to `field` was an emptied field and Enter,
// not Escape: on a rerun that removes the saved value.
function cleared(records: HistoryRecord[], field: string): boolean {
	let last = records.findLast(
		(r) =>
			r.type === 'answer' &&
			(Object.hasOwn(r.answers, field) ||
				(r.canceled &&
					records.some(
						(q) => q.type === 'question' && q.id === r.question && q.form.fields.some((f) => f.name === field),
					))),
	)
	return last?.type === 'answer' && !last.canceled && !last.answers[field]?.trim()
}

// Whether any question asking `field` got an answer, even a secret one
// (kept out of history) or a skip.
function replied(records: HistoryRecord[], field: string): boolean {
	return records.some(
		(a) =>
			a.type === 'answer' &&
			records.some((q) => q.type === 'question' && q.id === a.question && q.form.fields.some((f) => f.name === field)),
	)
}

function said(records: HistoryRecord[], text: string): boolean {
	return records.some((r) => r.type === 'assistant' && r.block.type === 'text' && r.block.text.includes(text))
}

// Every intro question is skippable: Escape moves on instead of
// pausing a scripted turn that only an answer can continue.
function run(records: HistoryRecord[], answers?: Answers, sessionId?: string): Reply {
	records = replay.current(records)
	records = records.slice(records.findLastIndex((r) => r.type === 'reset') + 1)
	let commands = new Set(records.flatMap((r) => (r.type === 'question' && r.from ? [r.id] : [])))
	records = records.filter((r) => r.type !== 'answer' || !commands.has(r.question))
	let reply = step(records, answers, sessionId)
	return reply.ask ? { ...reply, ask: { ...reply.ask, skip: true } } : reply
}

function step(records: HistoryRecord[], answers?: Answers, sessionId?: string): Reply {
	let start = records.findLastIndex(
		(r) =>
			(r.type === 'output' && r.text === restart) ||
			(r.type === 'assistant' && r.block.type === 'text' && r.block.text.includes(greeting)),
	)
	// A rerun starts from the saved answers, like /config: Enter keeps
	// one, an emptied field removes it, Escape leaves it alone.
	let known = (label: 'Name' | 'Language and tone') => {
		let v = profile.field(profile.text(), label)
		return v === undefined ? {} : { initial: v }
	}
	let ask: Form = {
		text: 'What should I call you? (Leave blank to stay anonymous.)',
		fields: [{ type: 'text', name: 'name', placeholder: 'Dave', ...known('Name') }],
	}
	if (start < 0) return { say: welcome }
	let welcomed = said(records.slice(start, start + 1), welcome)
	let run = records.slice(start + 1)
	let finished = run.findIndex(
		(r) =>
			r.type === 'assistant' &&
			r.block.type === 'text' &&
			(r.block.text.includes(closing) || r.block.text.includes("You're all set.")),
	)
	if (finished >= 0)
		return (require('./intro-fun.ts') as typeof import('./intro-fun.ts')).introFun.run(run.slice(finished + 1))
	// Text typed while nothing was asked: the intro can't take it. Text
	// sent while a question was open waited in the inbox; it is let be.
	// A tool result is no typing: the sample tool card's output.
	let typed = run.findLastIndex((r) => r.type === 'user' && !r.blocks.some((b) => b.type === 'tool_result'))
	let sent = run.findIndex((r) => r.type === 'inbox' && (run[typed] as { inbox?: string[] }).inbox?.includes(r.id))
	if (sent >= 0 && forms.open(run.slice(0, sent))) typed = -1
	if (typed >= 0) {
		let go = answered(run.slice(typed), 'intro')
		if (go === undefined) {
			let user = run[typed] as HistoryRecord & { type: 'user' }
			let text = user.blocks
				.flatMap((b) => (b.type === 'text' ? [b.text] : []))
				.join(' ')
				.replace(/\s+/g, ' ')
				.trim()
			if (text.length > 80) text = `${text.slice(0, 79)}…`
			return {
				say: `I see you typed: "${text}" — but I'm not a language model, so I can't understand you.`,
				ask: yesNo('intro', welcomed ? 'Start the intro?' : 'Continue with the intro?'),
			}
		}
		if (go === 'No')
			return { say: `Okay, the intro stops here; what you answered stays saved. /model or Ctrl-M picks a model.` }
	}
	let name = profile.value(answered(run, 'name'))
	if (answered(run, 'name') === undefined) {
		void models.warm()
		return { ask }
	}
	let say: string[] = []
	if (!said(run, 'Nice to meet you')) say.push(name ? `Nice to meet you, ${name}.` : 'Nice to meet you.')
	let reply = (r: Reply): Reply => ({ ...r, say: [...say, r.say].filter((x) => x).join('\n\n') || undefined })
	let store = (label: 'Name' | 'Language and tone', field: string) => {
		let what = label === 'Name' ? 'name' : 'language and tone'
		let value = profile.value(answered(run, field))
		if (value) {
			profile.save({ [label]: value })
			say.push(
				`${saved}${what} to ${resolve(profile.file())}.${said(run, saved) ? '' : ' You can edit it to update your personal preferences.'}`,
			)
		} else if (cleared(run, field) && profile.field(profile.text(), label) !== undefined) {
			profile.save({ [label]: null })
			say.push(`I removed your ${what} from ${resolve(profile.file())}.`)
		}
	}
	if (!said(run, `${saved}name`)) store('Name', 'name')

	let loggedIn = introAccounts.accounts()
	let login = answered(run, 'login')
	// Environment keys alone still get the offer: a subscription may be
	// what the user wants, and they may not know Hal found the key.
	if (!loggedIn.stored && login === undefined)
		return reply({
			say: `${subscriptions()}${loggedIn.names.length ? `\n\nFound: ${loggedIn.names.join(', ')}. Choose Skip to continue without signing in.` : ''}`,
			ask: {
				text: 'Sign in now?',
				fields: [
					{
						type: 'choice',
						name: 'login',
						options: [
							'/login claude',
							'/login chatgpt',
							'/login opencode',
							...(hasAgy() ? ['/login agy'] : []),
							'Skip',
						],
						initial: 0,
					},
				],
			},
		})
	if (!loggedIn.stored && login?.startsWith('/login ') && !run.some((r) => r.type === 'command' && r.text === login)) {
		// The intro turn ends paused first; the command's records follow it.
		let start = () =>
			sessionId && slash.command(sessionId, login, { name: 'login', args: login.slice('/login '.length) })
		return reply({ pause: 'waiting for /login', after: start })
	}

	let options = introAccounts.choices(loggedIn.providers)
	let chosen = answered(run, 'model')
	if ((options.size || loggedIn.names.length) && chosen === undefined)
		return reply({
			say: loggedIn.names.length
				? `Configured: ${loggedIn.names.join(', ')}.\n\nLater, you can use /login to add other providers or more accounts with the same provider. Hal can switch accounts automatically when you reach a usage limit.`
				: 'Ollama runs models on this computer.',
			ask: introAccounts.question(options),
		})
	let model = introAccounts.selected(options, chosen)
	let tip =
		'To change models later, press Ctrl-M or type `/model <model>`. Short names work too: `/model opus`, `/model astra`, `/model neon`.'
	if (model && !said(run, tip)) say.push(tip)

	let search = answered(run, 'search')
	if (model && !introAccounts.nativeSearch(model) && !apiKeys.get('brave') && search === undefined)
		return reply({
			ask: {
				text: 'Set up optional web search with Brave Search?',
				fields: [{ type: 'choice', name: 'search', options: ['Yes', 'Maybe later'], initial: 1 }],
			},
		})
	// An empty key or Escape skips: the step must never trap the user.
	if (search === 'Yes' && !apiKeys.get('brave')) {
		// Secrets stay out of history: only this turn's answers hold the key.
		let key = answers?.key ?? (replied(run, 'key') ? '' : undefined)
		if (key === undefined)
			return reply({
				say: 'Get an API key from [Brave Search](https://api-dashboard.search.brave.com/register).',
				ask: {
					text: 'Paste your Brave Search API key (it will not be shown or saved in conversation history). Empty skips.',
					fields: [{ type: 'secret', name: 'key', label: 'Brave Search API key' }],
				},
			})
		if (key.trim()) apiKeys.save('brave', key.trim())
	}
	// Card verbosity (task 5zq): sample cards first, then the question,
	// whose rows preview on them while it is open (Field.cards).
	let startsAs = (kind: Kind) => settings.value(card.setting(kind)) as string
	let levels: string[] = card.levels
	let row = (name: string, label: string, kind: Kind): Field => ({
		type: 'choice',
		name,
		label,
		options: levels,
		initial: Math.max(0, levels.indexOf(startsAs(kind))),
		inline: true,
		cards: kind,
	})
	if (answered(run, 'toolCards') === undefined) {
		if (
			sessionId &&
			!run.some((r) => r.type === 'user' && r.blocks.some((b) => b.type === 'tool_result' && b.id.startsWith('intro-')))
		)
			return { stream: recital(sessionId, say.join('\n\n')) }
		return {
			stream: thinking(),
			ask: {
				text: 'How verbose do you like your output?',
				fields: [row('toolCards', 'Tool', 'tool'), row('thinkingCards', 'Thinking', 'thinking')],
			},
		}
	}
	let picked = (
		[
			['tool', answers?.toolCards],
			['thinking', answers?.thinkingCards],
		] as const
	).filter(([kind, v]) => v && levels.includes(v) && v !== startsAs(kind))
	if (picked.length) {
		config.init()
		for (let [kind, v] of picked) config.state.data![card.setting(kind)] = v
		liveFiles.save(config.state.data!)
	}
	if (answers?.toolCards)
		say.push(
			'You can change these settings later with /config. Short terminal cards show three rows by default, including the title. Change cardVerbosityShortRows to show more or fewer rows.',
		)
	let language = answered(run, 'language')
	if (language === undefined)
		return reply({
			ask: {
				text: 'Any language or tone preferences? These will be saved to USER.md.',
				fields: [{ type: 'text', name: 'language', placeholder: intro.languages(), ...known('Language and tone') }],
			},
		})
	let customize = answered(run, 'customize')
	if (customize === undefined) {
		store('Language and tone', 'language')
		return reply({
			ask: {
				text: 'Would you like to customize the colors before we get started?',
				fields: [{ type: 'choice', name: 'customize', options: ['Yes', 'No'], initial: 1 }],
			},
		})
	}
	if (customize === 'Yes') {
		let current = theme.active()
		let names = theme.names().filter((name) => name !== theme.none)
		let initial = current.name === theme.none ? 'hal' : (current.name ?? '')
		if (answered(run, 'theme') === undefined)
			return reply({
				ask: {
					text: 'Which color theme would you like? Examples of actual entries:',
					fields: [
						{
							type: 'choice',
							name: 'theme',
							options: names,
							initial: Math.max(0, names.indexOf(initial)),
							preview: 'theme',
							samples: theme.samples(names),
						},
					],
				},
			})
		if (answers?.theme) {
			let refused = answers.theme === current.name ? undefined : theme.select(answers.theme)
			say.push(
				refused ??
					'Your theme is a live-reloaded plugin in ~/.hal/plugins/theme.ts. Use /theme to switch themes, or ask Hal: "Build me a live theme editor following extras/theme-editor.md."',
			)
		}
	}
	let beforeTips = say.join('\n\n')
	say = []
	say.push(`${closing} A few tips:

Escape pauses a turn. ${sendKeys.name('queue')} queues a message for later.

Press Ctrl-C to quit (or Ctrl-R to reload if you're hacking on Hal itself).

/help lists commands. /keys lists keyboard shortcuts. /intro runs this guide again.

The web client is at ${settings.webUrl()}. /auth gives you the login code.`)
	if (!loggedIn.names.length) say.push('Use /login to sign in with a subscription or add an API key.')
	if (!model)
		return reply({ say: 'Try "Start ELIZA" or "tic-tac-toe". To choose a model later, press Ctrl-M or type /model.' })
	let label = models.names([model])[model] ?? chosen ?? model
	return {
		stream: handoff(beforeTips, say.join('\n\n'), label),
		after: () => {
			config.init()
			config.state.data!.model = model
			liveFiles.save(config.state.data!)
			if (sessionId) slash.change(sessionId, { model })
		},
	}
}

async function* handoff(beforeTips: string, tips: string, label: string): AsyncGenerator<StreamEvent> {
	yield* synthetic.typed(beforeTips)
	await Bun.sleep(2 * synthetic.pauseMs)
	if (beforeTips) yield { type: 'text', text: '\n\n' }
	yield* synthetic.typed(tips)
	await Bun.sleep(7.5 * synthetic.pauseMs)
	yield { type: 'text', text: '\n\nNow, ' }
	yield* synthetic.typed(`I'll hand this session over to ${label}.\n\nWhat would you like to do next?`)
	yield { type: 'done', reason: 'end' }
}

export const intro = { languages, restart, run, answered }
