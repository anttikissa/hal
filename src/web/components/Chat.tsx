/// <reference lib="dom" />
// The tab strip over the shown tab's conversation: the transcript above
// the message box, the model picker over both. app.ts holds the state;
// this mirrors it into a signal on every change (keeping a bottom
// reader at the bottom, and each tab's place: src/web/scroll.ts) and
// routes page keys, pastes and file drops to keys.ts. The page takes
// every file drag, so a dropped file never replaces it (task n5).

import { createMemo, createSignal, flush, Show, onSettled } from 'solid-js'
import { backfill } from '../../common/backfill.ts'
import { connection } from '../../common/connection.ts'
import type { Sending } from '../../common/drafts.ts'
import { notices } from '../../common/notices.ts'
import { app } from '../app.ts'
import { editor } from '../editor.ts'
import { keys, type Target } from '../keys.ts'
import { scroll } from '../scroll.ts'
import { tabs as tabKeys } from '../tabs.ts'
import { flash } from '../flash.ts'
import { viewport } from '../viewport.ts'
import { Composer } from './Composer.tsx'
import { EditBar } from './EditBar.tsx'
import { Notices } from './Notices.tsx'
import { Picker } from './Picker.tsx'
import { Changes } from './Changes.tsx'
import { ImageViewer } from './ImageViewer.tsx'
import { Rebase } from './Rebase.tsx'
import { Tabs } from './Tabs.tsx'
import { StatusRow } from './StatusRow.tsx'
import { Transcript, reopened } from './Transcript.tsx'
import { Icon } from './Icon.tsx'

let [jumping, setJumping] = createSignal(false)
let jump: typeof app.state.target
function cancelJump() {
	if (jump && app.state.target === jump) app.state.target = undefined
	jump = undefined
	setJumping(false)
	viewport.syncKb(true)
	scroll.undim()
}
function firstCard(blurKeyboard = false) {
	let session = app.sessionId()
	if (!session) return
	scroll.note('top')
	scroll.reading()
	cancelJump()
	if (blurKeyboard) {
		let active = document.activeElement
		if (active instanceof HTMLElement) active.blur()
	}
	let first = scroll.state.el?.querySelector('.rows > [data-scroll-key="1"]')
	let top = scroll.state.el?.getBoundingClientRect().top ?? 0
	if (!blurKeyboard && first && scroll.near(first.getBoundingClientRect().top - top))
		return first.scrollIntoView({ block: 'start', behavior: 'smooth' })
	let request = (jump = app.state.target = { session, key: '1' })
	setJumping(true)
	scroll.dim(backfill.complete(app.state.older, session) ? 150 : 600)
	flush()
	requestAnimationFrame(() =>
		requestAnimationFrame(() => {
			if (request !== jump || session !== app.sessionId()) return
			app.seek()
			app.changed()
		}),
	)
}

const snap = () => ({
	target: app.state.target?.found ? app.state.target : undefined,
	pages: app.state.pages,
	tabs: app.state.tabs,
	shown: app.state.shown,
	view: app.state.view,
	text: app.state.text,
	menu: app.state.menu,
	pending: app.pending(),
	notice: app.notice(),
	connected: connection.connected(),
	fresh: app.fresh(),
	notices: notices.state.entries,
	updateAvailable: app.state.updateAvailable,
})
type Snap = ReturnType<typeof snap>

// A change to the transcript redraws; only a new prompt pending (sent)
// moves the view, to the bottom (scroll.ts).
function redraw(before: Snap, set: (s: Snap) => void): void {
	let next = snap()
	let items = (s: Snap) => s.view.transcript?.items
	// Another tab's transcript: back to where the reader left it.
	let id = next.view.transcript?.meta.id
	if (id !== before.view.transcript?.meta.id) {
		scroll.note('switch')
		if (id) reopened(id)
		scroll.quiet(() => {
			set(next)
			flush()
		})
		if (id) scroll.restore(id)
		// A short transcript can't be scrolled up: fill the view first.
		if (scroll.atTop()) app.older()
		return
	}
	// Earlier history arrived above; a reader still near the top gets
	// the page before.
	if (next.pages !== before.pages) {
		scroll.note('page')
		scroll.prepend(() => {
			set(next)
			flush()
		})
		if (!app.state.target && scroll.atTop()) scroll.state.pageReady?.()
		return
	}
	if (
		items(next) === items(before) &&
		next.view.transcript?.inbox === before.view.transcript?.inbox &&
		next.pending.length === before.pending.length
	)
		return set(next)
	set(next)
	flush()
	if (next.pending.length > before.pending.length) scroll.bottom()
}

