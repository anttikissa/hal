/// <reference lib="dom" />
// Draws a tool's presentation (common/tool-presentation.ts): sub-calls
// first when present, then each block (or a disclosure when collapsed),
// as code or as a diff with toned lines.
import { createSignal, For, Show } from 'solid-js'
import {
	toolPresentation,
	type PresentationBlock,
	type ToolPresentation as Presentation,
} from '../../common/tool-presentation.ts'
import { diff } from '../../common/diff.ts'
import { hrefs } from '../hrefs.ts'
import { Disclosure } from './Disclosure.tsx'
import { LinkedText } from './LinkedText.tsx'
import { SubCalls } from './SubCalls.tsx'

function BlockBody(props: { block: PresentationBlock; output?: string }) {
	return (
		<Show
			when={props.block.kind === 'diff'}
			fallback={
				<pre>
					<code>
						<LinkedText parts={hrefs.urlParts(toolPresentation.text(props.block, props.output))} />
					</code>
				</pre>
			}
		>
			<div class="diff">
				<For each={toolPresentation.text(props.block, props.output).split('\n')}>
					{(line) => (
						<div class={diff.tone(line)}>
							<Show when={line} fallback={'\u00a0'}>
								<LinkedText parts={hrefs.urlParts(line)} />
							</Show>
						</div>
					)}
				</For>
			</div>
		</Show>
	)
}

function PresentationSection(props: { block: PresentationBlock; output?: string }) {
	let [open, setOpen] = createSignal(false)
	let title = () => props.block.label ?? (props.block.kind === 'code' ? 'Code' : 'Output')
	return (
		<section>
			<Show
				when={props.block.collapsed}
				fallback={
					<>
						<Show when={props.block.path ?? props.block.label}>{(p) => <div class="path">{p()}</div>}</Show>
						<BlockBody block={props.block} output={props.output} />
					</>
				}
			>
				<div class="block-toggle">
					<Disclosure name={title()} open={open()} onClick={() => setOpen((v) => !v)}>
						{open() ? `Hide ${title()}` : title()}
					</Disclosure>
				</div>
				<Show when={open()}>
					<BlockBody block={props.block} output={props.output} />
				</Show>
			</Show>
		</section>
	)
}

export function ToolPresentation(props: { presentation: Presentation; output?: string }) {
	return (
		<div class="ToolPresentation">
			<Show when={props.presentation.calls?.length}>
				<SubCalls calls={props.presentation.calls!} />
			</Show>
			<For each={props.presentation.blocks}>
				{(block) => <PresentationSection block={block} output={props.output} />}
			</For>
		</div>
	)
}
