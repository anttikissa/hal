// Formats `agy acp` tool calls and results as readable Hal tool cards
// (common/tool-presentation.ts) for both terminal and web: clean shell
// commands, numbered diffs, file reads, searches, and Hal's own MCP tools.
// Task xbp.

import { relative } from 'path'
import type { CommitBlock, HostedToolBlock } from '../common/blocks.ts'
import { home } from '../common/home.ts'
import { toolDetails } from '../common/tool-details.ts'
import { toolPresentation, type PresentationBlock, type ToolPresentation } from '../common/tool-presentation.ts'
import type { McpResult } from './agy-mcp.ts'
import { commits, type CommitWatch } from './commits.ts'
import { diag } from './diag.ts'
import { fileChanges, type DiffInput } from './file-changes.ts'
import { history } from './history.ts'
import { host } from './host.ts'
import { textDiff } from './text-diff.ts'
import { toolPresentations } from './tool-presentation.ts'

type AcpTool = Record<string, any>
export type ToolTracker = {
	ready(): Promise<void>
	update(tool: AcpTool): void
	complete(
		tool: AcpTool,
		mcpResults: Map<string, McpResult[]>,
	): { block: HostedToolBlock; ts?: string; record?: () => Promise<void> }
	dispose(): void
}

const MCP_PREFIX = 'mcp_ide-tools_'
const READ_ONLY_KINDS = new Set(['read', 'search', 'think', 'fetch'])
const READ_ONLY_TOOLS = new Set([
	'grep_search',
	'find_by_name',
	'list_dir',
	'search_web',
	'list_resources',
	'read_resource',
	'read_url_content',
	'view_file_outline',
	'view_code_item',
	'command_status',
])

function isReadOnly(name: string, kind: string | undefined, input: Record<string, unknown>): boolean {
	if (kind && READ_ONLY_KINDS.has(kind)) return true
	if (READ_ONLY_TOOLS.has(name)) return true
	if (name === 'manage_task') return input.Action === 'list' || input.Action === 'status'
	if (name === 'manage_subagents') return input.Action === 'list'
	if (name === 'swarm') return input.action === 'status' || input.action === 'models'
	return false
}

