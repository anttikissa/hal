/// <reference lib="dom" />
// The open question as a form: its text, the quote (a command to
// approve) with marked parts highlighted, a text input per
// text or secret field and a button per option. Values and focus follow the
// shared form state; keys go through keys.key (forms.step). A choice
// is one Tab stop: focus sits on its chosen option and follows it, so
// focus and choice never part. ✕
// dismisses it as Escape does.

import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import { forms, type FormState } from '../../common/forms.ts'
import type { Shown as Item } from '../../common/transcript.ts'
import { external } from './Markdown.tsx'
import { app } from '../app.ts'
import { hrefs } from '../hrefs.ts'
import { Icon } from './Icon.tsx'
import { CardHeader } from './CardHeader.tsx'
import { titles } from '../../common/titles.ts'
import { themeSamples, type Sample } from '../../common/theme-samples.ts'
import { oklch } from '../../common/oklch.ts'
import { transcriptRows } from '../transcript-rows.ts'
import { Card } from './Card.tsx'
import { target } from '../target.ts'
import { CardReference } from './CardReference.tsx'
import { LinkedText } from './LinkedText.tsx'

function sampleStyle(s: Sample, key: string) {
	let color = oklch.toCss(s.fg)
	let background = s.bg ? oklch.toCss(s.bg) : 'transparent'
	return {
		color,
		background,
		'--card-bg': background,
		'--fg': color,
		'--caption': JSON.stringify(themeSamples.captions[key]),
		'--hint': oklch.toCss(s.hint),
		'--quiet': oklch.toCss(s.quiet),
		'--title-fg': oklch.toCss(s.title),
		'--output': oklch.toCss(s.output),
	}
}

