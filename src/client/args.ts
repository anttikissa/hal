// Parses command-line arguments in one place, before Hal starts. Each
// is declared once and parsed purely; help is a handwritten string.
// Tasks: cb, 81y, 100.

import type { Delivery } from '../common/protocol.ts'

export type Args = (
	| { kind: 'terminal'; noUser?: true }
	| { kind: 'help' }
	| { kind: 'version' }
	| { kind: 'auth'; count?: number }
	| { kind: 'serve'; noUser?: true; port?: number }
	| { kind: 'remote'; host?: string }
	| {
			kind: 'print'
			prompt: string
			remote?: string
			dir?: string
			model?: string
			systemPrompt?: string
			tools?: string[]
			session?: string
			keep?: true
			noUser?: true
			noTrust?: true
			noDir?: true
			maxTokens?: number
			events?: true
			image?: string
			delivery?: Delivery
	  }
	| { kind: 'error'; message: string }
) & { home?: string; anthropicUrl?: string }

const help = `Usage:
  hal                         start the terminal client
  hal -p <prompt>             run one prompt, print the reply (- reads stdin)
    -d, --dir <dir>           working directory for the new tab; trusts its project
                              (instructions, skills, plugins) for this run
    --no-trust                leave project instructions, skills and plugins out
    --no-dir                  run in an empty private directory, without a project
    -m, --model <model>       model to use
    --system-prompt <text>    replace the new session's system prompt
    --tools=bash,eval         restrict a new session to these tools and HELP;
                              --tools= disables all tools
    -s, --session <id|tab>    send to an existing session instead
    --steer | --soft-steer | --queue
                              delivery to a busy session (default: soft-steer)
    --keep                    keep the new tab open; not with --session
    --image <file>            attach JPEG, PNG, GIF or WebP (- reads JPEG stdin)
    --max-tokens <n>          limit output tokens per provider request
    --events                  print the session ID and turn events as
                              ASON lines instead of the final answer
  hal -r [host]               connect to a remote Hal (default: the last one);
                              also works with -p to run one prompt remotely
  hal serve [--port <n>]      run the foreground headless host;
                              --port: web only on port n, else exit
  hal auth [count]            print one-time login codes (default: 1, max: 100)
  hal -v, --version           show the version, commit and checkout
  hal -h, --help              show this help

Options:
  --home <dir>                use this Hal home instead of the checkout
  --no-user                   leave your notes (USER.md) out of every tab's prompt;
                              only for hal, hal serve and hal -p, used by the process that hosts
  --anthropic-url <url>       send Anthropic model requests to this base URL
                              (e.g. a local replay server); hal, hal serve and hal -p
`

type Kind = Exclude<Args['kind'], 'error'>
type Out = {
	kind: Kind
	home?: string
	noUser?: true
	noTrust?: true
	noDir?: true
	maxTokens?: number
	events?: true
	image?: string
	port?: number
	count?: number
	prompt?: string
	host?: string
	remote?: string
	dir?: string
	model?: string
	systemPrompt?: string
	tools?: string[]
	session?: string
	keep?: true
	delivery?: Delivery
	anthropicUrl?: string
}
type Entry = { names: string[]; value?: string; kind?: Kind; within?: Entry; set?: (out: Out, value: string) => void }

class UsageError extends Error {}
const fail = (message: string): never => {
	throw new UsageError(message)
}

const commands: Entry[] = []
const options: Entry[] = []
let within: Entry | undefined

