// What the intro (intro.ts) can offer: the accounts that can use a
// provider, and the models those accounts and local servers can run.
import { existsSync } from 'fs'
import type { Form } from '../common/forms.ts'
import { provider as anthropic } from './providers/anthropic.ts'
import { provider as openai } from './providers/openai.ts'
import { auth } from './auth.ts'
import { models } from './models.ts'
import { modelAliases } from '../common/model-aliases.ts'
import { chatgptLogin } from './login-chatgpt.ts'
import { loginAgy } from './login-agy.ts'
import { paths } from './paths.ts'
import { telemetry } from './telemetry.ts'

type Entry = Record<string, any>

// Who can use a provider: a nonempty file account (accessToken or
// apiKey) or an environment key. Identities only, never the values;
// malformed credentials fail rather than disappear.
function accounts(): { names: string[]; providers: string[]; stored: number } {
	let data: Entry = existsSync(paths.authFile()) ? auth.store() : {}
	let names: string[] = [],
		providers: string[] = [],
		stored = 0
	for (let [kind, label, keyLabel, env] of [
		['anthropic', 'Claude', 'Anthropic API key', 'ANTHROPIC_API_KEY'],
		['openai', 'ChatGPT', 'OpenAI API key', 'OPENAI_API_KEY'],
		['opencode-go', 'OpenCode Go', 'OpenCode Go API key', 'OPENCODE_API_KEY'],
		['openrouter', 'OpenRouter', 'OpenRouter API key', 'OPENROUTER_API_KEY'],
	] as const) {
		let entries = data[kind] === undefined ? [] : Array.isArray(data[kind]) ? data[kind] : [data[kind]]
		for (let entry of entries)
			if (
				(kind !== 'anthropic' && typeof entry?.accessToken === 'string' && entry.accessToken.length > 0) ||
				(kind === 'anthropic' && typeof entry?.claudeSdk === 'string' && entry.claudeSdk.length > 0) ||
				(typeof entry?.apiKey === 'string' && entry.apiKey.length > 0)
			) {
				let labelName = entry.email || entry.claudeSdk
				names.push(`${entry.apiKey ? keyLabel : label}${labelName ? ` (${labelName})` : ''}`)
				providers.push(kind)
				stored++
			}
		if (process.env[env]) {
			names.push(`${keyLabel} (${env})`)
			providers.push(kind)
		}
	}
	let agyEntries = data.agy === undefined ? [] : Array.isArray(data.agy) ? data.agy : [data.agy]
	for (let entry of agyEntries) {
		if (entry?.keychain === true || (typeof entry?.geminiDir === 'string' && entry.geminiDir.length > 0)) {
			names.push(`Antigravity${entry.email ? ` (${entry.email})` : ''}`)
			providers.push('agy')
			stored++
		}
	}
	return { names, providers, stored }
}

function methods(): Record<string, string> {
	return {
		'Claude subscription': 'claude',
		'ChatGPT subscription': 'chatgpt',
		...(loginAgy.available() && { 'Antigravity (agy)': 'agy' }),
		'Claude API key': 'anthropic-key',
		'ChatGPT API key': 'openai-key',
		'OpenCode API key': 'opencode',
		'OpenRouter API key': 'openrouter-key',
	}
}

function loginQuestion(guide = false): Form {
	let options = Object.keys(methods())
	if (guide) options.push('Skip')
	return {
		text: chatgptLogin.local()
			? 'Select authentication method.'
			: 'Select authentication method. For ChatGPT subscription login, first turn on Enable device code sign-in at https://chatgpt.com/#settings/Security',
		fields: [{ type: 'choice', name: guide ? 'login' : 'method', options, initial: 0 }],
	}
}

const families: Record<string, string[]> = {
	anthropic: ['opus', 'sonnet', 'fable', 'haiku'],
	openai: ['astra', 'sol', 'luna', 'terra'],
	agy: ['neon', 'hydrogen'],
	'opencode-go': ['kimi', 'qwen', 'deepseek', 'glm', 'minimax'],
}

async function choices(provider: string): Promise<string[]> {
	let ids = (await models.fetchList(provider)) ?? []
	let latest = (families[provider] ?? Object.values(families).flat())
		.map((family) => modelAliases.select(family, ids))
		.filter((id): id is string => !!id)
	return (latest.length ? latest : ids).slice(0, 5)
}

async function question(providers: string[], guide = false) {
	let lists = await Promise.all([...new Set(providers)].map(choices))
	if (guide) lists.push(models.cached('ollama')?.ids.slice(0, 4) ?? [])
	let ids = lists.flat()
	if (ids.length > 8) {
		let perProvider = Math.floor(8 / lists.filter((list) => list.length).length)
		ids = lists.flatMap((list) => list.slice(0, perProvider))
	}
	let names = models.names(ids)
	let modelIds: Record<string, string> = {}
	for (let id of ids) {
		let name =
			names[id] ??
			id
				.split('/')
				.at(-1)!
				.replace(/(\d)-(?=\d)/g, '$1.')
				.replaceAll('-', ' ')
				.replace(/\b[a-z]/g, (c) => c.toUpperCase())
				.replace(/^Gpt /, 'GPT ')
		if (id.startsWith('ollama/')) name += ' (Ollama, local)'
		if (id.startsWith('openrouter/')) name += ' (OpenRouter)'
		if (Object.hasOwn(modelIds, name)) name += ` (${id})`
		modelIds[name] = id
	}
	let options = Object.keys(modelIds)
	let modelPicker = options.length ? 'Choose another model...' : 'Choose a model...'
	options.push(modelPicker)
	if (guide) options.push('Continue without a model')
	return {
		text: 'Choose a model',
		fields: [{ type: 'choice' as const, name: 'model', options, modelPicker, modelIds, initial: 0 }] as const,
	} satisfies Form
}

function nativeSearch(model: string): boolean {
	let [provider, id] = model.split('/')
	return (
		provider === 'agy' ||
		(provider === 'openai' && openai.webSearch(id!)) ||
		(provider === 'anthropic' && anthropic.webSearch(id!))
	)
}

function confirmModel(model: string, label: string): string {
	let { id } = models.selection(model)
	if (!id.startsWith('hal/')) telemetry.used(id)
	let name = label === model ? models.names([id])[id] : label
	return `Model set to ${name ? `${name} (${model})` : model}.\n\nTo change models, press Ctrl-M or type /model.`
}

export const introAccounts = { confirmModel, accounts, methods, loginQuestion, question, nativeSearch }