export function Question(props: {
	item: Item & { type: 'question' } & { key: string }
	form: FormState
	session: string
	target?: boolean
}) {
	let fields: HTMLElement[] = []
	let form = () => props.item.form
	let parts = createMemo(() => hrefs.urlParts(forms.title(form())))
	// The focused field takes the focus (its chosen option, for a group).
	// The memo gates on equality: other updates re-run an effect's
	// callback, and a focus() then would clear a reader's selection.
	let at = createMemo(() => [props.form.focus, props.form.values[props.form.focus]] as const, {
		equals: (a, b) => a[0] === b[0] && a[1] === b[1],
	})
	createEffect(at, ([focus, value]) => {
		let node = fields[focus]
		let target =
			node instanceof HTMLInputElement
				? node
				: [...(node?.querySelectorAll('button') ?? [])].find((b) => b.value === value)
		// focus() runs the focus and blur handlers here, inside the
		// effect; they read the state as of the event.
		if (target && target !== document.activeElement) untrack(() => target.focus())
	})
	// Rotating placeholders repaint when their text next changes; with
	// reduced motion the first stays.
	let [now, setNow] = createSignal(Date.now())
	onSettled(() => {
		if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
		let timer: ReturnType<typeof setTimeout> | undefined
		let tick = () => {
			let t = Date.now()
			setNow(t)
			let next = Math.min(...form().fields.map((_, i) => forms.example(props.form, i, t).next))
			if (next < Infinity) timer = setTimeout(tick, next)
		}
		tick()
		return () => clearTimeout(timer)
	})
	// Repaints when a question that opened while typing starts taking keys.
	let [tock, setTock] = createSignal(0)
	let settling = createMemo(() => (tock(), forms.settleIn(props.form) > 0))
	createEffect(
		() => forms.settleIn(props.form),
		(left) => {
			if (!left) return
			let timer = setTimeout(() => setTock((n) => n + 1), left)
			return () => clearTimeout(timer)
		},
	)
	let submit = (e: SubmitEvent) => {
		e.preventDefault()
		app.submitForm()
	}
	return (
		<form
			data-scroll-key={props.item.key}
			class={['Question question', props.target ? 'target' : '']}
			onSubmit={submit}
		>
			<CardHeader
				time={titles.time(props.item.ts)}
				label={
					<For each={parts()}>
						{(part) =>
							typeof part === 'string' ? (
								part
							) : (
								<a href={external(part.href)} target="_blank" rel="noopener noreferrer">
									{part.text}
								</a>
							)
						}
					</For>
				}
				reference={
					<CardReference
						href={target.href(props.session, titles.blockId(props.item))}
						id={titles.blockId(props.item)}
					/>
				}
				actions={
					<Show when={!form().noEscape}>
						<button
							type="button"
							class="dismiss"
							aria-label="Dismiss"
							title="Dismiss (Esc)"
							onClick={() => app.sendForm({ type: 'cancel' })}
						>
							<Icon name="close" />
						</button>
					</Show>
				}
			/>
			<Show when={forms.details(form()).length}>
				<p class="details">
					<LinkedText parts={hrefs.urlParts(forms.details(form()).join('\n'))} />
				</p>
			</Show>
			<Show when={form().quote}>
				{(quote) => (
					<pre class="quote">
						<For each={forms.quoteParts(quote())}>{(part) => (part.marked ? <mark>{part.text}</mark> : part.text)}</For>
					</pre>
				)}
			</Show>
			<For each={form().fields}>
				{(field, i) =>
					field.type === 'choice' ? (
						<>
							<Show when={field.samples?.[props.form.values[i()]!]}>
								{(samples) => (
									<div inert class="rows" style={{ background: oklch.toCss(samples()[0]!.canvas) }}>
										<For each={transcriptRows.rows(themeSamples.items(props.item.ts))}>
											{(row, at) => (
												<Card row={row} session="theme-preview" sample={sampleStyle(samples()[at()]!, row.key)} />
											)}
										</For>
									</div>
								)}
							</Show>
							<div role="group" aria-label={field.label ?? form().text} ref={(el) => (fields[untrack(i)] = el)}>
								{field.inline ? (
									<span
										style={{
											'min-width': `${Math.max(...form().fields.map((f) => (f.type === 'choice' && f.inline ? (f.label?.length ?? 0) + 1 : 0)))}ch`,
										}}
									>
										{field.label ? `${field.label}:` : ''}
									</span>
								) : field.label ? (
									`${field.label}: `
								) : (
									''
								)}
								{field.help ? <div>{field.help}</div> : null}
								<For each={field.options}>
									{(option) => (
										<>
											<button
												type="button"
												value={option}
												aria-pressed={props.form.values[i()] === option ? 'true' : 'false'}
												tabindex={props.form.values[i()] === option ? 0 : -1}
												onFocus={() => app.formFocus(i())}
												onClick={() => app.pick(i(), option)}
											>
												{option}
											</button>
										</>
									)}
								</For>
							</div>
						</>
					) : (
						<label>
							{field.label ? `${field.label}: ` : ''}
							{field.help ? <span>{field.help}</span> : null}
							<input
								ref={(el) => (fields[untrack(i)] = el)}
								class={['input', field.type === 'secret' ? 'secret' : '']}
								type="text"
								inputmode={field.type === 'integer' ? 'numeric' : undefined}
								aria-label={field.label ?? form().text}
								autocomplete="off"
								autocapitalize={field.type === 'secret' ? 'none' : undefined}
								autocorrect={field.type === 'secret' ? 'off' : undefined}
								spellcheck={field.type === 'secret' ? 'false' : undefined}
								placeholder={
									field.type === 'text' ? forms.example(props.form, i(), now()).text || undefined : undefined
								}
								value={props.form.values[i()] ?? ''}
								onInput={(e) => app.formInput(i(), e.currentTarget.value)}
								onFocus={() => app.formFocus(i())}
							/>
						</label>
					)
				}
			</For>
			<Show when={settling()}>
				<p class="details" role="status">
					Waiting for typing to stop
				</p>
			</Show>
			<Show when={form().fields.some((f) => f.type !== 'choice') || form().fields.length > 1}>
				<button class="answer">
					<Icon name="check" />
					Answer
				</button>
			</Show>
		</form>
	)
}
