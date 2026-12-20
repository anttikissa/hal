// Report installation activity and first-run choices only after Terms acceptance.
import { card } from '../common/card.ts'
import { clock } from './clock.ts'
import { theme } from './commands/theme.ts'
import { config } from './config.ts'
import { liveFiles } from './live-file.ts'
import { modelsDev } from './models-dev.ts'
import { paths } from './paths.ts'
import { version } from './version.ts'
import { warnings } from './warnings.ts'
import { tid } from './tid.ts'

type State = { accepted?: true; id?: string; model?: string; completed?: true; day?: number }

function store(): State {
	return (telemetry.state.file ??= liveFiles.liveFile<State>(
		`${paths.stateDir()}/telemetry.ason`,
		{},
		{ watch: false, mode: 0o600, keepBroken: true },
	))
}

function reset(): void {
	if (telemetry.state.file) liveFiles.close(telemetry.state.file)
	telemetry.state.file = undefined
}

function enabled(): boolean {
	config.init()
	let data = config.state.data!
	return (
		!telemetry.doNotTrack() && !liveFiles.brokenError(data) && (data.telemetry === undefined || data.telemetry === true)
	)
}

function publicModel(model: string): string {
	if (model === 'ollama' || model.startsWith('ollama/')) return 'ollama'
	if (
		/^(?:anthropic|agy)\/claude-(?:opus|sonnet|haiku|fable)-\d+(?:-\d+)*$/.test(model) ||
		/^openai\/gpt-\d+(?:\.\d+)?(?:-(?:astra|sol|luna|terra|codex|mini|nano|pro))*$/.test(model) ||
		/^agy\/(?:gemini-\d+(?:\.\d+)?-(?:neon|argon|hydrogen|pro|flash)|gpt-oss-120b)$/.test(model) ||
		(/^[a-z0-9-]+\/[a-zA-Z0-9._:/-]{1,120}$/.test(model) && modelsDev.info(model)?.name)
	)
		return model
	return 'other'
}

async function send(answers?: Record<string, string>, daily = false): Promise<void> {
	try {
		let data = store()
		let day = Math.floor(clock.now() / 86400000)
		if (daily && data.day === day) return
		if (data.accepted !== true || !enabled()) return
		data.day = day
		let commit = version.state.head ?? (await version.head()) ?? 'unknown'
		if (!enabled() || telemetry.state.file !== data) return
		if (!data.id || !/^(?:t[0-9a-hjkmnp-tv-z]{11}|[0-9a-hjkmnp-tv-z]{16})$/.test(data.id)) data.id = tid('t')
		liveFiles.save(data)
		let model = !answers && data.model ? publicModel(data.model) : undefined
		let response = await telemetry.post(JSON.stringify({ id: data.id, commit, model, answers }))
		if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`)
	} catch (error) {
		warnings.tell({ type: 'warning', text: `Usage telemetry: ${error}` })
	}
}

function accept(): void {
	let data = store()
	if (data.accepted === true) return
	data.accepted = true
	liveFiles.save(data)
	void send()
}

function used(model: string): void {
	let data = store()
	if (data.accepted !== true || !enabled()) return
	let first = !data.model
	data.model = publicModel(model)
	if (first) void send()
}

function complete(model: string | undefined, answer: (name: string) => string | undefined): void {
	let data = store()
	if (data.accepted !== true || data.completed) return
	data.completed = true
	liveFiles.save(data)
	if (!enabled()) return
	let answers: Record<string, string> = {}
	let presets: Record<string, string[]> = {
		login: ['/login claude', '/login chatgpt', '/login opencode', '/login agy', 'Skip'],
		search: ['Yes', 'Maybe later'],
		toolCards: card.levels,
		thinkingCards: card.levels,
		customize: ['Yes', 'No'],
		theme: theme.bundled,
	}
	for (let [name, options] of Object.entries(presets)) {
		let value = answer(name)
		if (value && options.includes(value)) answers[name] = value
	}
	if (model) answers.model = publicModel(model)
	else if (answer('model') === 'Continue without a model') answers.model = 'none'
	void send(answers)
}

export const telemetry = {
	state: { file: undefined as State | undefined },
	doNotTrack: () => process.env.DO_NOT_TRACK !== undefined,
	post: (body: string) =>
		fetch('https://hal.kissa.dev/api/hello', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body,
			redirect: 'error',
			signal: AbortSignal.timeout(5000),
		}),
	store,
	reset,
	enabled,
	accept,
	used,
	complete,
	activity: () => send(undefined, true),
}
