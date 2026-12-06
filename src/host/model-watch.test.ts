import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { settings } from '../common/settings.ts'
import { modelWatch } from './model-watch.ts'
import { modelsDev } from './models-dev.ts'
import { paths } from './paths.ts'
import { provider, type Provider } from './provider.ts'
import { sessions } from './sessions.ts'
import { tabs } from './tabs.ts'
import { warnings } from './warnings.ts'

// Built-in models.dev watch (task jst): added models and removed models in
// active use (open tabs or the default model) reach the user; a first check,
// a new provider, and unused removals stay quiet.

const savedHome = paths.state.home
const origProviders = provider.state.providers
const origRaw = settings.state.raw
let home = ''
const fake = { request: () => ({ url: '', headers: {}, body: {} }), parse: async function* () {} } as Provider
const catalog = (ids: string[]) => ({ acme: Object.fromEntries(ids.map((id) => [id, { name: id }])) }) as any

beforeEach(() => {
	home = mkdtempSync(`${tmpdir()}/hal-model-watch-`)
	paths.state.home = home
	paths.init()
	provider.state.providers = { acme: fake }
	settings.state.raw = {}
	warnings.state.held = []
})

afterEach(() => {
	tabs.reset()
	sessions.closeAll()
	provider.state.providers = origProviders
	settings.state.raw = origRaw
	modelsDev.state.catalog = null
	warnings.state.held = []
	paths.state.home = savedHome
	rmSync(home, { recursive: true, force: true })
})

test('omits unused removed models after the first check', () => {
	modelsDev.state.catalog = catalog(['a', 'b'])
	modelsDev.state.path = modelsDev.file()
	expect(modelWatch.check()).toEqual([])
	expect(warnings.state.held).toEqual([])
	modelsDev.state.catalog = catalog(['b', 'c'])
	expect(modelWatch.check()).toEqual([])
	expect(warnings.state.held).toEqual([{ type: 'warning', text: 'models.dev: new acme/c' }])
	warnings.state.held = []
	modelsDev.state.catalog = catalog(['c'])
	expect(modelWatch.check()).toEqual([])
	expect(warnings.state.held).toEqual([])
})

test('reports removed models only when used by an open tab or the default model', () => {
	settings.state.raw = { model: 'acme/a:high' }
	let tab = sessions.create({ cwd: home, model: 'acme/b' }).id
	tabs.file().open.push(tab)
	sessions.create({ cwd: home, model: 'acme/c' })
	modelsDev.state.catalog = catalog(['a', 'b', 'c', 'd'])
	modelsDev.state.path = modelsDev.file()
	modelWatch.check()
	modelsDev.state.catalog = catalog(['d', 'e'])
	expect(modelWatch.check()).toEqual(['acme/a', 'acme/b'])
	expect(warnings.state.held).toEqual([{ type: 'warning', text: 'models.dev: new acme/e; removed acme/a, acme/b' }])
})

test('checks at the same random time every 12 hours', () => {
	let { offsetMs } = modelWatch.load()
	let at = modelWatch.next(0)
	expect(at).toBe(offsetMs || modelWatch.periodMs)
	expect(modelWatch.next(at)).toBe(at + modelWatch.periodMs)
})
