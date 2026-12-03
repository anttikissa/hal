/// <reference lib="dom" />
// Fast Hal-styled hover tooltips (STYLE.md) for any element with data-tip,
// replacing the slow gray browser title popup without clipping inside cards.

const DELAY = 80
const WARM = 250
const GAP = 4
const PAD = 8

let installed = false

function install(): void {
	if (installed || typeof document === 'undefined') return
	installed = true
	let fine = matchMedia('(hover: hover) and (pointer: fine)')
	let box = document.createElement('div')
	box.className = 'Tip'
	box.setAttribute('aria-hidden', 'true')
	document.body.appendChild(box)

	let active: HTMLElement | undefined
	let timer: ReturnType<typeof setTimeout> | undefined
	let lastClosed = 0

	let clear = () => {
		if (timer !== undefined) {
			clearTimeout(timer)
			timer = undefined
		}
	}

	let hide = () => {
		clear()
		if (box.classList.contains('open')) lastClosed = performance.now()
		active = undefined
		box.classList.remove('open')
	}

	let show = (el: HTMLElement) => {
		clear()
		let text = el.dataset.tip
		if (!el.isConnected || !text) return hide()
		box.textContent = text
		let r = el.getBoundingClientRect()
		let tip = box.getBoundingClientRect()
		let ceiling = Math.max(PAD, (el.closest('.Transcript')?.getBoundingClientRect().top ?? 0) + GAP)
		let top = r.top - tip.height - GAP
		if (top < ceiling) top = r.bottom + GAP
		let left = Math.max(PAD, Math.min(r.left, innerWidth - tip.width - PAD))
		box.style.left = `${Math.round(left)}px`
		box.style.top = `${Math.round(top)}px`
		box.classList.add('open')
	}

	let schedule = (el: HTMLElement, immediate = false) => {
		if (active === el && (box.classList.contains('open') || timer !== undefined)) return
		clear()
		active = el
		let warm = box.classList.contains('open') || performance.now() - lastClosed < WARM
		if (immediate || warm) show(el)
		else timer = setTimeout(() => show(el), DELAY)
	}

	let of = (target: EventTarget | null) =>
		target instanceof Element ? target.closest<HTMLElement>('[data-tip]') : null

	document.addEventListener('pointerover', (e) => {
		if (e.pointerType === 'touch' || !fine.matches) return
		let el = of(e.target)
		if (el) schedule(el)
		else if (active) hide()
	})
	document.addEventListener('pointerout', (e) => {
		if (!active) return
		let next = e.relatedTarget instanceof Node ? e.relatedTarget : null
		if (next && active.contains(next)) return
		if (!of(next)) hide()
	})
	document.addEventListener('focusin', (e) => {
		let el = of(e.target)
		if (el && el.matches(':focus-visible')) schedule(el, true)
	})
	document.addEventListener('focusout', hide)
	document.addEventListener('pointerdown', hide, true)
	document.addEventListener('scroll', hide, true)
	document.addEventListener('keydown', (e) => {
		if (e.key === 'Escape') hide()
	})
	addEventListener('blur', hide)
}

export const tip = { install }
