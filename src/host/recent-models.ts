// Remembers which models the user works with, so the web picker can offer
// them as buttons: state/recent-models.ason keeps the days each model
// line was prompted on. A line is an id without its version numbers, so a
// new version takes over its predecessor's button and rank at first use.
// Task: 7x1.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { ason } from '../common/ason.ts'
import { clock } from './clock.ts'
import { paths } from './paths.ts'

// `model`: the line's last used model. `days`: numbers of the local days
// it was used on, oldest first.
type Lines = Record<string, { model: string; days: number[] }>

const KEEP_DAYS = 30
const HALF_LIFE_DAYS = 7
const COUNT = 6

function file(): string {
	return `${paths.stateDir()}/recent-models.ason`
}

function load(): Lines {
	return existsSync(recentModels.file()) ? (ason.parse(readFileSync(recentModels.file(), 'utf8')) as Lines) : {}
}

function line(model: string): string {
	return model.replace(/\d+(?:[.-]\d+)*/g, '#')
}

function day(ms: number): number {
	return Math.floor((ms - new Date(ms).getTimezoneOffset() * 60_000) / 86_400_000)
}

// The user prompted `model`. Writes only when that changes the file.
function used(model: string): void {
	let lines = recentModels.load()
	let today = day(clock.now())
	let old = lines[line(model)]
	if (old?.model === model && old.days.at(-1) === today) return
	lines[line(model)] = { model, days: [...(old?.days ?? []).filter((d) => d !== today), today] }
	for (let [key, l] of Object.entries(lines)) {
		l.days = l.days.filter((d) => d > today - KEEP_DAYS)
		if (!l.days.length) delete lines[key]
	}
	writeFileSync(`${recentModels.file()}.tmp`, ason.stringify(lines))
	renameSync(`${recentModels.file()}.tmp`, recentModels.file())
}

// The models to offer among `usable`, best first: days count, prompts do
// not, and a day's weight halves each week. One day of use is a trial.
function list(usable: string[]): string[] {
	let today = day(clock.now())
	let offered = new Set(usable)
	return Object.values(recentModels.load())
		.map(({ model, days }) => ({ model, days: days.filter((d) => d > today - KEEP_DAYS) }))
		.filter(({ model, days }) => days.length > 1 && offered.has(model))
		.map(({ model, days }) => ({ model, score: days.reduce((sum, d) => sum + 2 ** ((d - today) / HALF_LIFE_DAYS), 0) }))
		.sort((a, b) => b.score - a.score)
		.slice(0, COUNT)
		.map(({ model }) => model)
}

export const recentModels = { file, load, used, list }
