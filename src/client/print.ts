// `hal -p`: runs one user prompt in a new or existing session, then
// prints its turn's final answer on stdout. The inbox receipt names the
// turn that owns the prompt, so a queued prompt never returns the reply
// of another running turn. Works locally or against a remote host (`-r`),
// recovering from reconnect snapshots if the link drops mid-turn.
// Tasks: gw, 81y, tr.

import { literal } from '../common/literal.ts'
import { connection } from '../common/connection.ts'
import type { Delivery, Event } from '../common/protocol.ts'
import type { Snapshot } from '../common/snapshot.ts'
import { summary } from '../common/summary.ts'
import { remote } from './remote.ts'

type Job = {
	prompt: string
	// Resolved local cwd; omitted on remote runs so the host's home resolves `-d`.
	cwd?: string
	dir?: string
	model?: string
	systemPrompt?: string
	tools?: string[]
	session?: string
	keep?: true
	noUser?: true
	noTrust?: true
	delivery?: Delivery
}
type Out = { out(text: string): void; err(text: string): void }

function remoteCwd(dir: string | undefined, base: string): string {
	let root = base.replace(/\/+$/, '')
	if (!dir || dir === '~') return base
	if (dir.startsWith('~/')) return `${root}${dir.slice(1)}`
	return dir.startsWith('/') ? dir : `${root}/${dir}`
}

