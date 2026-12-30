// Builds dist/jan-help.chm from docs/src/pages/docs. Run: node build.mjs
//
// The app opens topics by path, so a topic's name is its source path:
// docs/desktop/mcp.mdx -> desktop/mcp.html. topics.json lists them all.
//
// Anything the viewer would show wrongly (a link or heading that is not there,
// a missing picture, a component without a conversion) stops the build.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { appTopics, findPages, contentsTree, readingOrder, topicOf } from './lib/pages.mjs'
import { parsePage, renderPage, imageRequest, visitNodes } from './lib/convert.mjs'
import { convertImages, writeIcons } from './lib/images.mjs'
import { writeProject, NAME } from './lib/project.mjs'
import { findCompiler, compile } from './lib/compile.mjs'
import { readChm } from './lib/chm.mjs'
import { check, fail } from './lib/report.mjs'
import { asciiTitle, escapeHtml } from './lib/text.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = path.resolve(here, '../../docs/src/pages/docs')
const work = path.join(here, 'build')
const dist = path.join(here, 'dist')

const compiler = findCompiler()
fs.rmSync(work, { recursive: true, force: true })
fs.mkdirSync(path.join(work, 'images'), { recursive: true })

// Read the pages and their order.
const rels = findPages(source)
const known = new Set(rels)
const pages = rels
  .map((rel) => parsePage(rel, fs.readFileSync(path.join(source, rel), 'utf8')))
  .filter(Boolean)
const tree = contentsTree(source, rels)
if (!known.has('index.mdx')) fail('index.mdx', 'missing; it is the start page')
check('Reading the pages')
const toAscii = (nodes) => {
  for (const n of nodes) {
    n.title = asciiTitle(n.title)
    toAscii(n.children ?? [])
  }
}
toAscii(tree)

// Convert the images they show.
const imageKey = (r) => `${r.file}#${r.crop ?? ''}#${r.width ?? ''}`
const requests = []
for (const page of pages)
  visitNodes(page.tree, (n) => {
    if (n.type !== 'image') return
    if (/^[a-z]+:/i.test(n.url)) return fail(page.rel, `image ${n.url} is not a local file`)
    const request = imageRequest(page.rel, n.url)
    requests.push({ ...request, key: imageKey(request), where: page.rel })
  })
check('Looking for images')
const images = await convertImages(source, work, requests)
check('Converting images')

// Render the pages and check that every link lands somewhere.
const lookUp = (rel, url) => images.get(imageKey(imageRequest(rel, url)))
for (const page of pages) Object.assign(page, renderPage(page, { images: lookUp, known }))
const ids = new Map(pages.map((p) => [p.rel, new Set(p.headings.map((h) => h.id))]))
for (const page of pages)
  for (const l of page.links)
    if (l.hash && !ids.get(l.page).has(l.hash))
      fail(`${page.rel}:${l.line}`, `link ${l.url}: ${l.page} has no heading "${l.hash}"`)
// So must the pages the app opens.
for (const { file, page, hash } of appTopics(path.resolve(here, '../../web-app/src')))
  if (!ids.get(page) || (hash && !ids.get(page).has(hash)))
    fail(file, `the manual has no ${page}${hash ? ` with a heading "${hash}"` : ''}`)
check('Converting the pages')

const byRel = new Map(pages.map((p) => [p.rel, p]))
const order = readingOrder(tree)
const files = ['help.css']
for (const page of pages) {
  const topic = topicOf(page.rel)
  const up = '../'.repeat(topic.split('/').length - 1)
  const step = (offset, label) => {
    const at = order.indexOf(page.rel)
    const other = at < 0 ? undefined : byRel.get(order[at + offset])
    return other
      ? `<td class="${label.toLowerCase()}">${label}: <a href="${up}${topicOf(other.rel)}">${escapeHtml(other.title)}</a></td>`
      : '<td></td>'
  }
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta http-equiv="X-UA-Compatible" content="IE=11">
<meta http-equiv="Content-Type" content="text/html; charset=utf-8">
<title>${escapeHtml(page.title)}</title>
<meta name="description" content="${escapeHtml(page.description)}">
<link rel="stylesheet" type="text/css" href="${up}help.css">
</head>
<body>
<div id="page">
${page.html}<table class="nav"><tr>${step(-1, 'Previous')}${step(1, 'Next')}</tr></table>
</div>
</body>
</html>
`
  if (/[^\x00-\x7f]/.test(html)) throw new Error(`${topic} is not plain ASCII`)
  fs.mkdirSync(path.dirname(path.join(work, topic)), { recursive: true })
  fs.writeFileSync(path.join(work, topic), html)
  files.push(topic)
}
fs.copyFileSync(path.join(here, 'help.css'), path.join(work, 'help.css'))
files.push(...(await writeIcons(work)), ...[...images.values()].map((i) => i.src))

// Compile, then look inside the result: a help compiler may skip a file and
// still report success.
const { indexEntries } = writeProject(work, {
  tree,
  pages,
  files,
  separator: compiler.separator,
})
const built = compile(compiler, work, NAME)
const chm = readChm(built)
for (const f of files) if (!chm.files.get(`/${f}`)) fail(NAME, `${f} was not compiled in`)
for (const f of [`${NAME}.hhc`, `${NAME}.hhk`, '#system', '#windows', '#topics', '$fiftimain'])
  if (!chm.files.get(`/${f}`)) fail(NAME, `${f} was not compiled in`)
if (chm.language !== 0x409) fail(NAME, `language is ${chm.language}, not 0x409`)
if (!chm.fullText) fail(NAME, 'full-text search is off')
check('Checking the help file')

fs.mkdirSync(dist, { recursive: true })
const output = path.join(dist, `${NAME}.chm`)
fs.copyFileSync(built, output)
const topics = pages.map((p) => topicOf(p.rel)).sort()
fs.writeFileSync(path.join(here, 'topics.json'), `${JSON.stringify(topics, null, 2)}\n`)

const mb = (fs.statSync(output).size / 1e6).toFixed(1)
console.log(
  `${path.relative(process.cwd(), output)}: ${topics.length} topics, ${images.size} images, ` +
    `${indexEntries} index entries, ${mb} MB (${compiler.kind})`
)
