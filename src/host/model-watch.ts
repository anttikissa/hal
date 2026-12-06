// Tells the user when his providers gain models on models.dev, or lose a
// model active in an open tab or set as the default, without a schedule
// job: twice a day at a time each install picks at random, so a million
// Hals do not hit models.dev at once (task jst).

import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { ason } from '../common/ason.ts'
import { settings } from '../common/settings.ts'
import { clock } from './clock.ts'
import { diag } from './diag.ts'
import { models } from './models.ts'
import { modelsDev } from './models-dev.ts'
import { paths } from './paths.ts'
import { provider } from './provider.ts'
import { sessions } from './sessions.ts'
import { tabs } from './tabs.ts'
import { warnings } from './warnings.ts'

type Saved = { offsetMs: number; models: Record<string, string[]> }

function file(): string {
	return `${paths.stateDir()}/model-watch.ason`
}

// The saved state; the first read picks this install's check time.
function load(): Saved {
	try {
		return ason.parse(readFileSync(modelWatch.file(), 'utf8')) as Saved
	} catch (e: any) {
		if (e?.code !== 'ENOENT') throw e
		let saved = { offsetMs: Math.floor(Math.random() * modelWatch.periodMs), models: {} }
		modelWatch.save(saved)
		return saved
	}
}

function save(saved: Saved): void {
	writeFileSync(`${modelWatch.file()}.tmp`, ason.stringify(saved))
	renameSync(`${modelWatch.file()}.tmp`, modelWatch.file())
}

// Models currently in use: the default model and every open tab's model.
function active(): Set<string> {
	let ids = new Set<string>()
	try {
		ids.add(models.selection(settings.model()).id)
	} catch {
		ids.add(settings.model())
	}
	let open: string[] = []
	try {
		open = tabs.state.file?.open ?? (existsSync(`${paths.stateDir()}/tabs.ason`) ? tabs.file().open : [])
	} catch {}
	for (let id of open) {
		try {
			ids.add(sessions.open(id).model)
		} catch {}
	}
	return ids
}

// Compares the cached catalog with the last check and reports changes:
// every added model, and removed models only when active (an open tab or
// the default model). Returns the removed ids reported. A provider seen
// for the first time is only saved.
function check(inUse?: Iterable<string>): string[] {
	if (!Object.keys(modelsDev.catalog()).length) return []
	let saved = modelWatch.load()
	let used = inUse ? new Set(inUse) : modelWatch.active()
	let added: string[] = []
	let removed: string[] = []
	let byProvider: Record<string, string[]> = {}
	for (let [name, p] of Object.entries(provider.state.providers)) {
		if (!(p.available?.() ?? true)) continue
		let now = modelsDev.ids(name).sort()
		byProvider[name] = now
		let old = saved.models[name]
		if (!old) continue
		added.push(...now.filter((id) => !old.includes(id)).map((id) => `${name}/${id}`))
		removed.push(
			...old
				.filter((id) => !now.includes(id))
				.map((id) => `${name}/${id}`)
				.filter((id) => used.has(id)),
		)
	}
	modelWatch.save({ offsetMs: saved.offsetMs, models: byProvider })
	let parts = [added.length && `new ${added.join(', ')}`, removed.length && `removed ${removed.join(', ')}`]
	let text = parts.filter(Boolean).join('; ')
	if (text) warnings.tell({ type: 'warning', text: `models.dev: ${text}` })
	return removed
}

// The first check time after `now`: offsetMs past each 12-hour mark.
function next(now: number): number {
	let { offsetMs } = modelWatch.load()
	let p = modelWatch.periodMs
	return now - ((((now - offsetMs) % p) + p) % p) + p
}

// Runs for the host's life. A Hal that was off at a check time checks at
// start (main.refreshModels), so no check is lost.
async function run(): Promise<void> {
	for (;;) {
		let at = modelWatch.next(clock.now())
		while (clock.now() < at) await clock.until(at)
		if (!settings.modelWatch()) continue
		try {
			await modelsDev.refresh([], true)
			modelWatch.check()
		} catch (e: any) {
			diag.log(`model watch: ${e?.message ?? e}`)
		}
	}
}

export const modelWatch = { periodMs: 12 * 3600_000, file, load, save, active, check, next, run }
