// Prepare request images before mapping history. Convert only to meet a real limit.
import { mkdir, readFile, rename, writeFile } from 'fs/promises'
import { statSync } from 'fs'
import { blocks, type Message } from '../common/blocks.ts'
import { imageDimensions } from '../common/image-dimensions.ts'
import { tokenEstimates } from '../common/token-estimates.ts'
import { blobs } from './blobs.ts'
import { modelsDev } from './models-dev.ts'
import { paths } from './paths.ts'
import { pruning } from './pruning.ts'
import { provider, type ProviderImage } from './provider.ts'

export type ImageFormat = 'webp' | 'jpeg'

async function prepareOne(
	id: string,
	blob: string,
	edge: number,
	cap: number,
	format: ImageFormat,
): Promise<ProviderImage | undefined> {
	let found = blobs.find(id, blob)
	if (!found) return
	let { mediaType } = found
	let bytes = await readFile(found.path)
	let size = Number.isFinite(edge) ? imageDimensions.read(bytes, mediaType) : undefined
	let side = size ? Math.max(size.width, size.height) : 0
	if (side > edge || bytes.length > cap) {
		let dir = paths.sessionDir(id) + '/shrunk'
		let path = dir + '/' + [blob, edge, cap, format].join('-')
		if (await Bun.file(path).exists()) bytes = await readFile(path)
		else {
			let scale = Math.min(edge, side || 2576)
			let render = (limit: number, lossless: boolean) => {
				let img = new Bun.Image(bytes)
				if (limit) img = img.resize(limit, limit, { fit: 'inside' })
				return (
					format === 'jpeg' ? img.jpeg({ quality: 85 }) : img.webp(lossless ? { lossless: true } : { quality: 85 })
				).bytes()
			}
			let out = await render(side > edge ? edge : 0, true)
			if (out.length > cap && format === 'webp') out = await render(side > edge ? edge : 0, false)
			while (out.length > cap && scale > 1) {
				scale = Math.max(1, Math.floor(scale * 0.7))
				out = await render(scale, false)
			}
			if (out.length > cap) throw new Error('Cannot fit image ' + blob + ' in ' + cap + ' bytes')
			bytes = Buffer.from(out)
			await mkdir(dir, { recursive: true, mode: 0o700 })
			let tmp = path + '.' + crypto.randomUUID()
			await writeFile(tmp, bytes)
			await rename(tmp, path)
		}
		mediaType = 'image/' + format
	}
	return { mediaType, data: bytes.toString('base64') }
}

async function prepare(
	id: string,
	model: string,
	messages: Message[],
	overhead: number,
	retryLimit?: number,
	signal?: AbortSignal,
) {
	let name = blocks.parseModelId(model)?.provider
	if (name && provider.state.providers[name]?.externalContext) return (blob: string) => blobs.image(id, blob)
	let adapter = name && provider.state.providers[name]?.imageProtocol
	if (adapter === false) return () => undefined
	let images = messages.flatMap((m) =>
		m.role === 'user'
			? m.blocks.flatMap((b) => (b.type === 'image' ? [b] : b.type === 'tool_result' ? blocks.resultImages(b) : []))
			: [],
	)
	if (!images.length) return () => undefined
	let limit = retryLimit ?? pruning.maxBytes(model)
	let cap =
		retryLimit !== undefined || pruning.estimateBytes(id, messages, overhead, model) > limit
			? Math.max(
					64000,
					Math.floor(((limit - tokenEstimates.characters(messages, overhead)) * 0.7) / Math.max(1, images.length)),
				)
			: Infinity
	let protocol =
		adapter || (name === 'opencode-go' ? (modelsDev.info(model)?.npm ?? '@ai-sdk/openai').split('/').pop() : name)
	let anthropic = protocol === 'anthropic'
	let format: ImageFormat =
		anthropic || protocol === 'openai' || protocol === 'gemini' || protocol === 'google' ? 'webp' : 'jpeg'
	let ready = new Map<string, ProviderImage | undefined>()
	for (let blob of new Set(images.map((i) => i.blob))) {
		signal?.throwIfAborted()
		ready.set(
			blob,
			await imageFit.prepareOne(
				id,
				blob,
				anthropic ? 2576 : Infinity,
				anthropic ? Math.min(cap, 3750000) : cap,
				format,
			),
		)
	}
	return (blob: string) => ready.get(blob)
}
function wireBytes(id: string, blob: string, _model?: string) {
	let found = blobs.find(id, blob)
	return found ? statSync(found.path).size : 0
}
export const imageFit = { prepareOne, prepare, wireBytes }
