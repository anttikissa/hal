// Make typed IDs from a creation timestamp and two random Crockford characters.
const alphabet = '0123456789abcdefghjkmnpqrstvwxyz'
let last = 0

export function tid(type: string): string {
	last = Math.max(Date.now(), last + 1)
	let time = ''
	for (let t = last, i = 0; i < 9; i++, t = Math.floor(t / 32)) time = alphabet[t % 32] + time
	let bytes = crypto.getRandomValues(new Uint8Array(2))
	return type + time + alphabet[bytes[0]! & 31] + alphabet[bytes[1]! & 31]
}
