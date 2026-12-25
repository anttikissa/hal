// A picture in the transcript, in a box of its final size from the start,
// so loading it never moves the text being read (task tzg).
import type { ImageBlock } from '../../common/blocks.ts'
import { imageBox } from '../../common/image-box.ts'
import { app } from '../app.ts'
import { hrefs } from '../hrefs.ts'

export function CardPicture(props: {
	session: string
	picture: Pick<ImageBlock, 'blob' | 'width' | 'height'>
	alt: string
}) {
	let url = () => hrefs.blobUrl(props.session, props.picture.blob)
	return (
		<a href={url()} target="_blank" rel="noopener">
			<img
				src={url()}
				alt={props.alt}
				style={imageBox.style(props.picture)}
				loading="lazy"
				decoding="async"
				onError={app.imageFailed}
			/>
		</a>
	)
}
