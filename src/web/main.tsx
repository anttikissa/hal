import { scroll } from './scroll.ts'
/// <reference lib="dom" />
// The browser client's entry point: host/web.ts bundles this file (and
// what it imports) into index.html. Runs in the browser only;
// importing it elsewhere does nothing.

import { render } from '@solidjs/web'
import { settings } from '../common/settings.ts'
import { sendKeys } from '../common/send-keys.ts'
import { connection } from '../common/connection.ts'
import { createStore, Errored, reconcile } from 'solid-js'
import { subscriptions, type SubscriptionData } from '../common/subscriptions.ts'
import { app } from './app.ts'
import { crash } from './crash.ts'
import { diagnostics } from './diagnostics.ts'
import { composerDebug } from './composer-debug.ts'
import { memory } from './memory.ts'
import { day } from './day.ts'
import { editor } from './editor.ts'
import { App } from './components/App.tsx'

// The host's settings (config.ason) are read before the first render.
if (typeof document !== 'undefined') {
	crash.init()
	editor.installUndoReset()
	let [usage, setUsage] = createStore<SubscriptionData>({})
	subscriptions.install(usage, (accounts, replace) =>
		setUsage((draft) => {
			if (replace) reconcile(accounts)(draft)
			else
				for (let [key, windows] of Object.entries(accounts)) {
					if (draft[key]) reconcile(windows)(draft[key])
					else draft[key] = windows
				}
		}),
	)
	settings.load(document.getElementById('settings')?.textContent)
	day.install()
	sendKeys.load(document.getElementById('send-keys')?.textContent)
	// Off unless config.ason opts in (webDiagnostics).
	if (settings.webDiagnostics())
		diagnostics.init(() => {
			let st = app.state,
				t = st.view.transcript,
				vv = visualViewport
			return {
				tab: Math.max(0, st.tabs.findIndex((t) => t.id === st.shown) + 1),
				renderedTab: Number(document.querySelector('.Tabs .strip [aria-current] .n')?.textContent) || 0,
				tabs: st.tabs.length,
				cached: st.cached.size,
				items: t?.items.length ?? 0,
				live: !!t?.live,
				following: scroll.following(),
				modal: !!st.view.modal,
				form: !!st.view.form,
				connected: connection.connected(),
				visible: document.visibilityState === 'visible',
				focused: document.hasFocus(),
				standalone:
					matchMedia('(display-mode: standalone)').matches ||
					!!(navigator as Navigator & { standalone?: boolean }).standalone,
				width: innerWidth,
				height: innerHeight,
				viewportHeight: vv?.height ?? innerHeight,
				viewportTop: Math.max(0, vv?.offsetTop ?? 0),
				scrollTop: scroll.state.el ? scroll.gap(scroll.state.el) : 0,
				appHeight: parseFloat(document.documentElement.style.getPropertyValue('--app-height')) || innerHeight,
				composerFocused: !!document.activeElement?.closest('.Composer'),
				heap: Math.round((memory.used() ?? 0) / 2 ** 20),
			}
		})
	render(
		() => (
			<Errored
				fallback={(err, reset) => {
					crash.report('Render crash', err, reset)
					return null
				}}
			>
				<App />
			</Errored>
		),
		document.body,
	)
	if (settings.composerDebug()) composerDebug.init()
	memory.init()
}
