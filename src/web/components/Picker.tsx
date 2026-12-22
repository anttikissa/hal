/// <reference lib="dom" />
// Native modal shell and search box shared by the model picker, find and
// /config, whose rows add a value, a right-aligned name, an in-place
// edit field and the selected row's details below (common/modals.ts).
import { createEffect, createMemo, For, Show, untrack } from 'solid-js'
import { fuzzy } from '../../common/fuzzy.ts'
import { findDialog } from '../../common/find-dialog.ts'
import { blocksDialog } from '../../common/blocks-dialog.ts'
import { modals, type ModalState } from '../../common/modals.ts'
import { app } from '../app.ts'
import { picker } from '../../common/picker.ts'
import { settings } from '../../common/settings.ts'
import { find } from '../find.ts'
import { folds } from '../folds.ts'
import { forms } from '../../common/forms.ts'
import { Icon } from './Icon.tsx'
import { findView } from './Find.tsx'

export function marked(text: string, query: string | undefined, literal = false) {
	let out: (string | ReturnType<typeof Match>)[] = [],
		at = 0
	for (let [from, to] of query ? (literal ? findDialog.marks(text, query) : fuzzy.marks(text, query)) : []) {
		out.push(text.slice(at, from), Match({ text: text.slice(from, to) }))
		at = to
	}
	out.push(text.slice(at))
	return out
}
function Match(props: { text: string }) {
	return <b class="match">{props.text}</b>
}

