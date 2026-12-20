import { expect, test } from 'bun:test'
import { textDiff } from './text-diff.ts'
import { diff } from '../common/diff.ts'
import { agyCards } from './agy-cards.ts'

test('a deleted rule stays deleted beside an edit on the other computer', () => {
	let base = 'Keep this.\nDrop this.\n'
	let edited = 'Keep the edit.\nDrop this.\n'
	let removed = 'Keep this.\n'
	for (let [a, b] of [
		[edited, removed],
		[removed, edited],
	] as const) {
		expect(textDiff.merge(base, a, b, true)).toEqual({ text: 'Keep the edit.\n', conflicts: 0 })
	}
})

// An EDIT card's numbers and changed lines (task ese).
test('a numbered diff numbers removals in the old file and the rest in the new', () => {
	let a = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
	let b = a.replace('line 3\n', 'LINE 3\nnew\n').replace('line 20\n', '').replace('line 40\n', '')
	let d = textDiff.text(a, b, Infinity, true)
	expect(d.split('\n').slice(0, 5)).toEqual(['  2 line 2', '- 3 line 3', '+ 3 LINE 3', '+ 4 new', '  5 line 4'])
	expect(diff.stats(d)).toEqual({ added: 2, removed: 3, lines: 'lines 3–4, 21, 39' })
})

test('diff.resultStats reads presented single-file, multi-file, then-suffixed and agy diffs', () => {
	let single = '== a.ts@abcde ==\n 1: keep\n-2: old\n+2: new\n== then BASH test ==\n+99 fake'
	expect(
		diff.resultStats({
			output: single,
			presentation: { title: 'edit a.ts', blocks: [{ kind: 'diff', text: { from: 0, to: single.length } }] },
		}),
	).toEqual({ added: 1, removed: 1, lines: 'line 2' })

	let multi = '== a.ts@abcde ==\n-1: old\n+1: new\n== b.ts@fghij ==\n+5: extra\n+6: more'
	expect(
		diff.resultStats({
			output: multi,
			presentation: { title: 'edit a.ts, b.ts', blocks: [{ kind: 'diff', text: { from: 0, to: multi.length } }] },
		}),
	).toEqual({ added: 3, removed: 1, lines: '' })

	let hosted = agyCards.hosted(
		{
			toolCallId: 'e1',
			name: 'edit_file',
			status: 'completed',
			content: [{ type: 'diff', path: '/repo/src/a.ts', oldText: 'one\ntwo\n', newText: 'one\nTWO\nthree\n' }],
		},
		'/repo',
	)
	expect(hosted.presentation?.blocks[0]?.path).toBeUndefined()
	expect(diff.resultStats(hosted)).toEqual({ added: 2, removed: 1, lines: 'lines 2–3' })

	let noop = agyCards.hosted(
		{
			toolCallId: 'e2',
			name: 'edit_file',
			status: 'completed',
			content: [{ type: 'diff', path: '/repo/src/a.ts', oldText: 'same\n', newText: 'same\n' }],
		},
		'/repo',
	)
	expect(diff.resultStats(noop)).toBeUndefined()
})
