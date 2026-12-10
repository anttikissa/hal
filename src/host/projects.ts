// Project colors (task 22): each tab's cwd is its project. Assigns the
// color index (colors.project) the tab bar and status row show, only
// while open tabs span two or more projects.

import { basename } from 'path'
import { colors } from '../common/colors.ts'
import type { Tab } from '../common/protocol.ts'
import { paths } from './paths.ts'

// Hal's own color in the project palette (p3: amber).
const HAL_COLOR = 3

function projectName(cwd: string): string {
	return basename(cwd).replace(/^\.+/, '').toLowerCase()
}

function isHal(cwd: string): boolean {
	return projectName(cwd) === 'hal' || cwd.replace(/\/+$/, '') === paths.repoRoot()
}

// A project's preferred color: Hal always takes amber (color 3); every
// other project uses FNV-1a of its name, so dotted and plain names prefer
// the same color on every machine.
function preferred(cwd: string, size: number): number {
	if (isHal(cwd)) return HAL_COLOR % size
	let h = 0x811c9dc5
	for (let c of projectName(cwd)) h = Math.imul(h ^ c.codePointAt(0)!, 16777619) >>> 0
	return h % size
}

// The free color farthest (around the palette) from those in use, ties
// nearest the preference; the preference when none is free.
function pick(want: number, used: Set<number>, size: number): number {
	if (!used.has(want)) return want
	let around = (a: number, b: number) => Math.min((a - b + size) % size, (b - a + size) % size)
	let best = want
	let score = [-1, 0]
	for (let i = 0; i < size; i++) {
		if (used.has(i)) continue
		let s = [Math.min(...[...used].map((u) => around(i, u))), -around(i, want)]
		if (s[0]! < score[0]! || (s[0] === score[0] && s[1]! <= score[1]!)) continue
		best = i
		score = s
	}
	return best
}

// Sets tab.color on every tab when they span two or more projects. A
// project keeps its color while it has open tabs; Hal is always pinned
// to amber (color 3) so collisions never bump it.
function paint(list: Tab[]): void {
	let size = Object.keys(colors.project()).length
	let open = new Set(list.map((t) => t.cwd))
	let assigned = projects.state.assigned
	for (let r of assigned.keys()) if (!open.has(r)) assigned.delete(r)
	for (let r of open) if (isHal(r)) assigned.set(r, HAL_COLOR % size)
	for (let r of open) if (!assigned.has(r)) assigned.set(r, pick(preferred(r, size), new Set(assigned.values()), size))
	if (open.size < 2) return
	for (let t of list) t.color = assigned.get(t.cwd)!
}

export const projects = {
	state: { assigned: new Map<string, number>() },
	preferred,
	pick,
	paint,
}
