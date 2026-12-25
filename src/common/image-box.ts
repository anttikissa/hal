// Reserves a transcript picture's exact space before it loads, so loading
// it never moves the text being read (task tzg). Its height limit matches
// `.Card.image img` in index.html.
function style(image: { width?: number; height?: number }): string | undefined {
	let { width, height } = image
	return width && height
		? `aspect-ratio: ${width} / ${height}; width: min(${width}px, ${(24 * width) / height}rem)`
		: undefined
}

export const imageBox = { style }