// begin() once connected; tabs and home may arrive asynchronously afterward.
// All requests use connection ids, preserving ordinary user provenance.
function run(job: Job, io: Out): { onEvent(event: Event): void; begin(): void; done: Promise<number> } {
	let finish!: (code: number) => void
	let done = new Promise<number>((resolve) => (finish = resolve))
	let id = '',
		session = '',
		modelId = '',
		probeId = '',
		promptId = ''
	let begun = false,
		started = false,
		settled = false,
		noUser = false
	let targets: { tabs: string[]; sessions: string[] } | undefined
	let remoteHome: string | undefined
	let text = '',
		error = ''
	let end = (code: number) => {
		if (!settled) {
			settled = true
			finish(code)
		}
	}
	let fail = (why: string, code = 1) => {
		io.err(`hal: ${why}\n`)
		end(code)
	}
	let finishTurn = (status: string, reason?: string) => {
		if (status === 'completed') {
			io.out(`${summary.answer(text).trim()}\n`)
			end(summary.asks(text) ? 3 : 0)
		} else fail(`turn ${status}${reason ? `: ${reason}` : ''}`)
	}
	let submit = () => {
		promptId = connection.nextId()
		connection.send({
			type: 'submit',
			sessionId: session,
			text: job.tools ? literal.escape(job.prompt) : job.prompt,
			id: promptId,
			interactive: false,
			delivery: job.delivery ?? 'soft-steer',
		})
	}
	let opened = () => {
		if (!job.model) return submit()
		modelId = connection.nextId()
		connection.send({ type: 'submit', sessionId: session, text: `/model ${job.model}`, id: modelId })
	}
	let target = () => {
		if (!begun || !targets || session || settled) return
		let value = job.session!
		let found = /^\d+$/.test(value)
			? targets.tabs[Number(value) - 1]
			: targets.sessions.includes(value)
				? value
				: undefined
		if (!found) return fail(`no session ${value}`, 2)
		session = found
		id = connection.nextId()
		connection.send({ type: 'open', sessionId: session, id })
	}
	// Reconnect mid-turn: recover our prompt's output or completion from the snapshot.
	let recover = (snap: Snapshot) => {
		let records = [...(snap.earlier ?? []), ...(snap.history ?? [])]
		let at = records.findLastIndex((r) => r.type === 'user' && (r.command === promptId || r.inbox?.includes(promptId)))
		if (at < 0) return
		started = true
		text = ''
		error = ''
		for (let r of records.slice(at + 1)) {
			if (r.type === 'assistant' && r.block.type === 'tool_call') text = ''
			else if (r.type === 'assistant' && r.block.type === 'text' && !r.block.naming) text += r.block.text
			else if (r.type === 'output' && r.error) error = r.text
			else if (r.type === 'turn_end') return finishTurn(r.status, r.error)
		}
		for (let b of snap.turn?.blocks ?? []) {
			if (b.type === 'tool_call') text = ''
			else if (b.type === 'text' && !b.naming) text += b.text
		}
		if (snap.state?.type === 'blocked' && snap.state.reason !== 'question') {
			if (!job.session && !job.keep) connection.send({ type: 'tab-close', sessionId: session })
			fail(error || snap.state.reason)
		}
	}
	// --no-user waits for host-mode; remote new tabs wait for remote home if cwd is not absolute.
	let launch = () => {
		if (!begun || id || settled) return
		if (job.noUser && !noUser) return
		if (job.session) return target()
		let cwd = job.cwd ?? (job.dir?.startsWith('/') ? job.dir : remoteHome ? remoteCwd(job.dir, remoteHome) : undefined)
		if (cwd === undefined) return
		id = connection.nextId()
		// -d trusts its project for this run; --no-trust overrides (task tzr).
		let trust = job.noTrust ? false : job.dir !== undefined || undefined
		connection.send({
			type: 'tab-new',
			cwd,
			interactive: false,
			autoclose: !job.keep,
			trust,
			systemPrompt: job.systemPrompt,
			tools: job.tools,
			id,
		})
	}
	let begin = () => {
		if (begun) return
		begun = true
		launch()
	}
	let onEvent = (e: Event) => {
		if (settled) return
		if (e.type === 'home') {
			remoteHome = e.path
			launch()
			return
		}
		if (e.type === 'host-mode' && job.noUser) {
			if (!e.noUser)
				return fail('--no-user: another Hal process hosts this home with USER.md; quit it or drop --no-user', 2)
			noUser = true
			launch()
			return
		}
		if (e.type === 'tabs') {
			targets = { tabs: e.tabs.map((t) => t.id), sessions: e.sessions ?? targets?.sessions ?? e.tabs.map((t) => t.id) }
			if (remoteHome === undefined) remoteHome = e.tabs[0]?.cwd ?? '/'
			launch()
			return
		}
		if (e.type === 'warning') return io.err(`hal: ${e.text}\n`)
		if (e.type === 'rejected' && e.id !== undefined && [id, modelId, probeId, promptId].includes(e.id))
			return fail(e.reason, e.id === id && job.session ? 2 : 1)
		if (e.type === 'ack' && e.id === id && e.tab && !job.session) {
			session = e.tab
			connection.send({ type: 'open', sessionId: session })
			return job.model && !job.tools ? opened() : undefined
		}
		// /model may say nothing, and its error follows its ack. The host
		// answers a later command only after that error, so the probe's
		// ack means /model succeeded.
		if (e.type === 'ack' && e.id === modelId && !probeId) {
			probeId = connection.nextId()
			return connection.send({ type: 'complete', sessionId: session, text: '', id: probeId })
		}
		if (e.type === 'ack' && e.id === probeId && !promptId) return submit()
		if (!('sessionId' in e) || e.sessionId !== session) return
		if (e.type === 'snapshot' && promptId) return recover(e.snapshot)
		if (e.type === 'snapshot' && !promptId && !modelId && (job.session || !job.model || job.tools)) {
			if (job.tools && JSON.stringify(e.snapshot.meta.tools) !== JSON.stringify(job.tools)) {
				connection.send({ type: 'tab-close', sessionId: session })
				return fail('host did not apply --tools; update and restart the host', 2)
			}
			// Without a default model a new tab is the intro, which only asks.
			if (job.session || job.model || e.snapshot.meta.model !== 'hal/intro') return opened()
			connection.send({ type: 'tab-close', sessionId: session })
			return fail('no default model yet: pass -m <model>, or run hal to choose one', 2)
		}
		if (e.type === 'output' && e.error && modelId && !promptId) {
			if (!job.session) connection.send({ type: 'tab-close', sessionId: session })
			return fail(e.text)
		}
		// Exact ids handle batching without mistaking withdrawal for delivery.
		if (
			(e.type === 'turn-start' || e.type === 'prompt') &&
			promptId &&
			(e.command === promptId || e.inbox?.includes(promptId))
		) {
			started = true
			text = ''
		} else if (!started) return
		else if (e.type === 'stream' && e.event.type === 'tool_call') text = ''
		else if (e.type === 'stream' && e.event.type === 'text' && !e.event.naming) text += e.event.text
		else if (e.type === 'output' && e.error) error = e.text
		else if (e.type === 'question') io.err(`hal: waiting for an answer in Hal: ${e.form.text}\n`)
		// A broken login blocks the turn until someone logs in; nobody will here.
		else if (e.type === 'state' && e.state.type === 'blocked' && e.state.reason !== 'question') {
			if (!job.session && !job.keep) connection.send({ type: 'tab-close', sessionId: session })
			fail(error || e.state.reason)
		} else if (e.type === 'turn-end') finishTurn(e.status, e.error)
	}
	return { onEvent, begin, done }
}

// Runs one prompt over a remote WebSocket connection, stopping the
// link on completion or if the remote host revokes the login token.
async function runRemote(
	job: Job,
	opts: { origin: string; token: string; onLogout: () => void },
	io: Out,
): Promise<number> {
	let r = print.run(job, io)
	let { promise: revoked, resolve: logout } = Promise.withResolvers<number>()
	let connected = remote.start({
		origin: opts.origin,
		token: opts.token,
		onEvent: r.onEvent,
		loggedOut: () => {
			opts.onLogout()
			io.err(`hal: ${opts.origin} logged this client out; run hal -r again to log in\n`)
			logout(1)
		},
	})
	let code = await Promise.race([revoked, connected.then(() => (r.begin(), r.done))])
	connection.stop()
	return code
}

export const print = { run, runRemote }
