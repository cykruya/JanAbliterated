// Reads a finished .chm far enough to check it: the file list and the options
// record. Both are stored uncompressed, so this needs no LZX decoder.
import fs from 'node:fs'

/** `{language, fullText, files: Map(lower-case path -> size)}` */
export function readChm(file) {
  const b = fs.readFileSync(file)
  const u32 = (at) => b.readUInt32LE(at)
  const u64 = (at) => Number(b.readBigUInt64LE(at))
  if (b.toString('latin1', 0, 4) !== 'ITSF') throw new Error(`${file} is not a CHM file`)
  const directory = u64(0x48)
  const content = u64(0x58)
  if (b.toString('latin1', directory, directory + 4) !== 'ITSP')
    throw new Error(`${file} has no directory`)
  const chunkSize = u32(directory + 0x10)
  const chunks = directory + u32(directory + 0x08)

  const files = new Map()
  let system
  let at
  const packed = () => {
    let n = 0
    for (;;) {
      const byte = b[at++]
      n = n * 128 + (byte & 0x7f)
      if (byte < 0x80) return n
    }
  }
  const NONE = 0xffffffff
  for (let chunk = u32(directory + 0x20); chunk !== NONE; ) {
    const start = chunks + chunk * chunkSize
    if (b.toString('latin1', start, start + 4) !== 'PMGL')
      throw new Error(`${file} has a damaged directory`)
    const end = start + chunkSize - u32(start + 4)
    at = start + 0x14
    while (at < end) {
      const length = packed()
      const name = b.toString('utf8', at, (at += length))
      const section = packed()
      const offset = packed()
      const size = packed()
      files.set(name.toLowerCase(), size)
      if (name === '/#SYSTEM' && section === 0)
        system = b.subarray(content + offset, content + offset + size)
    }
    chunk = u32(start + 0x10)
  }

  let language
  let fullText
  // A version number, then records: code, length, data. Code 4 holds the
  // language, a double-byte flag and the full-text search flag.
  for (let p = 4; system && p + 4 <= system.length; ) {
    const code = system.readUInt16LE(p)
    const length = system.readUInt16LE(p + 2)
    if (code === 4) {
      language = system.readUInt32LE(p + 4)
      fullText = system.readUInt32LE(p + 12) === 1
    }
    p += 4 + length
  }
  return { language, fullText, files }
}
