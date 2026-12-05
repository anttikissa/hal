// Subscription usage windows as clients show them (tasks ab, 5f): a
// window's length and a reset time in 24-hour local time, with the day
// when it is not today.

// A window's length in minutes from its name (5h, 7d, 300m); none for
// a name without one (primary).
function minutes(name: string): number | undefined {
	let m = /^(\d+)([mhdw])$/.exec(name)
	return m ? Number(m[1]) * { m: 1, h: 60, d: 1440, w: 10080 }[m[2] as 'm' | 'h' | 'd' | 'w'] : undefined
}

// "23:39", or "07:59 on 3 Oct" when not today, in timeZone (default local).
function reset(at: string, now = Date.now(), timeZone?: string): string {
	let date = new Date(at)
	let time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone })
	let day = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone })
	return day(date) === day(new Date(now)) ? time : `${time} on ${day(date)}`
}

const isoFormatters = new Map<string, Intl.DateTimeFormat>()
function isoFormatter(timeZone: string): Intl.DateTimeFormat | undefined {
	let cached = isoFormatters.get(timeZone)
	if (cached) return cached
	try {
		let fmt = new Intl.DateTimeFormat('en-US', {
			timeZone,
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
			fractionalSecondDigits: 3,
			hourCycle: 'h23',
			timeZoneName: 'longOffset',
		})
		if (isoFormatters.size > 64) isoFormatters.clear()
		isoFormatters.set(timeZone, fmt)
		return fmt
	} catch {
		return undefined
	}
}

// ISO-8601 timestamp with milliseconds in `timeZone`'s offset, or UTC when none.
function iso(at: string | number, timeZone?: string): string {
	let d = new Date(at)
	if (Number.isNaN(d.getTime())) return String(at)
	let fmt = timeZone ? isoFormatter(timeZone) : undefined
	if (!fmt) return d.toISOString()
	let parts = fmt.formatToParts(d)
	let part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? ''
	let offset = part('timeZoneName').replace(/^GMT/, '') || 'Z'
	return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}:${part('second')}.${part('fractionalSecond')}${offset}`
}

// Windows that cannot bind: another window is full until at least as
// late (a full 7d makes the 5h moot). Status lines leave them out.
function moot(windows: { name: string; used: number; resets?: string }[]): Set<string> {
	let end = (w: { resets?: string }) => (w.resets ? Date.parse(w.resets) : Infinity)
	return new Set(
		windows.filter((w) => windows.some((o) => o !== w && o.used >= 100 && end(o) >= end(w))).map((w) => w.name),
	)
}

export const usageWindows = { minutes, reset, iso, moot }
