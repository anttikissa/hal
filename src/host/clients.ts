// Who is connected to the host (task z8): one record per connection,
// kept in memory only. A connection that goes away stays listed as gone
// for 24 hours (its record keeps what it followed), unless the same
// client, by pid or by address and user agent, joins again.
// /clients draws them (src/host/commands/clients.ts).

import { hostname } from 'os'
import type { HistoryRecord } from '../common/replay.ts'
import { liveFiles } from './live-file.ts'
import { scheduler } from './scheduler.ts'
import { serverLog } from './server-log.ts'
import { sessions } from './sessions.ts'

export type Kind = 'own' | 'peer' | 'remote' | 'web'
export type ClientInfo = { kind: Kind; address?: string; userAgent?: string }
// `open`: the sessions the connection follows, live; `followed`: what
// it followed when it left.
// `timezone`: the IANA zone the client reported on connecting (task wq),
// never logged. A sender's zone is also saved in its session (meta.timezone).
export type ClientRecord = ClientInfo & {
	connectedAt: number
	lastAt: number
	open: Set<string>
	pid?: number
	version?: string
	newCode?: true
	goneAt?: number
	followed?: string[]
	timezone?: string
	screen?: { cols: number; rows: number; term?: string }
	hostname?: string
}

const goneMs = 24 * 60 * 60 * 1000

function join(open: Set<string>, info: ClientInfo = { kind: 'own' }): ClientRecord {
	let rec: ClientRecord = { ...info, connectedAt: Date.now(), lastAt: Date.now(), open }
	if (info.kind === 'own') rec.pid = process.pid
	// The same browser or remote terminal coming back replaces its gone entry.
	for (let old of clients.state.records)
		if (
			old.goneAt !== undefined &&
			info.kind !== 'own' &&
			info.kind !== 'peer' &&
			old.kind === info.kind &&
			old.address === info.address &&
			old.userAgent === info.userAgent
		)
			clients.state.records.delete(old)
	clients.state.records.add(rec)
	return rec
}

// A terminal says which code it runs (the `hello` command); a peer also
// names its pid. A remote terminal's pid is another machine's, so the
// host keeps only its version.
function hello(rec: ClientRecord, pid: number, version?: string, newCode?: true): Record<string, never> {
	if (rec.kind !== 'peer' && rec.kind !== 'remote') return {}
	if (version) rec.version = version
	if (newCode) rec.newCode = newCode
	if (rec.kind === 'remote') return {}
	rec.pid = pid
	for (let old of clients.state.records)
		if (old.goneAt !== undefined && old.kind === 'peer' && old.pid === pid) clients.state.records.delete(old)
	serverLog.hello(rec)
	return {}
}

// A terminal client reports its size, terminal and hostname (validated
// by the protocol).
function screen(
	rec: ClientRecord,
	s: { cols: number; rows: number; term?: string; hostname?: string },
): Record<string, never> {
	rec.screen = { cols: s.cols, rows: s.rows, ...(s.term ? { term: s.term } : {}) }
	if (s.hostname) rec.hostname = s.hostname
	return {}
}

// A zone a client reports is untrusted: a bounded name Intl knows, not a
// numeric offset, else ignored.
function zone(value: unknown): string | undefined {
	if (typeof value !== 'string' || !value || value.length > 64 || /^[+-]|\d:?\d\d$/.test(value)) return undefined
	try {
		new Intl.DateTimeFormat('en', { timeZone: value })
		return value
	} catch {
		return undefined
	}
}

// What a command tells about its client: the zone of its handshake, or
// that it gave a session input, which makes it that session's voice.
function input(rec: ClientRecord, c: { type: string; sessionId?: string; timezone?: unknown }): void {
	if (c.type === 'tab-start' || c.type === 'tab-resume') {
		let tz = clients.zone(c.timezone)
		if (tz) rec.timezone = tz
		else delete rec.timezone
	}
	if ((c.type === 'submit' || c.type === 'answer') && c.sessionId) {
		clients.state.senders.set(c.sessionId, rec)
		let meta = sessions.state.open.get(c.sessionId)
		if (meta && rec.timezone && meta.timezone !== rec.timezone) {
			meta.timezone = rec.timezone
			liveFiles.save(meta)
		}
	}
}

// The zone of the client that last gave session `id` input, else of a
// connected one following it, else the zone its last sender saved, which
// outlives a host restart.
function timezone(id: string): string | undefined {
	let sender = clients.state.senders.get(id)?.timezone
	if (sender) return sender
	for (let rec of clients.state.records)
		if (rec.goneAt === undefined && rec.open.has(id) && rec.timezone) return rec.timezone
	return clients.zone(sessions.state.open.get(id)?.timezone)
}

function sessionTimezone(id: string): string | undefined {
	return scheduler.owned(id)?.timezone ?? clients.timezone(id)
}

// Persists the active session timezone on records whose replay output
// formats timestamps, so later client switches never rewrite old headers.
function stamp(id: string, record: HistoryRecord): void {
	if (record.timezone !== undefined) return
	if (
		(record.type === 'user' && record.blocks.length > 0) ||
		(record.type === 'assistant' && record.block.type === 'tool_call') ||
		(record.type === 'notice' && !record.rendered) ||
		record.type === 'continue'
	) {
		let tz = clients.sessionTimezone(id)
		if (tz) record.timezone = tz
	}
}

