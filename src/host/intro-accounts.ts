// What the intro (intro.ts) can offer: the accounts that can use a
// provider, and the models those accounts and local servers can run.
import { existsSync } from 'fs'
import type { Form } from '../common/forms.ts'
import { provider as anthropic } from './providers/anthropic.ts'
import { provider as openai } from './providers/openai.ts'
import { auth } from './auth.ts'
import { models } from './models.ts'
import { modelsDev } from './models-dev.ts'
import { paths } from './paths.ts'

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

// The claude, gpt and neon aliases' current targets a credential can use,
// by display name: label → id.
// Then local Ollama models, if the greeting's warm-up found any.
function choices(providers: string[]): Map<string, string> {
	let out = new Map<string, string>()
	for (let [alias, family] of [
		['claude', 'Claude'],
		['gpt', 'GPT'],
		['neon', 'Gemini'],
	] as const) {
		let id = models.resolve(alias).id
		if (id && providers.includes(id.split('/')[0]!))
			out.set(models.names([id])[id] ?? modelsDev.displayName(id) ?? family, id)
	}
	for (let id of models.cached('ollama')?.ids.slice(0, 4) ?? [])
		out.set(`${id.slice('ollama/'.length)} (Ollama, local)`, id)
	return out
}

function question(options: Map<string, string>): Form {
	let modelPicker = options.size ? 'Choose another model...' : 'Choose a model...'
	return {
		text: 'Which model should Hal use by default?',
		fields: [
			{
				type: 'choice',
				name: 'model',
				options: [...options.keys(), modelPicker, 'Continue without a model'],
				modelPicker,
				initial: 0,
			},
		],
	}
}

function selected(options: Map<string, string>, chosen?: string): string | undefined {
	if (!chosen) return
	if (options.has(chosen)) return options.get(chosen)
	if (chosen.includes('/')) return chosen
	return [...options.values()].find((id) =>
		id.startsWith(/^claude/i.test(chosen) ? 'anthropic/' : /^gpt/i.test(chosen) ? 'openai/' : '-'),
	)
}

function nativeSearch(model: string): boolean {
	let [provider, id] = model.split('/')
	return (
		provider === 'agy' ||
		(provider === 'openai' && openai.webSearch(id!)) ||
		(provider === 'anthropic' && anthropic.webSearch(id!))
	)
}

export const introAccounts = { accounts, choices, question, selected, nativeSearch }
