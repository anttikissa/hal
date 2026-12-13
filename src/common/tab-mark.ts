// The one mark after a tab's number, the same in every client: the
// terminal's tab bar colors it, the web's tab strip styles it by
// kind. From the session state (tasks/j1/states.md) and whether the
// tab wants attention (its turn ended, failed or asked since a client
// showed it), plus durable question metadata (task kx2) and finished
// recency (task 0sa).

import type { Oklch } from './oklch.ts'
import type { Tab } from './protocol.ts'

export type MarkKind =
	| 'asking'
	| 'approval'
	| 'blocked'
	| 'retrying'
	| 'working'
	| 'jobs'
	| 'failed'
	| 'paused'
	| 'done'

export type DoneZone = 'fresh' | 'mid' | 'old'

export type DoneProfile = {
	zone: DoneZone
	dot: Oklch
	text: Oklch
	size: number
	ripple: boolean
	peak: number
	dur: number
}

// `jobs`: background commands run too; a working mark then alternates
// with the jobs color every other blink.
// `ageMs`: elapsed ms since completion, question, or failure when known.
export type Mark = { glyph: string; kind: MarkKind; blinks: boolean; label: string; jobs?: true; ageMs?: number }

// Continuous saturated-green recency curve for finished tabs:
// - < 1h: bright phosphor green, full size, steady dot + expanding ripple on web
// - 1h–4h: steady medium-bright green, no motion
// - 4h–2d+: smoothly smaller and darker saturated green (never gray; >=3.3:1 dot, >=5.1:1 text)
function doneProfile(ageMs: number | undefined, base?: Oklch): DoneProfile {
	let h = base?.[2] ?? 145.5
	if (ageMs === undefined) {
		let c: Oklch = [0.75, 0.172, h]
		return { zone: 'mid', dot: c, text: c, size: 7.5, ripple: false, peak: 0, dur: 0 }
	}
	let m = Math.max(0, ageMs / 60_000)
	if (m < 60) {
		let u = m / 60
		let l = 0.87 - u * 0.045
		let c = 0.185 - u * 0.008
		let color: Oklch = [l, c, h]
		return {
			zone: 'fresh',
			dot: color,
			text: color,
			size: Number((9.0 - u * 0.8).toFixed(2)),
			ripple: true,
			peak: Number((0.95 - u * 0.35).toFixed(2)),
			dur: Number((1.55 + u * 0.85).toFixed(2)),
		}
	}
	if (m < 240) {
		let v = (m - 60) / 180
		let l = 0.75 - v * 0.05
		let c = 0.172 - v * 0.005
		let color: Oklch = [l, c, h]
		return {
			zone: 'mid',
			dot: color,
			text: color,
			size: Number((7.5 - v * 0.6).toFixed(2)),
			ripple: false,
			peak: 0,
			dur: 0,
		}
	}
	let w = Math.min(1, Math.log(m / 240) / Math.log(2880 / 240))
	return {
		zone: 'old',
		dot: [0.64 - w * 0.15, 0.164 - w * 0.012, h],
		text: [0.65 - w * 0.06, 0.162 - w * 0.012, h],
		size: Number((6.2 - w * 1.8).toFixed(2)),
		ripple: false,
		peak: 0,
		dur: 0,
	}
}

function ageText(ms: number | undefined): string {
	if (ms === undefined) return ''
	let m = Math.max(0, ms / 60_000)
	if (m < 1) return 'now'
	if (m < 60) return `${Math.round(m)}m`
	if (m < 1440) return `${Math.round(m / 60)}h`
	return `${Math.round(m / 1440)}d`
}

function longAgeText(ms: number | undefined): string {
	if (ms === undefined) return ''
	let m = Math.max(0, ms / 60_000)
	if (m < 1) return 'just now'
	if (m < 60) return `${Math.round(m)}m ago`
	if (m < 1440) return `${Math.round(m / 60)}h ago`
	let d = Math.round(m / 1440)
	return d === 1 ? 'yesterday' : `${d}d ago`
}

function retryMinutes(tab: Tab, now = Date.now()): number | undefined {
	if (tab.state.type !== 'retrying' || !tab.state.at) return undefined
	let target = Date.parse(tab.state.at)
	if (!Number.isFinite(target)) return undefined
	return Math.max(1, Math.ceil((target - now) / 60_000))
}

function mark(tab: Tab, now = Date.now()): Mark | undefined {
	let s = tab.state
	let ageMs = tab.attentionAt === undefined ? undefined : Math.max(0, now - tab.attentionAt)
	let age = ageMs === undefined ? {} : { ageMs }
	if (s.type === 'error') return { glyph: '×', kind: 'failed', blinks: false, label: 'failed', ...age }
	if (s.type === 'paused') return { glyph: 'Ⅱ', kind: 'paused', blinks: false, label: 'paused' }
	if (tab.question === 'approval')
		return { glyph: '!', kind: 'approval', blinks: false, label: 'waiting for approval', ...age }
	if (s.type === 'blocked')
		return s.reason === 'question'
			? { glyph: '?', kind: 'asking', blinks: false, label: 'waiting for an answer', ...age }
			: { glyph: '!', kind: 'blocked', blinks: false, label: s.reason, ...age }
	if (s.type === 'running' && tab.jobs)
		return { glyph: '▪', kind: 'working', blinks: true, label: 'working, background jobs running', jobs: true }
	if (s.type === 'running') return { glyph: '▪', kind: 'working', blinks: true, label: 'working' }
	if (s.type === 'retrying') return { glyph: '◷', kind: 'retrying', blinks: true, label: 'waiting to retry' }
	if (tab.question === 'ordinary')
		return { glyph: '?', kind: 'asking', blinks: false, label: 'waiting for an answer', ...age }
	// Idle: its last turn finished and nobody has looked yet.
	if (tab.attention) return { glyph: '✓', kind: 'done', blinks: false, label: 'finished, not seen', ...age }
	if (tab.jobs) return { glyph: '▪', kind: 'jobs', blinks: true, label: 'background jobs running' }
	return undefined
}

export const tabMark = { mark, doneProfile, ageText, longAgeText, retryMinutes }