function touch(rec: ClientRecord): void {
	rec.lastAt = Date.now()
}

function leave(rec: ClientRecord): void {
	rec.goneAt = Date.now()
	rec.followed = [...rec.open]
}

// The connection's kind and address from a WebSocket upgrade: a remote
// terminal names itself in its user agent. Behind a local proxy (the
// connection comes from loopback) the address is the first
// X-Forwarded-For entry; from anywhere else that header could be forged.
function fromRequest(req: Request, ip?: string): ClientInfo {
	let userAgent = req.headers.get('user-agent') ?? undefined
	let direct = ip?.replace(/^::ffff:/, '')
	let proxied = !direct || direct === '127.0.0.1' || direct === '::1'
	let address = (proxied && req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()) || direct
	let info: ClientInfo = { kind: userAgent?.startsWith('hal-terminal') ? 'remote' : 'web' }
	if (address) info.address = address
	if (userAgent) info.userAgent = userAgent
	return info
}

// "Safari on iPhone": the browser and system in a few words.
function shortAgent(ua: string | undefined): string {
	if (!ua) return 'browser'
	let browsers: [RegExp, string][] = [
		[/Edg\//, 'Edge'],
		[/OPR\//, 'Opera'],
		[/Firefox\/|FxiOS/, 'Firefox'],
		[/Chrome\/|CriOS/, 'Chrome'],
		[/Safari\//, 'Safari'],
	]
	let systems: [RegExp, string][] = [
		[/iPhone/, 'iPhone'],
		[/iPad/, 'iPad'],
		[/Android/, 'Android'],
		[/Macintosh/, 'Mac'],
		[/Windows/, 'Windows'],
		[/Linux/, 'Linux'],
	]
	let browser = browsers.find(([re]) => re.test(ua))?.[1]
	let system = systems.find(([re]) => re.test(ua))?.[1]
	return browser && system ? `${browser} on ${system}` : (browser ?? system ?? 'browser')
}

function span(ms: number): string {
	let s = Math.floor(ms / 1000)
	if (s < 60) return `${s} s`
	if (s < 3600) return `${Math.floor(s / 60)} min`
	if (s < 86400) return `${Math.floor(s / 3600)} h`
	return `${Math.floor(s / 86400)} d`
}

function ago(ms: number): string {
	return ms < 60_000 ? 'now' : `${span(ms)} ago`
}

// A process's terminal, "ttys003"; undefined without one.
function tty(pid: number): string | undefined {
	let out = Bun.spawnSync(['ps', '-o', 'tty=', '-p', String(pid)])
		.stdout.toString()
		.trim()
	return out && !out.startsWith('?') ? out : undefined
}

function follows(ids: Iterable<string>): string {
	let list = [...ids]
	return list.length === 1 ? `follows ${list[0]}` : `follows ${list.length} tabs`
}

// The diagram: the host and its live peers on one line, everyone else
// (remote terminals, browsers, anything gone) below it.
function draw(): string {
	let now = Date.now()
	for (let rec of clients.state.records)
		if (rec.goneAt !== undefined && now - rec.goneAt > goneMs) clients.state.records.delete(rec)
	let all = [...clients.state.records].filter((r) => r.kind !== 'own')
	let peers = all.filter((r) => r.kind === 'peer' && r.goneAt === undefined)
	let rest = all.filter((r) => !peers.includes(r)).sort((a, b) => a.connectedAt - b.connectedAt)
	let top = [
		`host ${process.pid} ${hostname()} (up ${span(process.uptime() * 1000)})`,
		...peers.map((p) =>
			['peer', p.pid, p.pid === undefined ? undefined : clients.tty(p.pid)].filter((x) => x !== undefined).join(' '),
		),
	]
	let rows = rest.map((r) => {
		let who =
			r.kind === 'peer'
				? ['peer', r.pid, r.pid === undefined ? undefined : clients.tty(r.pid), r.version]
				: r.kind === 'remote'
					? ['remote terminal', r.hostname, r.address, r.version]
					: ['web', r.address, clients.shortAgent(r.userAgent)]
		let seen = ago(now - r.lastAt) + (r.goneAt === undefined ? '' : ' (gone)')
		return [
			who.filter((x) => x !== undefined).join(' '),
			follows(r.goneAt === undefined ? r.open : (r.followed ?? [])),
			seen,
		]
	})
	let width = [0, 1].map((i) => Math.max(0, ...rows.map((row) => row[i]!.length)))
	let lines = [top.join('  <->  ')]
	if (rows.length) lines.push('    │')
	rows.forEach((row, i) =>
		lines.push(
			`    ${i === rows.length - 1 ? '└' : '├'}── ${row[0]!.padEnd(width[0]!)}   ${row[1]!.padEnd(width[1]!)}   ${row[2]}`,
		),
	)
	return lines.join('\n')
}

function reset(): void {
	clients.state.records.clear()
	clients.state.senders.clear()
}

export const clients = {
	state: { records: new Set<ClientRecord>(), senders: new Map<string, ClientRecord>() },
	join,
	hello,
	screen,
	zone,
	input,
	timezone,
	sessionTimezone,
	stamp,
	touch,
	leave,
	fromRequest,
	shortAgent,
	tty,
	draw,
	reset,
}
