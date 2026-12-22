// Browser diagnostics that help debug the page without leaking anything:
// structure only, never text, URLs or identifiers.
export const diagnosticKinds = [
	'start',
	'error',
	'rejection',
	'pointer',
	'click',
	'settled',
	'manual',
	'visibility',
	'pageshow',
	'focus',
	'connection',
	'event',
	'key',
	'load',
	'pointerup',
	'pointercancel',
	'disabled',
	'send',
	'outcome',
	'longtask',
	'touchstart',
	'touchend',
	'touchcancel',
	'scroll',
] as const
// Most entries in one report; the page drops the oldest beyond it.
export const diagnosticLimit = 128
// The tapped element and two ancestors as tag.class chains, e.g.
// "button.go < div.actions < form.Composer": structure, never text.
export const diagnosticTarget = /^[a-z0-9 ._<-]{1,200}$/i
export const diagnosticDetails = [
	'other',
	'tabs',
	'composer',
	'card',
	'joining',
	'connected',
	'disconnected',
	'visible',
	'hidden',
	'Error',
	'TypeError',
	'ReferenceError',
	'SyntaxError',
	'RangeError',
	'DOMException',
	'snapshot',
	'state',
	'inbox',
	'meta',
	'attached',
	'models',
	'settings',
	'warning',
	'rejected',
	'ack',
	'go',
	'turn-start',
	'turn-end',
	'turn-stats',
	'stream',
	'tool-output',
	'tool-results',
	'prompt',
	'history',
	'question',
	'answer',
	'command',
	'output',
	'divider',
	'completions',
	'notice',
	'draft',
	'auth',
	'model-names',
	'find-results',
	'body',
	'button',
	'link',
	'field',
	'dialog',
	'selected',
	'requested',
	'ready',
	'tail',
	'built',
	'encoded',
	'parsed',
	'applied',
	'frame',
	'send',
	'steer',
	'queue',
	'run',
	'save',
	'pause',
	'continue',
	'nudge',
	'attach',
	'queue-edit',
	'upload',
	'client-command',
	'submitted',
	'refused',
	'empty',
	'edited',
	'movement',
	'mutation',
	'restore',
	'bottom',
	'first',
	'start',
] as const
export type DiagnosticKind = (typeof diagnosticKinds)[number]
export type DiagnosticDetail = (typeof diagnosticDetails)[number]
export type Breadcrumb = {
	at: number
	kind: DiagnosticKind
	detail: DiagnosticDetail
	line?: number
	column?: number
	ms?: number
	bytes?: number
	tab?: number
	x?: number
	y?: number
	target?: string
	following?: boolean
	gap?: number
	viewportHeight?: number
}
// heap: the page's JS heap in MiB (Chrome only, coarse: web/memory.ts).
export const diagnosticNumbers = [
	'tab',
	'renderedTab',
	'tabs',
	'cached',
	'items',
	'width',
	'height',
	'viewportHeight',
	'viewportTop',
	'scrollTop',
	'lag',
	'appHeight',
	'heap',
	'dropped',
] as const
export const diagnosticBooleans = [
	'live',
	'following',
	'modal',
	'form',
	'connected',
	'visible',
	'focused',
	'standalone',
	'composerFocused',
] as const
export type DiagnosticContext = Partial<
	Record<(typeof diagnosticNumbers)[number], number> & Record<(typeof diagnosticBooleans)[number], boolean>
>
export type BrowserReport = {
	page: string
	version: string
	at: number
	context: DiagnosticContext
	entries: Breadcrumb[]
}
