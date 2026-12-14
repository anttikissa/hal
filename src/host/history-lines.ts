// Keep history readable while preserving complete tool results for replay.
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { ason } from '../common/ason.ts'
import type { ToolResultBlock } from '../common/blocks.ts'
import { lines } from '../common/lines.ts'
import type { HistoryRecord } from '../common/replay.ts'
import { historyCheck } from './history-check.ts'

function digest(text: string): string {
	return createHash('sha256').update(text).digest('hex').slice(0, 24)
}

function encode(path: string, record: HistoryRecord): string {
	if (record.type !== 'user') return lines.encode(record)
	let blocks = record.blocks.map((block) => {
		if (block.type !== 'tool_result') return block
		let { type, id, ...result } = block
		let text = lines.encode(result)
		let blob = digest(text)
		let dir = `${dirname(path)}/blobs`
		let file = `${dir}/${blob}.ason`
		if (!existsSync(file)) {
			mkdirSync(dir, { recursive: true, mode: 0o700 })
			writeFileSync(file, text, { flag: 'wx', mode: 0o600 })
		} else if (readFileSync(file, 'utf8') !== text) throw new Error(`Conflicting tool result: ${file}`)
		return { type, id, blob }
	})
	return lines.encode({ ...record, blocks })
}

function decode(path: string, value: unknown): HistoryRecord {
	let record = value as HistoryRecord
	if (record?.type === 'user') {
		for (let block of record.blocks) {
			if (block.type !== 'tool_result' || !('blob' in block)) continue
			let { blob } = block
			if (typeof blob !== 'string' || !/^[a-f0-9]{24}$/.test(blob)) throw new Error('invalid tool result reference')
			let file = `${dirname(path)}/blobs/${blob}.ason`
			let text = readFileSync(file, 'utf8')
			if (digest(text) !== blob) throw new Error(`Corrupt tool result: ${file}`)
			let result = ason.parse(text) as ToolResultBlock
			if (typeof result?.output !== 'string') throw new Error(`Invalid tool result: ${file}`)
			delete block.blob
			Object.assign(block, result)
		}
	}
	return historyCheck.check(record)
}

function parse(path: string, text: string, offset: number): HistoryRecord {
	try {
		let record = decode(path, ason.parse(text))
		record.n ??= offset + 1
		return record
	} catch (e: any) {
		throw new Error(`${path}: malformed history: ${e?.message ?? e}`)
	}
}

function tail(path: string, text: string, offset: number): HistoryRecord | undefined {
	let value: unknown
	try {
		value = ason.parse(text)
	} catch {
		return undefined
	}
	let record = decode(path, value)
	record.n ??= offset + 1
	return record
}

export const historyLines = { encode, decode, parse, tail }
