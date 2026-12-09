// /login claude [name]: creates an owner-only Claude Code login folder
// under <home>/secrets/claude-sdk/<name>/ and records it in auth.ason,
// so Hal runs Claude subscriptions through the official Agent SDK and
// never collects, reads or stores claude.ai tokens. Also holds
// login.save(), shared with /login chatgpt (login-chatgpt.ts).

import { chmodSync, existsSync, mkdirSync } from 'fs'
import { join } from 'path'
import { auth, type Kind } from './auth.ts'
import { limits } from './limits.ts'
import { liveFiles } from './live-file.ts'
import { paths } from './paths.ts'
import { secrets } from './secrets.ts'

type Entry = Record<string, any>

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

function validName(name: string): boolean {
	return NAME_RE.test(name)
}

// Path to the bundled Claude Code CLI binary shipped by the Agent SDK's
// platform optional dependency, or 'claude' if not found locally.
function claudeBinary(): string {
	let base = join(paths.repoRoot(), 'node_modules', '@anthropic-ai')
	let plat = process.platform
	let arch = process.arch
	let ext = plat === 'win32' ? '.exe' : ''
	for (let suffix of [`${plat}-${arch}`, `${plat}-${arch}-musl`]) {
		let candidate = join(base, `claude-agent-sdk-${suffix}`, `claude${ext}`)
		if (existsSync(candidate)) return candidate
	}
	return 'claude'
}

// Quotes a path for POSIX shells only when needed.
function shellQuote(value: string): string {
	return /^[\w./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

// Adds the login to this home's credentials file as a `kind` account,
// replacing the entry with the same identity (anthropic: claudeSdk,
// openai: ChatGPT accountId); creates the file (0600) if there is none.
function save(entry: Entry, kind: Kind = 'anthropic'): void {
	let path = paths.authFile()
	let created = !existsSync(path)
	let data: Entry = created ? secrets.file(path, {}, { watch: false }) : auth.store()
	let old = data[kind]
	let list: Entry[] = old === undefined ? [] : Array.isArray(old) ? old : [old]
	let id = entry.claudeSdk ? 'claudeSdk' : kind === 'openai' ? 'accountId' : 'email'
	let same = entry[id] ? list.findIndex((e) => e?.[id] === entry[id]) : -1
	if (same >= 0) list[same] = { ...list[same], ...entry }
	else list.push(entry)
	data[kind] = list.length === 1 ? list[0] : list
	liveFiles.save(data)
	if (created) liveFiles.close(data)
	// The name auth.all gives this account; its old limits no longer hold.
	let i = same >= 0 ? same : list.length - 1
	limits.forget(kind, auth.accountName(kind, list[i] ?? {}, i))
}

// Creates the login folder (0700), records the account in auth.ason,
// clears any stale broken mark, and returns the exact sign-in command.
function setup(rawName: string): { name: string; dir: string; command: string } {
	let name = rawName.trim()
	if (!validName(name))
		throw new Error(
			`invalid Claude account name ${JSON.stringify(name)}: use 1-64 letters, digits, '.', '_' or '-' starting with a letter or digit`,
		)
	paths.init()
	let parent = paths.claudeSdkDir()
	mkdirSync(parent, { recursive: true, mode: 0o700 })
	chmodSync(parent, 0o700)
	let dir = paths.claudeSdkDir(name)
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	chmodSync(dir, 0o700)
	let entry = { claudeSdk: name }
	login.save(entry, 'anthropic')
	let fp = auth.fingerprint(entry)
	auth.state.broken.delete(fp)
	for (let key of auth.state.told) if (key.endsWith(` ${fp}`)) auth.state.told.delete(key)
	auth.state.logins++
	let command = `CLAUDE_CONFIG_DIR=${shellQuote(dir)} ${shellQuote(login.claudeBinary())} auth login`
	return { name, dir, command }
}

export const login = {
	validName,
	claudeBinary,
	setup,
	save,
}
