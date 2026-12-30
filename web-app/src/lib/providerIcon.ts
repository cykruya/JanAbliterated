/** Large enough for a screen with a high resolution. */
const SIZE = 96

const loaded = <T extends FileReader | HTMLImageElement>(
  target: T,
  start: (target: T) => void
) =>
  new Promise<T>((resolve, reject) => {
    target.onload = () => resolve(target)
    target.onerror = () => reject(new Error('This is no image.'))
    start(target)
  })

/**
 * The image in a file as a small PNG in a data URL, so that it is kept with the other
 * settings and does not depend on the file.
 */
export async function iconFromFile(file: File): Promise<string> {
  const { result } = await loaded(new FileReader(), (reader) =>
    reader.readAsDataURL(file)
  )
  const image = await loaded(new Image(), (image) => {
    image.src = result as string
  })
  // A drawing may have no size of its own.
  const width = image.naturalWidth || SIZE
  const height = image.naturalHeight || SIZE
  const scale = SIZE / Math.max(width, height)
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = SIZE
  const context = canvas.getContext('2d')
  if (!context) throw new Error('The image cannot be drawn.')
  context.imageSmoothingQuality = 'high'
  context.drawImage(
    image,
    (SIZE - width * scale) / 2,
    (SIZE - height * scale) / 2,
    width * scale,
    height * scale
  )
  return canvas.toDataURL('image/png')
}
