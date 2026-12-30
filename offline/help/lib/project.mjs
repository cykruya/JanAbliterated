// Writes the HTML Help project: options, window, contents and index.
import fs from 'node:fs'
import path from 'node:path'
import { topicOf } from './pages.mjs'
import { escapeHtml } from './text.mjs'

export const NAME = 'jan-help'
const TITLE = 'JanAbliterated Help'
const HOME = 'index.html'

// Navigation pane: three-pane window, contents follows the topic, search tab
// with the advanced options, window size remembered.
const PANE = 0x20 | 0x100 | 0x400 | 0x20000 | 0x40000
// Toolbar: Hide/Show, Back, Forward, Home, Print.
const BUTTONS = 0x2 | 0x4 | 0x8 | 0x40 | 0x2000

const hex = (n) => `0x${n.toString(16)}`

const param = (name, value) =>
  `<param name="${name}" value="${escapeHtml(value)}">`

const sitemap = (body, properties = '') => `<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML//EN">
<HTML>
<HEAD>
<meta name="GENERATOR" content="Jan help build">
</HEAD><BODY>
${properties}${body}</BODY></HTML>
`

function contents(tree) {
  const list = (nodes) =>
    `<UL>\n${nodes
      .map((n) => {
        const local = n.page ? `\n${param('Local', topicOf(n.page))}` : ''
        const entry = `<LI><OBJECT type="text/sitemap">\n${param('Name', n.title)}${local}\n</OBJECT>\n`
        return entry + (n.children?.length ? list(n.children) : '')
      })
      .join('')}</UL>\n`
  // "Folder" pictures are books; the styles are lines, buttons, lines at root.
  const properties = `<OBJECT type="text/site properties">\n${param('Window Styles', '0x800025')}\n</OBJECT>\n`
  return sitemap(list(tree), properties)
}

/** Page titles and second-level headings, sorted; shared ones list each page. */
function index(pages) {
  const entries = new Map()
  const add = (keyword, title, local) => {
    const key = keyword.toLowerCase()
    if (!entries.has(key)) entries.set(key, { keyword, targets: [] })
    const { targets } = entries.get(key)
    if (!targets.some((t) => t.local === local)) targets.push({ title, local })
  }
  for (const p of pages) {
    const topic = topicOf(p.rel)
    add(p.title, p.title, topic)
    for (const h of p.headings)
      if (h.depth === 2 && h.text.toLowerCase() !== p.title.toLowerCase())
        add(h.text, p.title, `${topic}#${h.id}`)
  }
  const sorted = [...entries.values()].sort((a, b) =>
    a.keyword.localeCompare(b.keyword, 'en', { sensitivity: 'base' })
  )
  const body = sorted
    .map(
      ({ keyword, targets }) =>
        `<LI><OBJECT type="text/sitemap">\n${param('Name', keyword)}\n${targets
          .map((t) => `${param('Name', t.title)}\n${param('Local', t.local)}`)
          .join('\n')}\n</OBJECT>\n`
    )
    .join('')
  return { text: sitemap(`<UL>\n${body}</UL>\n`), count: sorted.length }
}

function options(files) {
  const window = [
    `"${TITLE}"`,
    `"${NAME}.hhc"`,
    `"${NAME}.hhk"`,
    `"${HOME}"`, // default topic
    `"${HOME}"`, // Home button
    '',
    '',
    '',
    '', // no Jump buttons
    hex(PANE),
    '280', // navigation pane width
    hex(BUTTONS),
    '[80,60,1180,820]',
    '',
    '',
    '',
    '0', // navigation pane open
    '0', // on the Contents tab
    '0', // tabs on top
    '0',
  ].join(',')
  return `[OPTIONS]
Compatibility=1.1 or later
Compiled file=${NAME}.chm
Contents file=${NAME}.hhc
Index file=${NAME}.hhk
Default Window=main
Default topic=${HOME}
Default Font=Segoe UI,9,0
Display compile progress=No
Full-text search=Yes
Binary TOC=No
Binary Index=No
Language=0x409 English (United States)
Title=${TITLE}

[WINDOWS]
main=${window}

[FILES]
${files.join('\n')}
`
}

/**
 * Write jan-help.hhp/.hhc/.hhk into `dir`.
 * @param files everything to compile in, relative to `dir`, `/`-separated
 * @param separator the path separator the compiler expects in the file list
 */
export function writeProject(dir, { tree, pages, files, separator }) {
  const idx = index(pages)
  const texts = {
    hhp: options(files.map((f) => f.replaceAll('/', separator))),
    hhc: contents(tree),
    hhk: idx.text,
  }
  for (const [ext, text] of Object.entries(texts)) {
    if (/[^\x00-\x7f]/.test(text)) throw new Error(`${NAME}.${ext} is not plain ASCII`)
    fs.writeFileSync(path.join(dir, `${NAME}.${ext}`), text.replaceAll('\n', '\r\n'))
  }
  return { indexEntries: idx.count }
}
