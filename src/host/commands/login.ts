// /login claude: log this home in to a Claude subscription (login.ts).
// The pasted code is a secret field, so history records only that it
// was given. Users subscribe to Claude, not to "Anthropic", so claude is
// the name; anthropic, the provider prefix in model ids, is an alias.
// Likewise chatgpt, with openai as its alias: a device-code login
// (login-chatgpt.ts) that shows a URL and code, then waits.
// /login opencode stores an OpenCode Go API key (api-keys.ts): the key
// is the whole credential, so there is no OAuth round trip.

import type { SlashCommand } from '../commands.ts'
import { apiKeys } from '../api-keys.ts'
import { login } from '../login.ts'
import { loginAgy } from '../login-agy.ts'
import { loginClaudeSdk } from '../login-claude-sdk.ts'
import { chatgptLogin } from '../login-chatgpt.ts'
import { paths } from '../paths.ts'

const ALIASES: Record<string, string> = {
	'claude-sdk': 'claude-sdk',
	claude: 'claude',
	anthropic: 'claude',
	chatgpt: 'chatgpt',
	openai: 'chatgpt',
	opencode: 'opencode',
	'opencode-go': 'opencode',
	agy: 'agy',
	antigravity: 'agy',
	google: 'agy',
	'claude-key': 'anthropic-key',
	'anthropic-key': 'anthropic-key',
	'chatgpt-key': 'openai-key',
	'openai-key': 'openai-key',
	'opencode-go-key': 'opencode-go-key',
	'openrouter-key': 'openrouter-key',
}
function methods(): Record<string, string> {
	return {
		'Claude subscription (Agent SDK)': 'claude-sdk',
		'Claude subscription': 'claude',
		'ChatGPT subscription': 'chatgpt',
		...(loginAgy.available() && { 'Antigravity (agy)': 'agy' }),
		'Claude API key': 'anthropic-key',
		'ChatGPT API key': 'openai-key',
		'OpenCode API key': 'opencode-go-key',
		'OpenRouter API key': 'openrouter-key',
	}
}
function providers(): string[] {
	return loginAgy.available()
		? ['claude-sdk', 'claude', 'chatgpt', 'opencode', 'agy']
		: ['claude-sdk', 'claude', 'chatgpt', 'opencode']
}
const KEYS = 'API keys: set ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENCODE_API_KEY or OPENROUTER_API_KEY'

export const command: SlashCommand = {
	help: () =>
		`/login: choose a Claude, ChatGPT${loginAgy.available() ? ', Antigravity (agy)' : ''} or OpenCode login, or paste an API key for Claude, ChatGPT, OpenCode or OpenRouter.\n/login ${providers().join(' | ')} also work directly.\n\nKeys may instead be set in environment variables.`,
	complete: (args) =>
		Object.keys(ALIASES)
			.filter((p) => ALIASES[p] !== 'agy' || loginAgy.available())
			.filter((p) => p.startsWith(args)),
	async run(args, answers, ctx) {
		let [first = '', rest = ''] = args.trim().split(/\s+/, 2)
		let selected = first
		if (!selected && !answers)
			return {
				ask: {
					text: chatgptLogin.local()
						? 'Select authentication method.'
						: 'Select authentication method. For ChatGPT subscription login, first turn on Enable device code sign-in at https://chatgpt.com/#settings/Security',
					fields: [{ type: 'choice', name: 'method', options: Object.keys(methods()), initial: 0 }],
				},
			}
		if (!selected) selected = methods()[answers?.method ?? ''] ?? ''
		let which = ALIASES[selected]
		if (!which) {
			return {
				error: `${selected || 'unknown method'}: no such login method; /login ${providers().join(' | ')} (${KEYS})`,
			}
		}
		if (which === 'claude-sdk') {
			let name = rest.trim() || answers?.name?.trim() || ''
			if (!name)
				return {
					ask: {
						text: 'Choose a short folder name for this Claude Agent SDK account (for example: personal or work).',
						fields: [{ type: 'text', name: 'name', label: 'Account name' }],
					},
					askArgs: 'claude-sdk',
				}
			let { dir, command } = loginClaudeSdk.setup(name)
			return {
				say: `Created Claude Agent SDK login folder ${paths.display(dir)} and added account ${name}.\n\nSign in with Claude Code's own login:\n\n  ${command}`,
			}
		}
		if (which === 'agy') {
			if (!loginAgy.available()) return { error: 'Antigravity CLI (agy) is not installed' }
			if (!answers || answers.method !== undefined) {
				let { id, url } = await loginAgy.start(ctx.sessionId)
				return {
					ask: {
						text: `Open this URL to log in to Antigravity (agy):\n\n${url}\n\nThen paste the authorization code or the full callback URL.`,
						fields: [{ type: 'secret', name: 'code', label: 'Code' }],
					},
					askArgs: `agy ${id}`,
				}
			}
			let email = await loginAgy.finish(rest, answers.code ?? '')
			return { say: `logged in to agy as ${email}` }
		}
		if (which === 'chatgpt') {
			let email = await chatgptLogin.run((text) => ctx.say(text))
			return { say: `logged in to ChatGPT${email ? ` as ${email}` : ''}` }
		}
		if (which === 'opencode' || which.endsWith('-key')) {
			let provider = which === 'opencode' ? 'opencode-go' : which.slice(0, -4)
			if (!answers || answers.method !== undefined)
				return {
					ask: { text: `Paste your ${provider} API key.`, fields: [{ type: 'secret', name: 'key', label: 'API key' }] },
					askArgs: which,
				}
			let key = answers.key?.trim() ?? ''
			if (!key) return { error: 'no key given; /login to try again' }
			apiKeys.save(provider, key)
			return { say: `logged in to ${provider === 'opencode-go' ? 'OpenCode Go' : provider} with an API key` }
		}
		if (!answers || answers.method !== undefined) {
			let url = await login.url()
			return {
				ask: {
					text: `Open this URL to log in to Claude:\n\n${url}\n\nThen paste the code the page shows.`,
					fields: [{ type: 'secret', name: 'code', label: 'Code' }],
				},
				askArgs: which,
			}
		}
		let email = await login.finish(answers.code ?? '')
		return { say: `logged in to Claude${email ? ` as ${email}` : ''}` }
	},
}