function str(v: unknown): string | undefined {
	return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function oneLine(s: string): string {
	return s.replace(/\s+/g, ' ').trim()
}

function shortPath(path: string, cwd: string): string {
	let rel = relative(cwd, path)
	if (rel && !rel.startsWith('..') && !rel.startsWith('/')) return rel
	return home.short(path)
}

function stripAgyMeta(text: string): string {
	let out = text
		.replace(/\r\n/g, '\n')
		.replace(/\r/g, '\n')
		.replace(/^(?:Created At|Completed At): [^\n]*\n/gm, '')
	let exited = /^Command exited with code (\d+)\.\n*/.exec(out)
	if (exited) {
		let rest = out.slice(exited[0].length).replace(/^Command output:\n/, '')
		out = exited[1] === '0' ? rest : `Exit code ${exited[1]}\n${rest}`
	}
	return out.trimEnd()
}

function rawText(tool: AcpTool): string {
	let parts: string[] = []
	for (let c of tool.content ?? []) {
		if (c.type === 'content' && c.content?.type === 'text' && typeof c.content.text === 'string')
			parts.push(c.content.text)
	}
	if (!parts.length && typeof tool.rawOutput?.output === 'string') parts.push(tool.rawOutput.output)
	else if (!parts.length && tool.rawOutput && Object.keys(tool.rawOutput).length)
		parts.push(JSON.stringify(tool.rawOutput))
	return parts.join('\n')
}

function checked(p: ToolPresentation | undefined, output: string): ToolPresentation | undefined {
	if (!p) return undefined
	try {
		toolPresentation.check(p, output)
		return p
	} catch {
		return undefined
	}
}

function formatDiffs(
	tool: AcpTool,
	cwd: string,
): { files: string[]; blocks: PresentationBlock[]; output: string } | undefined {
	let diffs = (tool.content ?? []).filter((c: any) => c?.type === 'diff' && typeof c.path === 'string')
	if (!diffs.length) return undefined
	let files: string[] = []
	let blocks: PresentationBlock[] = []
	let parts: string[] = []
	for (let d of diffs) {
		let rel = shortPath(d.path, cwd)
		let oldText = typeof d.oldText === 'string' ? d.oldText : ''
		let newText = typeof d.newText === 'string' ? d.newText : ''
		files.push(oldText ? rel : `${rel}+`)
		let body = ''
		if (oldText !== newText) {
			try {
				body = textDiff.text(oldText, newText, Infinity, true)
			} catch {}
			if (!body && !oldText && newText)
				body = newText
					.split('\n')
					.map((l: string, i: number) => `+${i + 1} ${l}`)
					.join('\n')
		}
		if (!body) body = '(no changes)'
		blocks.push({ kind: 'diff', ...(diffs.length > 1 && { path: rel }), text: body })
		parts.push(diffs.length > 1 ? `${rel}\n${body}` : body)
	}
	return { files, blocks, output: parts.join('\n\n') }
}

function hosted(tool: AcpTool, cwd: string, mcpResult?: McpResult): HostedToolBlock {
	let id = String(tool.toolCallId ?? crypto.randomUUID())
	let rawName = String(tool.name ?? tool.kind ?? 'tool')
	let rawInput: Record<string, unknown> =
		tool.rawInput && typeof tool.rawInput === 'object'
			? { ...tool.rawInput }
			: tool.args && typeof tool.args === 'object'
				? { ...tool.args }
				: {}
	let isError = tool.status === 'failed' || mcpResult?.isError === true

	// Hal's own tools exposed via --ide-mcp-port keep their native Hal cards.
	if (rawName.startsWith(MCP_PREFIX)) {
		let name = rawName.slice(MCP_PREFIX.length)
		delete rawInput.toolSummary
		let output = mcpResult ? mcpResult.output : stripAgyMeta(rawText(tool))
		let presentation = checked(
			mcpResult?.presentation ??
				toolPresentations.present(
					{ type: 'tool_call', id, name, input: rawInput },
					{ type: 'tool_result', id, output, ...(isError && { isError: true }) },
				),
			output,
		)
		return {
			type: 'hosted_tool',
			id,
			name,
			input: rawInput,
			output,
			...(isError && { isError: true }),
			...(presentation && { presentation }),
		}
	}

	let summary = str(rawInput.toolSummary)
	let kind = str(tool.kind)

	// Diff / edit tools.
	let diffs = formatDiffs(tool, cwd)
	if (diffs) {
		let title = `edit ${diffs.files.join(', ')}${summary ? `: ${oneLine(summary)}` : ''}`
		let presentation = checked({ title, blocks: diffs.blocks, readOnly: false }, diffs.output)
		return {
			type: 'hosted_tool',
			id,
			name: rawName,
			input: rawInput,
			output: diffs.output,
			...(isError && { isError: true }),
			...(presentation && { presentation }),
		}
	}

	// Shell commands.
	if (rawName === 'run_command' || kind === 'execute') {
		let command = str(rawInput.CommandLine ?? rawInput.command)
		let output = stripAgyMeta(rawText(tool))
		let label = summary ?? (command ? oneLine(command.split('\n')[0]!) : (str(tool.title) ?? 'command'))
		let blocks: PresentationBlock[] = []
		if (command) blocks.push({ kind: 'code', language: 'sh', text: command })
		if (output && !isError) blocks.push({ kind: 'text', text: { from: 0, to: output.length } })
		let presentation = checked({ title: `bash ${oneLine(label)}`, blocks, readOnly: false }, output)
		return {
			type: 'hosted_tool',
			id,
			name: rawName,
			input: rawInput,
			output,
			...(isError && { isError: true }),
			...(presentation && { presentation }),
		}
	}

	// File reads.
	if (rawName === 'read_file' || rawName === 'view_file' || kind === 'read') {
		let file = str(rawInput.Path ?? rawInput.AbsolutePath ?? tool.locations?.[0]?.path)
		let start = typeof rawInput.StartLine === 'number' ? rawInput.StartLine : undefined
		let end = typeof rawInput.EndLine === 'number' ? rawInput.EndLine : undefined
		let range = start !== undefined ? `:${start}${end !== undefined ? `-${end}` : ''}` : ''
		let target = file ? `${shortPath(file, cwd)}${range}` : (str(tool.title) ?? rawName)
		let output = stripAgyMeta(rawText(tool))
		let blocks: PresentationBlock[] = output && !isError ? [{ kind: 'text', text: { from: 0, to: output.length } }] : []
		let presentation = checked({ title: `read ${oneLine(target)}`, blocks, readOnly: true }, output)
		return {
			type: 'hosted_tool',
			id,
			name: rawName,
			input: rawInput,
			output,
			...(isError && { isError: true }),
			...(presentation && { presentation }),
		}
	}

	// Searches, listings and other tools: read-only gets toolRead, others toolBash.
	let readOnly = isReadOnly(rawName, kind, rawInput)
	let output = stripAgyMeta(rawText(tool))
	let verb =
		rawName === 'grep_search'
			? 'grep'
			: rawName === 'find_by_name'
				? 'find'
				: rawName === 'list_dir'
					? 'list'
					: rawName === 'search_web'
						? 'search'
						: rawName
	let headArg =
		summary ??
		str(rawInput.Query ?? rawInput.query ?? rawInput.Pattern ?? rawInput.DirectoryPath ?? rawInput.SearchPath) ??
		str(tool.title)
	let title = headArg ? `${verb} ${oneLine(headArg)}` : verb
	let restInput = Object.fromEntries(Object.entries(rawInput).filter(([k]) => k !== 'toolSummary'))
	let blocks: PresentationBlock[] = []
	if (Object.keys(restInput).length && !readOnly)
		blocks.push({ kind: 'text', text: toolDetails.value(restInput).join('\n') })
	if (output && !isError) blocks.push({ kind: 'text', text: { from: 0, to: output.length } })
	let presentation = checked({ title, blocks, readOnly }, output)
	return {
		type: 'hosted_tool',
		id,
		name: rawName,
		input: rawInput,
		output,
		...(isError && { isError: true }),
		...(presentation && { presentation }),
	}
}

function diffs(tool: AcpTool): DiffInput[] {
	let input = tool.rawInput && typeof tool.rawInput === 'object' ? tool.rawInput : tool.args
	let created = tool.name === 'write_file' && !input?.Overwrite && !input?.Append
	return (tool.content ?? [])
		.filter((c: any) => c?.type === 'diff' && typeof c.path === 'string')
		.map((d: any) => ({
			path: d.path as string,
			oldText: d.oldText == null || (created && d.oldText === '') ? null : String(d.oldText),
			newText: d.newText == null ? null : String(d.newText),
		}))
}

function complete(
	sessionId: string,
	cwd: string,
	tool: AcpTool,
	mcpResults: Map<string, McpResult[]>,
	signal?: AbortSignal,
): { block: HostedToolBlock; ts?: string; record?: () => Promise<void>; commits?: CommitBlock[] } {
	let rawName = String(tool.name ?? '')
	let mcpName = rawName.startsWith(MCP_PREFIX) ? rawName.slice(MCP_PREFIX.length) : undefined
	let mcpResult = mcpName ? mcpResults.get(mcpName)?.shift() : undefined
	let block = agyCards.hosted(tool, cwd, mcpResult)
	let starts = [tool.startedAt, mcpResult?.startedAt, block.presentation?.calls?.[0]?.ts].filter(
		(s): s is string => typeof s === 'string' && s.length > 0,
	)
	let ts = starts.length ? starts.reduce((a, b) => (a < b ? a : b)) : undefined
	let ms = mcpResult?.ms ?? (ts ? Math.max(0, Date.now() - Date.parse(ts)) : undefined)
	if (ms !== undefined && !Number.isNaN(ms)) block.ms = ms
	let list = tool.status === 'completed' && !mcpName ? agyCards.diffs(tool) : []
	return {
		block,
		...(ts && { ts }),
		...(mcpResult?.commits?.length && { commits: mcpResult.commits }),
		...(list.length && {
			record: async () => {
				try {
					await fileChanges.record({ sessionId, cwd, callId: block.id }, list, signal)
				} catch (e: any) {
					diag.log(`agy file-changes ${sessionId}: ${e?.message ?? e}`)
				}
			},
		}),
	}
}

function isShellTool(tool: AcpTool): boolean {
	let rawName = String(tool.name ?? '')
	return !rawName.startsWith(MCP_PREFIX) && (rawName === 'run_command' || tool.kind === 'execute')
}

function shellCommand(tool: AcpTool): string | undefined {
	let rawInput =
		tool.rawInput && typeof tool.rawInput === 'object'
			? tool.rawInput
			: tool.args && typeof tool.args === 'object'
				? tool.args
				: undefined
	return str(rawInput?.CommandLine ?? rawInput?.command)
}

// Tracks native agy shell commands across one turn so commits made via
// run_command emit Commit cards, run commits.committed hooks, and notify
// other tabs just like Hal's bash tool.
function tracker(sessionId: string, cwd: string, signal?: AbortSignal): ToolTracker {
	let log: string | undefined
	let fallbackSize = 0
	let fallbackStart = Date.now()
	let watches = new Map<string, CommitWatch>()

	let snapshot = () => {
		if (!log) return
		try {
			fallbackSize = commits.logSize(log)
			fallbackStart = Date.now()
		} catch (e: any) {
			diag.log(`agy commits ${sessionId}: ${e?.message ?? e}`)
		}
	}

	return {
		async ready() {
			try {
				log = await fileChanges.headLog(cwd)
			} catch (e: any) {
				diag.log(`agy commits ${sessionId}: ${e?.message ?? e}`)
			}
			snapshot()
		},
		update(tool: AcpTool) {
			if (!log || !isShellTool(tool)) return
			let id = str(tool.toolCallId)
			if (!id) return
			let watch = watches.get(id)
			if (!watch) {
				try {
					watch = commits.beginSync(sessionId, cwd, log, id, fallbackSize, fallbackStart)
					watches.set(id, watch)
				} catch (e: any) {
					diag.log(`agy commits ${sessionId}: ${e?.message ?? e}`)
					return
				}
			}
			let cmd = shellCommand(tool)
			if (cmd) watch.command = cmd
		},
		complete(tool: AcpTool, mcpResults: Map<string, McpResult[]>) {
			let res = agyCards.complete(sessionId, cwd, tool, mcpResults, signal)
			let id = str(tool.toolCallId) ?? res.block.id
			let watch = watches.get(id)
			if (watch) watches.delete(id)
			if (!watch && log && isShellTool(tool)) {
				try {
					watch = commits.beginSync(sessionId, cwd, log, id, fallbackSize, fallbackStart)
				} catch (e: any) {
					diag.log(`agy commits ${sessionId}: ${e?.message ?? e}`)
				}
			}
			if (watch) {
				watch.command = shellCommand(tool) ?? watch.command
				watch.output = res.block.output
			} else if (!watches.size) {
				snapshot()
			}
			let mcpCommits = res.commits
			if (!res.record && !watch && !mcpCommits?.length) return { block: res.block, ...(res.ts && { ts: res.ts }) }
			return {
				block: res.block,
				...(res.ts && { ts: res.ts }),
				record: async () => {
					if (res.record) await res.record()
					if (mcpCommits?.length) {
						await fileChanges.waitForCall(sessionId, res.block.id, signal)
						commits.cards(sessionId, mcpCommits)
					}
					if (watch) {
						try {
							await fileChanges.waitForCall(sessionId, res.block.id, signal)
							let { lines, commits: made } = await commits.finish(watch)
							if (made.length) commits.cards(sessionId, made)
							let shown = new Set(made.flatMap((c) => [...(c.lines ?? []), ...(c.tags ?? [])]))
							let errs = lines.filter((l) => !shown.has(l))
							if (errs.length) {
								let text = errs.join('\n')
								let { n, ts } = history.append(sessionId, { type: 'output', text, error: true })
								host.broadcast(sessionId, { type: 'output', sessionId, text, error: true, n, ts })
							}
						} catch (e: any) {
							diag.log(`agy commits ${sessionId}: ${e?.message ?? e}`)
						} finally {
							commits.state.active.delete(watch)
							snapshot()
						}
					}
				},
			}
		},
		dispose() {
			for (let watch of watches.values()) commits.state.active.delete(watch)
			watches.clear()
		},
	}
}

export const agyCards = { hosted, stripAgyMeta, diffs, complete, tracker }