// The linked block's card came: scroll to it once (the redraw that
// brought it may have moved the view, as a tab's first snapshot does).
function reveal(): void {
	let t = app.state.target
	if (!t?.found || t.shown || t.session !== app.sessionId()) return
	flush()
	let card = document.querySelector('.Transcript .rows > .target')
	if (!card) return
	scroll.reading()
	scroll.note('reveal')
	card.scrollIntoView({ block: 'start' })
	let box = card.getBoundingClientRect(),
		frame = scroll.state.el?.getBoundingClientRect()
	if (!frame || box.bottom <= frame.top || box.top >= frame.bottom) return
	t.shown = true
	if (t !== jump) flash.card(card)
	away(card)
}

let watching: IntersectionObserver | undefined

// Once the linked card has shown and scrolls fully out of view, the
// address drops its #block (no new history entry): it names what the
// reader looks at, not where they arrived. The card's # link gives a
// permalink again.
function away(card: Element): void {
	watching?.disconnect()
	let seen = false
	watching = new IntersectionObserver(([e]) => {
		if (e!.isIntersecting) return void (seen = true)
		if (!seen || !card.isConnected) return
		watching?.disconnect()
		if (!location.hash || !card.classList.contains('target')) return
		history.replaceState(history.state, '', location.pathname + location.search)
		app.aim()
	})
	watching.observe(card)
}

// Whether the caret is on the box's first and last visual rows, soft
// wraps included, measured with the composer's hidden copy (Composer.tsx).
function rows(t: HTMLTextAreaElement, cursor: number): { top?: boolean; bottom?: boolean } {
	let copy = t.parentElement?.querySelector<HTMLTextAreaElement>('textarea.measure')
	if (!copy) return {}
	let height = (s: string) => ((copy.value = s), copy.scrollHeight)
	// Through the end of the caret's word, so that word wraps as in the box.
	let before = height(t.value.slice(0, cursor + t.value.slice(cursor).search(/\s|$/)))
	// The last measure leaves the whole text in the copy, as fit() expects.
	return { top: before === height(''), bottom: before === height(t.value) }
}

function target(e: Event): Target {
	let t = e.target
	if (t instanceof HTMLTextAreaElement && !t.closest('dialog[open]')) {
		let back = t.selectionDirection === 'backward'
		let [cursor, anchor] = back ? [t.selectionStart, t.selectionEnd] : [t.selectionEnd, t.selectionStart]
		let coarse = matchMedia('(pointer: coarse)').matches
		let arrow = e instanceof KeyboardEvent && (e.key === 'ArrowUp' || e.key === 'ArrowDown')
		return {
			kind: 'message',
			text: t.value,
			cursor,
			anchor,
			coarse,
			...(arrow ? rows(t, cursor) : {}),
			write: (edit, at, from) => editor.write(t, edit, at, from),
		}
	}
	if (t instanceof HTMLInputElement && t.type === 'file') return { kind: 'button', submits: false }
	if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement)
		return { kind: 'field', cursor: t.selectionStart ?? undefined }
	// An open sheet keeps its keys (the box behind it is inert).
	if (t instanceof Element && t.closest('dialog[open], [contenteditable], select, summary')) return { kind: 'field' }
	if (t instanceof HTMLAnchorElement) return { kind: 'link' }
	if (t instanceof HTMLButtonElement) return { kind: 'button', submits: t.type === 'submit' }
	return { kind: 'other' }
}

const same = (a: Sending[], b: Sending[]) =>
	a.length === b.length && a.every((s, i) => s.id === b[i]!.id && s.text === b[i]!.text)