function entry(syntax: string): Entry {
	let [names, value] = syntax.split(/ (?=[<[])/)
	return { names: names!.split(', '), value }
}

// The command's operand, if any, goes to the field its value names: -r [host] sets host.
function command(syntax: string, kind: Kind, declareOptions = () => {}): void {
	within = { ...entry(syntax), kind }
	commands.push(within)
	declareOptions()
	within = undefined
}

function arg(syntax: string, set: (out: Out, value: string) => void): void {
	options.push({ ...entry(syntax), within, set })
}

const deliver = (delivery: Delivery) => (out: Out) => {
	out.delivery = out.delivery ? fail('choose one delivery flag') : delivery
}

command('-p, --print <prompt>', 'print', () => {
	arg('-d, --dir <dir>', (out, dir) => {
		out.dir = dir
	})
	arg('-m, --model <model>', (out, model) => {
		out.model = model
	})
	arg('--system-prompt <text>', (out, text) => {
		out.systemPrompt = text
	})
	arg('--tools <names>', (out, value) => {
		out.tools = value === '' ? [] : [...new Set(value.split(',').map((name) => name.trim().toLowerCase()))]
		if (out.tools.includes('')) fail('--tools needs comma-separated tool names or --tools=')
	})
	arg('-s, --session <id|tab>', (out, session) => {
		out.session = session
	})
	arg('--steer', deliver('steer'))
	arg('--soft-steer', deliver('soft-steer'))
	arg('--queue', deliver('queue'))
	arg('--keep', (out) => {
		out.keep = true
	})
	arg('--no-trust', (out) => {
		out.noTrust = true
	})
	arg('--no-dir', (out) => {
		out.noDir = true
	})
	arg('--image <file>', (out, file) => {
		out.image = file
	})
	arg('--max-tokens <n>', (out, n) => {
		out.maxTokens = Number(n)
		if (!Number.isSafeInteger(out.maxTokens) || out.maxTokens < 1) fail('--max-tokens needs a positive integer')
	})
	arg('--events', (out) => {
		out.events = true
	})
})
arg('-r [host]', (out, host) => {
	out.remote = host
})
command('serve', 'serve', () => {
	arg('--port <1-65535>', (out, port) => {
		out.port = /^\d+$/.test(port) && +port >= 1 && +port <= 65535 ? +port : fail(`--port needs 1-65535, got ${port}`)
	})
})
command('auth [count]', 'auth')
command('-v, --version', 'version')
command('-h, --help, help', 'help')
arg('--home <dir>', (out, dir) => {
	out.home = dir
})
arg('--no-user', (out) => {
	out.noUser = true
})
arg('--anthropic-url <url>', (out, url) => {
	out.anthropicUrl = /^https?:\/\/[^/]/.test(url) ? url : fail(`--anthropic-url needs an http(s) URL, got ${url}`)
})

const find = (list: Entry[], token: string) => list.find((e) => e.names.includes(token))

function parse(argv: string[]): Args {
	try {
		let out: Out = { kind: 'terminal' }
		let used = new Set<Entry>()
		let words: string[] = []
		let selected: Entry | undefined
		for (let i = 0; i < argv.length; i++) {
			let token = argv[i]!
			let inlineTools = token.startsWith('--tools=') ? token.slice('--tools='.length) : undefined
			if (inlineTools !== undefined) token = '--tools'
			let found = find(options, token) ?? (token.startsWith('-') ? find(commands, token) : undefined)
			if (!found && token !== '-' && token.startsWith('-')) fail(`unknown option ${token}`)
			if (!found) {
				words.push(token)
				continue
			}
			if (used.has(found)) fail(`${token} given twice`)
			used.add(found)
			if (found.kind) {
				selected = selected ? fail(`${token} conflicts with ${selected.names[0]}`) : found
				continue
			}
			if (inlineTools !== undefined) {
				found.set!(out, inlineTools)
				continue
			}
			let optional = found.value?.startsWith('[')
			let next = argv[i + 1]
			let take = found.value && (!optional || (next !== undefined && !next.startsWith('-')))
			let value = take ? argv[++i] : ''
			if (found.value && !optional && (!value || (value.startsWith('-') && !(value === '-' && token === '--image'))))
				fail(`${token} needs ${found.value}`)
			if (optional && take && !value) fail(`${token} needs ${found.value}`)
			found.set!(out, value!)
		}
		// Bare command words count only without a flag command: in "hal -p help", help is the prompt.
		let bare = selected ? undefined : words.shift()
		if (bare) selected = find(commands, bare) ?? fail(`unknown command ${bare}`)
		let operand = selected?.value ? words.shift() : undefined
		if (words.length) fail(`unexpected argument ${words[0]}`)
		if (selected?.value?.startsWith('<') && !operand?.trim()) fail(`${selected.names[0]} needs ${selected.value}`)
		if (selected) out.kind = selected.kind!
		if (operand !== undefined && out.kind === 'auth')
			out.count =
				/^\d+$/.test(operand) && +operand >= 1 && +operand <= 100 ? +operand : fail('auth count must be 1-100')
		else if (operand) out[selected!.value!.slice(1, -1) as 'prompt' | 'host'] = operand
		if (out.remote !== undefined) {
			if (out.kind === 'terminal') {
				out.kind = 'remote'
				if (out.remote) out.host = out.remote
				delete out.remote
			} else if (out.kind !== 'print') fail('-r applies only to hal and hal -p')
		}
		for (let e of used)
			if (e.within && e.within !== selected) fail(`${e.names[0]} applies only to hal ${e.within.names[0]}`)
		if (out.noUser && (!['terminal', 'serve', 'print'].includes(out.kind) || out.remote !== undefined))
			fail('--no-user applies only to local hal, hal serve and hal -p')
		if (out.anthropicUrl && (!['terminal', 'serve', 'print'].includes(out.kind) || out.remote !== undefined))
			fail('--anthropic-url applies only to local hal, hal serve and hal -p')
		if (out.tools && out.session) fail('--tools cannot be used with --session')
		if (out.session && out.keep) fail('--keep cannot be used with --session')
		if (out.session && out.systemPrompt !== undefined) fail('--system-prompt cannot be used with --session')
		if (out.session && out.noTrust) fail('--no-trust cannot be used with --session')
		if (out.session && out.dir) fail('--dir cannot be used with --session; use /cd to change its directory')
		if (out.image === '-' && out.prompt === '-') fail('choose one stdin input: prompt or image')
		if (out.maxTokens && out.session) fail('--max-tokens cannot be used with --session')
		if (out.noDir && (out.dir || out.session)) fail('--no-dir cannot be used with --dir or --session')
		return out as Args
	} catch (e) {
		if (e instanceof UsageError) return { kind: 'error', message: e.message }
		throw e
	}
}

export const args = { usage: () => help, parse }
