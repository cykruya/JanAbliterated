// Converts the screenshots to what MSHTML shows, at a size that fits the pane.
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { fail } from './report.mjs'

const MAX_WIDTH = 900

/** The Lucide icons (ISC licence) the pages use inline, as SVG bodies. */
export const ICONS = {
  Settings:
    '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  Plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  Bookmark: '<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/>',
  SquareTerminal: '<path d="m7 11 2-2-2-2"/><path d="M11 13h4"/><rect width="18" height="18" x="3" y="3" rx="2" ry="2"/>',
}

const iconSvg = (body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#333" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`

export async function writeIcons(outDir) {
  const files = []
  for (const [name, body] of Object.entries(ICONS)) {
    const file = `images/icon-${name.toLowerCase()}.png`
    await sharp(Buffer.from(iconSvg(body)), { density: 192 })
      .resize(32, 32)
      .png({ compressionLevel: 9 })
      .toFile(path.join(outDir, file))
    files.push(file)
  }
  return files
}

/**
 * Convert one image. `crop` cuts a part out of the original first, `width`
 * scales the result down further than the page width does.
 * @returns `{src, width, height}`, or null after reporting a problem.
 */
async function convert(root, outDir, name, { file, crop, width }) {
  const source = path.join(root, file)
  let image = sharp(source, { limitInputPixels: false })
  if (crop) {
    const [left, top, w, h] = crop
    image = image.extract({ left, top, width: w, height: h })
  }
  // Two steps: sharp scales before it flattens if both are in one pipeline.
  const { data, info } = await image
    .flatten({ background: '#fff' })
    .png({ compressionLevel: 0 })
    .toBuffer({ resolveWithObject: true })
  const sized = sharp(data).resize({
    width: Math.min(width ?? info.width, info.width, MAX_WIDTH),
  })
  const png = await sized
    .clone()
    .png({ palette: true, colours: 256, effort: 10, compressionLevel: 9 })
    .toBuffer({ resolveWithObject: true })
  const jpg = await sized.clone().jpeg({ quality: 85, mozjpeg: true }).toBuffer()
  // PNG keeps text sharp; only photo-like pictures are worth a JPEG.
  const useJpg = png.data.length > 150_000 && jpg.length * 2 < png.data.length
  const src = `images/${name}.${useJpg ? 'jpg' : 'png'}`
  fs.writeFileSync(path.join(outDir, src), useJpg ? jpg : png.data)
  return { src, width: png.info.width, height: png.info.height }
}

/**
 * Convert every requested image once.
 * @param requests list of `{key, where, file, crop, width}`
 * @returns map from `key` to `{src, width, height}`
 */
export async function convertImages(root, outDir, requests) {
  const done = new Map()
  const names = new Map()
  for (const r of requests) {
    if (done.has(r.key)) continue
    done.set(r.key, null)
    if (!/\.(png|jpe?g|gif|webp)$/i.test(r.file) || !fs.existsSync(path.join(root, r.file))) {
      fail(r.where, `missing or unusable image ${r.file}`)
      continue
    }
    const base = path.posix
      .basename(r.file)
      .replace(/\.[^.]+$/, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
    const count = (names.get(base) ?? 0) + 1
    names.set(base, count)
    try {
      done.set(r.key, await convert(root, outDir, count > 1 ? `${base}-${count}` : base, r))
    } catch (e) {
      fail(r.where, `image ${r.key}: ${e.message}`)
    }
  }
  return done
}