export function Chat() {
	let [state, setState] = createSignal(snap())
	// One memo per field, gated on its value, so a redraw reaches only
	// what changed: typing touches the composer, never the transcript.
	let field = <K extends keyof Snap>(k: K) => createMemo(() => state()[k])
	let [tabs, shown, view, text, menu, notice, connected, linked] = [
		field('tabs'),
		field('shown'),
		field('view'),
		field('text'),
		field('menu'),
		field('notice'),
		field('connected'),
		field('target'),
	]
	let stack = field('notices')
	let updateAvailable = field('updateAvailable')
	let fresh = field('fresh')
	let pending = createMemo(() => state().pending, { equals: same })
	let shownTab = () => tabs().find((t) => t.id === shown())
	// Files are dragged over the page: the box shows it takes them.
	let [dropping, setDropping] = createSignal(false)
	onSettled(() => {
		let show = () => {
			if (jump && (jump !== app.state.target || jump.session !== app.sessionId())) cancelJump()
			redraw(state(), setState)
			if (jump?.found && !jump.shown) {
				setJumping(false)
				viewport.syncKb(true)
			}
			reveal()
			if (jump?.shown) {
				jump = undefined
				setJumping(false)
			}
		}
		app.changed = () => {
			if (!jump?.found || jump.shown) return show()
			scroll.land(show)
		}
		notices.onChange = () => app.changed()
		let onKey = (e: KeyboardEvent) => {
			let where = target(e)
			if (keys.key(e, where)) e.preventDefault()
			else if (
				(e.key === 'Home' || e.key === 'End') &&
				!e.defaultPrevented &&
				!e.isComposing &&
				!e.shiftKey &&
				!e.metaKey &&
				!e.altKey &&
				!e.ctrlKey &&
				(tabKeys.mac() || where.kind !== 'message') &&
				where.kind !== 'field' &&
				!app.state.view.modal &&
				!document.querySelector('dialog[open]') &&
				app.sessionId()
			) {
				e.preventDefault()
				if (!e.repeat) {
					if (e.key === 'Home') firstCard()
					else scroll.state.end?.()
				}
			}
			// Show the outcome now, not a microtask later.
			flush()
		}
		let onPaste = (e: ClipboardEvent) => {
			if (e.clipboardData && keys.paste(e.clipboardData, target(e))) e.preventDefault()
			flush()
		}
		// Copy plain text only: mail and documents otherwise paste the transcript's colors and font.
		let onCopy = (e: ClipboardEvent) => {
			let text = document.getSelection()?.toString()
			if (!text || !e.clipboardData || (e.target as Element).closest?.('textarea, input')) return
			e.clipboardData.setData('text/plain', text)
			e.preventDefault()
		}
		let files = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files')
		let onDrag = (e: DragEvent) => {
			if (!files(e)) return
			e.preventDefault()
			e.dataTransfer!.dropEffect = 'copy'
			setDropping(true)
		}
		// Only leaving the window has no relatedTarget.
		let onLeave = (e: DragEvent) => !e.relatedTarget && setDropping(false)
		let onDrop = (e: DragEvent) => {
			setDropping(false)
			if (!files(e)) return
			e.preventDefault()
			keys.drop(e.dataTransfer!.files)
			flush()
		}
		let drags = [
			['dragover', onDrag],
			['dragleave', onLeave],
			['drop', onDrop],
		] as const
		for (let [k, f] of drags) document.addEventListener(k, f)
		document.addEventListener('keydown', onKey)
		document.addEventListener('paste', onPaste)
		document.addEventListener('copy', onCopy)
		let stop = viewport.page()
		let stopFlash = flash.buttons()
		let stopTap = viewport.statusTap(firstCard, {
			isJumping: () => jumping(),
			onKeyboardGrow: () => scroll.follow(),
		})
		let transcript = document.querySelector('.Transcript')!
		for (let event of ['wheel', 'touchmove']) transcript.addEventListener(event, cancelJump, { passive: true })
		app.start()
		return () => {
			for (let event of ['wheel', 'touchmove']) transcript.removeEventListener(event, cancelJump)
			document.removeEventListener('keydown', onKey)
			document.removeEventListener('paste', onPaste)
			document.removeEventListener('copy', onCopy)
			for (let [k, f] of drags) document.removeEventListener(k, f)
			stop()
			stopTap()
			stopFlash()
		}
	})
	return (
		<div class={['Chat', 'project', { offline: !connected(), stale: !fresh() }]}>
			<Tabs firstCard={firstCard} tabs={tabs()} shown={shown()} />
			<div
				class="jump"
				style={
					shownTab()?.hal || shownTab()?.color === undefined
						? undefined
						: { '--project': `var(--p${shownTab()!.color})` }
				}
			>
				<div role="status" class={{ on: jumping() }}>
					<span aria-hidden={jumping() ? undefined : 'true'}>Loading earlier messages…</span>
					<i />
				</div>
			</div>
			<Show when={updateAvailable()}>
				<div class="source-update">
					<button type="button" aria-label="Reload to update Hal" onClick={() => location.reload()}>
						<Icon name="reload" />
						reload
					</button>
				</div>
			</Show>
			<Transcript view={view()} pending={pending()} target={linked() || undefined} tabs={tabs()} onEnd={cancelJump} />
			<Notices entries={stack()} />
			<StatusRow
				view={view()}
				connected={connected()}
				fresh={fresh()}
				color={shownTab()?.color}
				hal={!!shownTab()?.hal}
				untrusted={!!shownTab()?.untrusted}
			/>
			<EditBar view={view()} />
			<Composer
				update={!!updateAvailable()}
				view={view()}
				text={text()}
				menu={menu()}
				notice={notice()}
				dropping={dropping()}
			/>
			<Picker modal={view().modal} />
			<Changes shown={shown()} />
			<Rebase />
			<ImageViewer />
		</div>
	)
}
