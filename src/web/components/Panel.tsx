/// <reference lib="dom" />
// A panel a chip opens: a popover (light dismiss, Escape and the top
// layer come with it) that sits on the chip's row, so the composer and
// its draft stay in view and usable. A sheet across the app on touch
// screens, docked over its chip with a pointer. Its height holds while it
// is open, so filtering never moves the rows under a finger. Chips open
// it with popovertarget, which also closes it on a second tap. iOS 16
// has no popover: there the panel shows and hides itself (class open),
// and its scrim, Escape and a second chip tap close it.
import { createEffect, onCleanup, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'

export function Panel(props: {
	id: string
	open: boolean
	onOpen: () => void
	onClose: () => void
	anchor?: HTMLElement
	label: string
	onCancel?: () => void
	children: JSX.Element
}) {
	let box!: HTMLDivElement
	// The scrim dims the page above the chip row and takes the taps there:
	// a tap only closes the panel, never presses what lies under it.
	let scrim!: HTMLDivElement
	// Hiding runs the close and focus handlers here; they read state untracked.
	createEffect(
		() => props.open,
		(open) => {
			if (!open && box.classList.contains('open')) untrack(() => box.hidePopover())
		},
	)
	// --y: how far the chip's row sits above the app's foot, which the
	// keyboard moves; the CSS adds the app's own place (--app-top).
	let before = (e: { newState: string }) => {
		box.classList.toggle('open', e.newState === 'open')
		if (e.newState === 'closed') return props.onClose()
		let a = props.anchor!.getBoundingClientRect()
		let row = props.anchor!.parentElement!.getBoundingClientRect()
		let foot = props.anchor!.closest('.App')!.getBoundingClientRect().bottom
		let right = a.left + a.width / 2 > innerWidth / 2
		box.style.setProperty('--x', right ? 'auto' : `${a.left}px`)
		box.style.setProperty('--r', right ? `${innerWidth - a.right}px` : 'auto')
		for (let el of [box, scrim]) el.style.setProperty('--y', `${foot - row.top}px`)
		box.style.minHeight = ''
		props.onOpen()
	}
	// Focus moves in, so Escape closes the panel and never reaches the
	// session (keys.ts pauses it); a pointer starts in the panel's field.
	let shown = (e: { newState: string }) => {
		if (e.newState !== 'open') return
		box.style.minHeight = `${box.offsetHeight}px`
		;((matchMedia('(pointer: fine)').matches && box.querySelector('input')) || box).focus()
	}
	let native = 'popover' in HTMLElement.prototype
	let show = () => {
		if (box.classList.contains('open')) return
		for (let other of document.querySelectorAll<HTMLElement>('.Panel.open')) other.hidePopover()
		before({ newState: 'open' })
		shown({ newState: 'open' })
	}
	let hide = () => {
		if (!box.classList.contains('open')) return
		before({ newState: 'closed' })
		props.anchor?.focus()
	}
	if (!native) {
		let chip = (e: MouseEvent) => {
			if (!(e.target as Element).closest?.(`[popovertarget="${props.id}"]`)) return
			if (box.classList.contains('open')) hide()
			else show()
		}
		document.addEventListener('click', chip)
		onCleanup(() => document.removeEventListener('click', chip))
	}
	return (
		<>
			<div
				ref={(e) => (scrim = e)}
				class={['Scrim', props.open && 'open']}
				aria-hidden="true"
				onClick={() => native || hide()}
			/>
			<div
				ref={(e) => {
					box = e
					if (!native)
						Object.assign(e, {
							showPopover: show,
							hidePopover: hide,
							togglePopover: () => (e.classList.contains('open') ? hide() : show()),
						})
				}}
				id={props.id}
				popover={native ? 'auto' : undefined}
				role="dialog"
				tabindex="-1"
				class="Panel plain"
				aria-label={props.label}
				onBeforeToggle={before}
				onToggle={shown}
				onKeyDown={(e) => {
					e.stopPropagation()
					if (e.key !== 'Escape') return
					props.onCancel?.()
					if (!native) hide()
				}}
			>
				{props.children}
			</div>
		</>
	)
}
