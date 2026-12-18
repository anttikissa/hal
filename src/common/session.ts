// Session metadata as stored in sessions/<id>/session.ason. Browser-safe
// shape only; the host owns reading and writing it.
// Tasks: gj, p87, hyt.
import type { Kind, Verbosity } from './card.ts'

export interface SessionMeta {
	id: string
	// Working directory and provider/model id for the next turn.
	cwd: string
	// The directory the last /cd left, for /cd -.
	previousCwd?: string
	model: string
	// Explicit request override; omitted uses provider policy.
	effort?: string
	// IANA zone of the client that last gave input (task wq).
	timezone?: string
	// ISO timestamp.
	createdAt: string
	startingState?: { cwd: string; model: string; autoclose: boolean }
	// History offset of the last rebase whose settings this holds.
	settledRebase?: number
	// Last tab closure, retained after reopening.
	closedAt?: string
	name?: string
	nameOwner?: 'auto' | 'manual'
	nameVersion?: number
	nameTurns?: number
	// Close after a successful final turn once no work remains (task p87).
	autoclose?: boolean
	interactive?: boolean
	// hal -p's trust override, from tab-new's trust (task tzr): the project
	// root -d trusts, or false for --no-trust. Never in project-trust.ason.
	projectTrust?: string | false
	parent?: string
	parentCall?: number
	forkedFrom?: string
	// Spawn kinds differ in their initial autoclose value; interactive is the user's.
	spawn?: SpawnKind
	// Spawn slots left; omitted uses the configured allowance.
	slots?: number
	// SPAWN's restrictions (task 0rc): lowercase tool names this session
	// may call (omitted: all) and the template replacing SYSTEM.md.
	tools?: string[]
	maxTokens?: number
	systemPrompt?: string
	// Ids of background bash commands still running (task v0).
	background?: string[]
	// How kinds of blocks start, over the client's settings (task hyt).
	blocks?: Partial<Record<Kind, Verbosity>>
	// History files after history.asonl, oldest first; the last is the one
	// written (task e4z).
	generations?: Generation[]
	historyRevision?: number
	settledRebaseFile?: string
}

// `replaces`: the file this one supersedes. `continues`: where the
// readable conversation before this file ends, in this session or
// `session`. `next`: record numbers below it were given out already.
export type Generation = {
	file: string
	reason: 'rebase' | 'undo' | 'clear' | 'compact' | 'fork' | 'migrate'
	replaces?: string
	continues?: { session?: string; file: string; end: number }
	next: number
	ts: string
}

export type SpawnKind = 'subagent' | 'subagent-leave-open' | 'interactive'

// Whether `s` is shaped like a session id ("<n>-<abc>", as the host
// makes them): the web address /<id> names a tab only then.
function isId(s: string): boolean {
	return /^\d+-[a-z]{3}$/.test(s)
}

export const session = { isId }
