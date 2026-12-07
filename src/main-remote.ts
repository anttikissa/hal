// Wires remote CLI modes (`hal -r` and `hal -r -p`) to secrets/remote.ason
// and the remote WebSocket client, keeping main.ts focused on local startup.
// Tasks: tr, gw.

import { join } from 'path'
import { app } from './client/app.ts'
import { appView } from './client/app-view.ts'
import type { Args } from './client/args.ts'
import { linkState } from './client/link-state.ts'
import { print } from './client/print.ts'
import { remote as remoteClient, type Saved } from './client/remote.ts'
import { terminal } from './client/terminal.ts'
import { liveFiles } from './host/live-file.ts'
import { paths } from './host/paths.ts'
import { pluginReports } from './host/plugin-reports.ts'
import { pluginSyncClient } from './host/plugin-sync-client.ts'
import { pluginSyncReview } from './host/plugin-sync-review.ts'
import { secrets } from './host/secrets.ts'
import { main } from './main.ts'

async function signIn(
	typed: string | undefined,
	interactive: boolean,
): Promise<{ saved: Saved; origin: string; token: string }> {
	paths.init()
	secrets.migrate(['state/remote.ason'])
	let saved = secrets.file<Saved>(join(paths.secretsDir(), 'remote.ason'), { last: '', tokens: {} }, { watch: false })
	try {
		let { origin, token } = await remoteClient.signIn(
			typed,
			saved,
			interactive ? (q) => prompt(q) : undefined,
			(text) => process.stderr.write(text),
		)
		liveFiles.save(saved)
		return { saved, origin, token }
	} catch (e: any) {
		process.stderr.write(`hal: ${e?.message ?? e}\n`)
		process.exit(1)
	}
}

function forget(saved: Saved, origin: string): void {
	let { [origin]: _, ...rest } = saved.tokens
	saved.tokens = rest
	liveFiles.save(saved)
}

// `./run -r [host]` (task tr): the terminal follows a remote host over
// its web endpoint, logging in with a one-time code the first time; the
// host and its token are kept in secrets/remote.ason (0600).
async function runTerminal(typed: string | undefined): Promise<void> {
	let { saved, origin, token } = await mainRemote.signIn(typed, true)
	process.stderr.write(`Connecting to ${origin}…\n`)
	main.initTerminal(origin)
	// This process runs this home's plugins: their notices show here, and
	// portable ones are compared with the host's (tasks zh7, b81).
	pluginReports.deliver = (event) => main.onEvent(event)
	pluginSyncReview.start(new URL(origin).host, (text) => ((appView.state.plugins = text), app.show()))
	main.trackVersion()
	void remoteClient.start({
		origin,
		token,
		onEvent: (event) => pluginSyncClient.event(event) || main.onEvent(event),
		onState: (state) => (linkState.onState(state), pluginSyncClient.link(state)),
		// Revoked: forget the token and say how to log in again.
		loggedOut: () => {
			mainRemote.forget(saved, origin)
			terminal.leave()
			process.stderr.write(`hal: ${origin} logged this terminal out; run ./run -r again to log in\n`)
			terminal.state.io!.exit(1)
		},
	})
}

// `hal -r [host] -p <prompt>`: runs one prompt against a remote host
// using its saved login token (or prompting if stdin is a terminal).
async function runPrint(job: Extract<Args, { kind: 'print' }>): Promise<number> {
	let io = { out: (t: string) => process.stdout.write(t), err: (t: string) => process.stderr.write(t) }
	let { saved, origin, token } = await mainRemote.signIn(job.remote || undefined, Boolean(process.stdin.isTTY))
	return print.runRemote(job, { origin, token, onLogout: () => mainRemote.forget(saved, origin) }, io)
}

export const mainRemote = { signIn, forget, runTerminal, runPrint }
