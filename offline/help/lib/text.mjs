// Text helpers. Everything written to disk is plain ASCII: the pages declare
// UTF-8 but spell other characters as numeric entities, and the contents and
// index files, which HTML Help reads in the system code page, use look-alikes.
const LOOKALIKE = {
  '\u00a0': ' ',
  '\u2010': '-',
  '\u2011': '-',
  '\u2012': '-',
  '\u2013': '-',
  '\u2014': '-',
  '\u2018': "'",
  '\u2019': "'",
  '\u201c': '"',
  '\u201d': '"',
  '\u2026': '...',
  '\u2192': '->',
  '\u00d7': 'x',
}

export const escapeHtml = (s) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/[^\x00-\x7f]/gu, (c) => `&#${c.codePointAt(0)};`)

/** ASCII version of a title; throws on characters it has no look-alike for. */
export function asciiTitle(s) {
  return s
    .replace(/[^\x00-\x7f]/gu, (c) => {
      if (c in LOOKALIKE) return LOOKALIKE[c]
      throw new Error(`"${s}" has no plain ASCII form (${c})`)
    })
    .replace(/\s+/g, ' ')
    .trim()
}
