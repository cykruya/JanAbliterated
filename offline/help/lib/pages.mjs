// Finds the MDX pages, their topic names and their place in the contents tree.
import fs from 'node:fs'
import path from 'node:path'
import { fail } from './report.mjs'

/** `desktop/mcp.mdx` -> `desktop/mcp.html`, the name the app opens it by. */
export const topicOf = (rel) => rel.replace(/\.mdx$/, '.html')

function walk(dir, prefix = '') {
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('_')) continue
    const rel = prefix + e.name
    if (e.isDirectory()) out.push(...walk(path.join(dir, e.name), `${rel}/`))
    else if (e.name.endsWith('.mdx')) out.push(rel)
    else fail(rel, 'unexpected file next to the pages')
  }
  return out
}

/** Every page below `root` as a sorted list of relative .mdx paths. */
export function findPages(root) {
  const pages = walk(root).sort()
  for (const rel of pages) {
    if (!/^[a-z0-9-]+(\/[a-z0-9-]+)*\.mdx$/.test(rel))
      fail(rel, 'page paths must be lower-case ASCII, digits and hyphens')
  }
  return pages
}

/**
 * The contents tree from the `_meta.json` files. Nodes are `{title, page}` for
 * a topic and `{title, children}` for a book. Understands what Nextra does with
 * those files here: order, titles, separators (they start a book), `hidden`,
 * and `"display": "children"` (the folder's pages take the folder's place).
 */
export function contentsTree(root, pages) {
  const known = new Set(pages)
  const visit = (dir) => {
    const file = path.join(root, dir, '_meta.json')
    const where = path.posix.join(dir, '_meta.json')
    if (!fs.existsSync(file)) {
      fail(where, 'missing')
      return []
    }
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'))
    const nodes = []
    let into = nodes
    for (const [key, raw] of Object.entries(meta)) {
      const item = typeof raw === 'string' ? { title: raw } : raw
      if (!item.title) fail(where, `"${key}" has no title`)
      if (item.type === 'separator') {
        const book = { title: item.title, children: [] }
        nodes.push(book)
        into = book.children
        continue
      }
      const page = path.posix.join(dir, `${key}.mdx`)
      const sub = path.posix.join(dir, key)
      const isPage = known.has(page)
      const isDir = pages.some((p) => p.startsWith(`${sub}/`))
      if (!isPage && !isDir) {
        fail(where, `"${key}" is neither a page nor a folder with pages`)
        continue
      }
      if (item.display === 'hidden') continue
      const children = isDir ? visit(sub) : []
      if (item.display === 'children') into.push(...children)
      else if (isPage) into.push({ title: item.title, page, children })
      // A folder with one page needs no book of its own.
      else if (children.length === 1 && !children[0].children?.length)
        into.push({ title: item.title, page: children[0].page })
      else into.push({ title: item.title, children })
    }
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (e.name.startsWith('_') || e.name.startsWith('.')) continue
      const key = e.name.replace(/\.mdx$/, '')
      if (!(key in meta)) fail(where, `"${key}" is not listed`)
    }
    return nodes.filter((n) => n.page || n.children.length)
  }
  return visit('')
}

/** The tree's pages in reading order, each once. */
export function readingOrder(tree) {
  const out = []
  const visit = (nodes) => {
    for (const n of nodes) {
      if (n.page && !out.includes(n.page)) out.push(n.page)
      visit(n.children ?? [])
    }
  }
  visit(tree)
  return out
}

/** The pages the app opens: `'/desktop/mcp.html#heading'` in a source that uses openHelp. */
export function appTopics(root) {
  const found = []
  for (const rel of fs.readdirSync(root, { recursive: true })) {
    if (!/\.tsx?$/.test(rel) || /\.test\.tsx?$/.test(rel)) continue
    const text = fs.readFileSync(path.join(root, rel), 'utf8')
    if (!text.includes('openHelp')) continue
    for (const [, topic, hash] of text.matchAll(/['"`]\/([\w/-]+)\.html(?:#([\w-]+))?['"`]/g))
      found.push({ file: rel, page: `${topic}.mdx`, hash })
  }
  return found
}
