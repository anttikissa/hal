/// <reference lib="dom" />
// A tool card's command. A compact card clips it to one line and adds
// a control to show it whole.
import { createEffect, createSignal, onSettled, Show, untrack } from 'solid-js'
import { hrefs } from '../hrefs.ts'
import { Disclosure } from './Disclosure.tsx'
import { LinkedText } from './LinkedText.tsx'

export function ToolCommand(props: { lines: string[]; compact: boolean }) {
	let line: HTMLDivElement | undefined
	let [expanded, setExpanded] = createSignal(false)
	let [overflow, setOverflow] = createSignal(false)
	let clipped = () => props.lines.length > 1 || overflow()
	let whole = () => !props.compact || expanded()
	let measure = () =>
		untrack(() => {
			if (line && !whole()) setOverflow(line.scrollWidth > line.clientWidth)
		})
	onSettled(() => {
		let observer = new ResizeObserver(measure)
		observer.observe(line!)
		measure()
		return () => observer.disconnect()
	})
	createEffect(
		() => [props.lines, whole()] as const,
		() => measure(),
	)
	let toggle = () => setExpanded(!expanded())
	return (
		<div class="ToolCommand">
			<div ref={(el) => (line = el)} class={whole() ? 'command' : 'command clipped'}>
				<LinkedText parts={hrefs.urlParts(whole() ? props.lines.join('\n') : (props.lines[0] ?? ''))} />
				<Show when={!whole() && props.lines.length > 1}>…</Show>
			</div>
			<Show when={props.compact && clipped()}>
				<Disclosure
					class="command-toggle"
					name={expanded() ? 'Hide command' : 'Show command'}
					open={expanded()}
					onClick={toggle}
				>
					<span class="label">{expanded() ? 'Hide command' : 'Show command'}</span>
				</Disclosure>
			</Show>
		</div>
	)
}