export function Picker(props: { modal: ModalState | undefined }) {
	let box!: HTMLDialogElement, search: HTMLInputElement | undefined, list!: HTMLUListElement
	let edit: HTMLInputElement | undefined
	let pane: HTMLDivElement | undefined
	let items = () => props.modal?.items ?? []
	let headings = createMemo(() => findView.headings(props.modal?.find?.results ?? []))
	// An edit starting takes the focus; one ending gives it back.
	createEffect(
		createMemo(() => props.modal?.edit?.index),
		(index) =>
			untrack(() => {
				if (index === undefined) {
					if (box.open) search?.focus()
				} else edit?.focus()
			}),
	)
	let width = () => `${Math.max(0, ...(props.modal?.items ?? []).map((s) => s.length)) + 2}ch`
	// Model picker table: postfix, effort, name and ID columns, each as
	// wide as its longest model row (effort: its widest choice).
	let columns = () => {
		let m = props.modal,
			values = m?.values ?? []
		let model = (i: number) => !!values[i]
		let cell = (k: number) => Math.max(0, ...values.map((v) => (v.split('\t')[k] ?? '').length))
		let label = Math.max(0, ...(m?.items ?? []).map((s, i) => (model(i) ? s.length : 0)))
		// +1ch: marks such as ✓ may render wider than one cell.
		return `${label + 1}ch ${m ? picker.effortWidth(m) : 0}ch ${cell(1)}ch auto`
	}
	// A new query reorders the list, so scroll from the top as the TUI
	// does: the rows above the selection stay in view. More rows arriving
	// leave the reader's scroll position alone.
	let query: string | undefined,
		shown: number | undefined,
		rows = ''
	createEffect(
		() => ({ selected: props.modal?.selected, query: props.modal?.query, items: props.modal?.items }),
		({ selected, query: q }) => {
			// Moving focus runs focus handlers here; they read state untracked.
			if (selected === undefined) {
				if (box.open) untrack(() => box.close())
				shown = undefined
				return
			}
			if (!box.open)
				untrack(() => {
					box.showModal()
					;(props.modal?.form && search ? search : list).focus()
				})
			let it = untrack(() => props.modal?.items ?? []),
				changed = rows !== (rows = it.join('\n')),
				opened = q === query && changed && !!untrack(() => props.modal?.tree)
			if (q !== query) {
				query = q
				list.scrollTop = 0
			} else if (selected === shown && !opened) return
			shown = selected
			// Moves only the list: scrollIntoView also scrolls the dialog and
			// page while iOS sets up the list's touch scrolling on open.
			let row = list.children[selected]
			if (!row) return
			let r = row.getBoundingClientRect(),
				l = list.getBoundingClientRect()
			if (r.top < l.top) list.scrollTop += r.top - l.top
			else if (r.bottom > l.bottom) list.scrollTop += r.bottom - l.bottom
			// A category opened: scroll its rows into view, keeping its own row.
			let d = (s = '') => s.length - s.trimStart().length,
				end = selected + 1
			while (opened && end < it.length && d(it[end]) > d(it[selected])) end++
			let over = list.children[end - 1]!.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom
			if (opened && over > 0) list.scrollTop += Math.min(over + 30, row.getBoundingClientRect().top - l.top)
		},
	)
	// The preview scrolls its hit a third down (task w17).
	createEffect(
		() => props.modal?.find?.preview,
		() =>
			untrack(() => {
				let hit = pane?.querySelector<HTMLElement>('.target')
				if (pane) pane.scrollTop = hit ? hit.offsetTop - pane.clientHeight / 3 : 0
			}),
	)
	// Find: the focused part takes the DOM focus, as arrow keys move it.
	let filters: HTMLButtonElement[] = []
	createEffect(
		createMemo(() => props.modal?.find?.focus),
		(f) =>
			untrack(() => {
				let el =
					f === undefined || !box.open
						? undefined
						: f === 0
							? search
							: f < findDialog.resultsFocus
								? filters[f - 1]
								: list
				if (el && document.activeElement !== el) el.focus()
			}),
	)
	let cancel = (e: Event) => {
		e.preventDefault()
		app.modalKey({ key: 'escape' })
	}
	let outside = (e: MouseEvent) => {
		let r = box.getBoundingClientRect()
		if (e.target === box && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom))
			cancel(e)
	}
	let field = () => (
		<input
			ref={(e) => (search = e)}
			class="input"
			type="text"
			aria-label={props.modal?.find ? 'Find' : (props.modal?.question ?? 'Search')}
			autocomplete="off"
			autofocus
			aria-activedescendant={props.modal?.items.length ? `modal-item-${props.modal.selected}` : ''}
			placeholder={
				props.modal?.find
					? findDialog.examples
					: props.modal?.form && (props.modal.compact || props.modal.tree)
						? forms.example(props.modal.form, 0, 0).text
						: undefined
			}
			value={props.modal?.form?.values[0] ?? ''}
			onInput={(e) => (props.modal?.compact ? folds.input(e.currentTarget.value) : app.search(e.currentTarget.value))}
			onFocus={() => find.focus(0)}
		/>
	)
	return (
		<dialog
			ref={(e) => (box = e)}
			class={props.modal?.compact ? 'Picker plain compact' : props.modal?.find ? 'Picker plain find' : 'Picker plain'}
			aria-label={props.modal?.title ?? 'Picker'}
			onCancel={cancel}
			onClick={outside}
		>
			<Show
				when={props.modal?.find}
				fallback={
					<div class="top">
						<div class="title">{props.modal?.title ?? ''}</div>
						<button type="button" class="close" aria-label="Close" onClick={cancel}>
							<Icon name="close" />
						</button>
					</div>
				}
			>
				{(f) => (
					<div class="top">
						<span class="slash" aria-hidden="true">
							/
						</span>
						{field()}
						<div class="title" role="status">
							{f().failed ? '' : f().status}
						</div>
						<button type="button" class="close" aria-label="Close" onClick={cancel}>
							<Icon name="close" />
						</button>
					</div>
				)}
			</Show>
			<Show when={!props.modal?.find && props.modal?.question}>{(q) => <p class="question">{q()}</p>}</Show>
			<Show when={!props.modal?.find && props.modal?.form}>{field()}</Show>
			<Show when={!props.modal?.query && !!props.modal?.tree?.recent?.length && props.modal.tree}>
				{(t) => (
					<div class="recent" role="group" aria-label="Recent models">
						<For each={t().recent}>
							{(r) => (
								<button
									type="button"
									aria-current={r.id === t().current ? 'true' : undefined}
									onClick={() => app.modalRecent(r.id)}
								>
									{r.id === t().current ? '✓ ' : ''}
									{r.name}
								</button>
							)}
						</For>
					</div>
				)}
			</Show>
			<Show when={props.modal?.find?.failed && props.modal.find}>
				{(f) => (
					<div class="blocks-hint refused" role="alert">
						{f().status}
					</div>
				)}
			</Show>
			<Show when={props.modal?.blocks}>
				{(b) => (
					<>
						<div class={b().invalid ? 'blocks-hint invalid' : 'blocks-hint'} role="status">
							{b().hint}
						</div>
						<Show
							when={b().choices}
							fallback={
								<div class="blocks-help">
									<dl>
										<For each={b().help}>
											{([k, d]) => (
												<div>
													<dt>{k}</dt>
													<dd>{d}</dd>
												</div>
											)}
										</For>
									</dl>
									<p>{blocksDialog.note}</p>
									<p>
										Kinds:{' '}
										<For each={blocksDialog.kinds}>
											{(w, i) => (
												<>
													{i() ? ', ' : ''}
													<b>{w[0]}</b>
													{w.slice(1)}
												</>
											)}
										</For>
									</p>
								</div>
							}
						>
							{(ids) => (
								<ul class="blocks-ids" aria-label="Matching cards">
									<For each={ids().length > 40 ? [...ids().slice(0, 39), `+${ids().length - 39} more`] : ids()}>
										{(id) => <li>{id}</li>}
									</For>
								</ul>
							)}
						</Show>
					</>
				)}
			</Show>
			<Show when={props.modal?.restart}>
				{(r) => {
					let lines = () => modals.restartLines(r().calls)
					return (
						<div class="details">
							{lines().head}
							<For each={lines().calls}>
								{(c) => (
									<>
										{'\n'}
										<Show when={c.href} fallback={c.block}>
											<a href={c.href}>{c.block}</a>
										</Show>
										{c.rest}
									</>
								)}
							</For>
						</div>
					)
				}}
			</Show>
			<Show when={props.modal?.find}>
				<div class="filters" role="group" aria-label="Search kinds">
					<span class="in" aria-hidden="true">
						in
					</span>
					<For each={findDialog.labels}>
						{(label, i) => (
							<button
								ref={(e) => untrack(() => (filters[i()] = e))}
								type="button"
								aria-pressed={props.modal?.find?.filters.includes(findDialog.filters[i()]!) ? 'true' : 'false'}
								onFocus={() => find.focus(i() + 1)}
								onClick={() => find.toggle(i())}
							>
								<findView.FilterBox filter={findDialog.filters[i()]!} label={label} />
							</button>
						)}
					</For>
					<span class="syntax">/help find for syntax</span>
				</div>
			</Show>
			<div class="split">
				<ul
					ref={(e) => (list = e)}
					hidden={props.modal?.compact}
					role="listbox"
					aria-label={props.modal?.restart ? 'Choices' : 'Results'}
					tabindex={props.modal?.find || !props.modal?.form ? 0 : undefined}
					onFocus={() => find.focus(findDialog.resultsFocus)}
					aria-activedescendant={props.modal?.items.length ? `modal-item-${props.modal.selected}` : ''}
					onScroll={(e) => {
						let l = e.currentTarget
						if (props.modal?.find) find.more(l.scrollTop + l.clientHeight >= l.scrollHeight - l.clientHeight / 2)
					}}
				>
					<For each={items()}>
						{(item, i) => (
							<li
								role="option"
								id={`modal-item-${i()}`}
								aria-selected={i() === props.modal?.selected ? 'true' : 'false'}
								aria-disabled={
									props.modal?.tree?.rows[i()]?.reason && props.modal.tree.rows[i()]?.id ? 'true' : undefined
								}
								class={
									props.modal?.tree
										? ['row model-row', { 'popup-note': !!props.modal.tree.rows[i()]?.reason }]
										: props.modal?.values
											? ['row', { 'setting-row': !!props.modal.settings }]
											: undefined
								}
								style={
									props.modal?.tree
										? props.modal.values?.[i()]
											? { '--columns': columns() }
											: undefined
										: props.modal?.values
											? { '--label': width() }
											: undefined
								}
								onClick={() => {
									if (!props.modal?.find) app.modalPick(i())
								}}
							>
								<Show
									when={props.modal?.values}
									fallback={
										<Show when={props.modal?.find} fallback={marked(item, props.modal?.query)}>
											<Show when={headings()[i()]}>
												{(h) => <findView.Heading name={h().name} count={h().count} />}
											</Show>
											<Show when={props.modal?.find?.results[i()]}>
												{(r) => (
													<findView.Row
														r={r()}
														tabs={props.modal?.find?.tabs ?? []}
														query={props.modal?.query ?? ''}
														onOpen={(e) => {
															if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.button === 0) find.close()
														}}
													/>
												)}
											</Show>
										</Show>
									}
								>
									<span class="label">{marked(item, props.modal?.query)}</span>
									<Show
										when={props.modal?.edit?.index === i()}
										fallback={
											<Show
												when={props.modal?.tree}
												fallback={
													<span class={['value', { 'setting-override': props.modal?.settings?.changed[i()] }]}>
														{marked(props.modal?.values?.[i()] ?? '', props.modal?.query)}
													</span>
												}
											>
												<For each={props.modal?.values?.[i()] ? props.modal.values[i()]!.split('\t') : []}>
													{(cell, k) => (
														<span class={k() === 0 ? 'effort' : 'value'}>{marked(cell, props.modal?.query)}</span>
													)}
												</For>
											</Show>
										}
									>
										<input
											ref={(e) => (edit = e)}
											class={['value input', props.modal?.edit?.form.form.fields[0]?.type === 'secret' ? 'secret' : '']}
											autocomplete="off"
											autocapitalize={props.modal?.edit?.form.form.fields[0]?.type === 'secret' ? 'none' : undefined}
											autocorrect={props.modal?.edit?.form.form.fields[0]?.type === 'secret' ? 'off' : undefined}
											spellcheck={props.modal?.edit?.form.form.fields[0]?.type === 'secret' ? 'false' : undefined}
											aria-label={`${item}: value`}
											type="text"
											inputmode={
												settings.table.find((s) => s.name === props.modal?.settings?.names[i()])?.type.kind ===
												'integer'
													? 'numeric'
													: undefined
											}
											value={props.modal?.edit?.form.values[0] ?? ''}
											onInput={(e) => app.search(e.currentTarget.value, true)}
											onClick={(e) => e.stopPropagation()}
										/>
									</Show>
									<Show when={props.modal?.settings?.names[i()]}>
										{(name) => <span class="note popup-note">{name()}</span>}
									</Show>
								</Show>
							</li>
						)}
					</For>
				</ul>
				<Show when={props.modal?.items.length ? props.modal.find?.preview : undefined}>
					{(p) => (
						<findView.Preview
							preview={p()}
							result={props.modal?.find?.results[props.modal.selected]}
							tabs={props.modal?.find?.tabs ?? []}
							query={props.modal?.query ?? ''}
							ref={(e) => (pane = e)}
						/>
					)}
				</Show>
			</div>
			<Show when={props.modal?.tree}>
				<div class="effort-controls" role="group" aria-label="Selected model effort">
					<button
						type="button"
						aria-label={`Lower effort (${props.modal ? picker.label(props.modal, props.modal.tree?.rows[props.modal.selected]?.id ?? '') : ''})`}
						disabled={!props.modal || !picker.canAdjust(props.modal, 'left')}
						onClick={() => app.modalKey({ key: 'left' })}
					>
						Lower
					</button>
					<button
						type="button"
						aria-label={`Higher effort (${props.modal ? picker.label(props.modal, props.modal.tree?.rows[props.modal.selected]?.id ?? '') : ''})`}
						disabled={!props.modal || !picker.canAdjust(props.modal, 'right')}
						onClick={() => app.modalKey({ key: 'right' })}
					>
						Higher
					</button>
				</div>
			</Show>
			<Show when={props.modal?.details}>
				<div class="details">{props.modal?.details?.[props.modal.selected] ?? ''}</div>
			</Show>
			<Show when={props.modal?.error}>
				<div class="refused" role="alert">
					{props.modal?.error}
				</div>
			</Show>
			<div class="log" role="status">
				<Show when={props.modal?.find} fallback={props.modal?.hint ?? ''}>
					<findView.Keys hint={props.modal?.hint ?? ''} />
				</Show>
			</div>
		</dialog>
	)
}
