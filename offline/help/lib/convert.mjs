// Turns the MDX pages into HTML that MSHTML (the CHM viewer) can show.
import path from 'node:path'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkFrontmatter from 'remark-frontmatter'
import remarkGfm from 'remark-gfm'
import remarkMdx from 'remark-mdx'
import GithubSlugger from 'github-slugger'
import YAML from 'yaml'
import { fail } from './report.mjs'
import { topicOf } from './pages.mjs'
import { asciiTitle, escapeHtml } from './text.mjs'
import { ICONS } from './images.mjs'

const parser = unified()
  .use(remarkParse)
  .use(remarkFrontmatter)
  .use(remarkGfm)
  .use(remarkMdx)

/** Sites that must not be linked: the help describes an offline fork. */
const UNWANTED_HOST =
  /(^|\.)(jan\.ai|menlo\.ai|discord\.(gg|com)|reddit\.com|x\.com|twitter\.com)$/

const CALLOUT_LABEL = {
  default: 'Tip',
  tip: 'Tip',
  info: 'Note',
  warning: 'Warning',
  error: 'Important',
}

const plainText = (node) =>
  node.type === 'text' || node.type === 'inlineCode'
    ? node.value
    : (node.children ?? []).map(plainText).join('')

export function visitNodes(node, fn) {
  fn(node)
  for (const c of node.children ?? []) visitNodes(c, fn)
}

/** Parse one page: `{rel, title, description, tree}`. */
export function parsePage(rel, source) {
  let tree
  try {
    tree = parser.parse(source)
  } catch (e) {
    fail(rel, e.message)
    return null
  }
  const front = tree.children.find((n) => n.type === 'yaml')
  const data = front ? YAML.parse(front.value) : {}
  if (!data.title) fail(rel, 'no title in the front matter')
  return {
    rel,
    title: asciiTitle(String(data.title ?? rel)),
    description: String(data.description ?? ''),
    tree,
  }
}

/** Split an image address into the file and its `#crop=x,y,w,h&width=n` part. */
export function imageRequest(rel, url) {
  const [file, fragment = ''] = url.split('#')
  const options = new URLSearchParams(fragment)
  for (const key of options.keys())
    if (key !== 'crop' && key !== 'width') fail(rel, `${url}: unknown "${key}"`)
  const crop = options.get('crop')?.split(',').map(Number)
  const width = options.has('width') ? Number(options.get('width')) : undefined
  if (crop && (crop.length !== 4 || !crop.every(Number.isInteger)))
    fail(rel, `${url}: crop takes four whole numbers`)
  return {
    file: path.posix.join(path.posix.dirname(rel), decodeURI(file)),
    crop,
    width,
  }
}

/**
 * Render one parsed page.
 * @param images looks an image address up: `(rel, url) => {src, width, height}`
 * @param known the set of page paths
 * @returns `{html, headings, links}`; the caller checks `links` once every
 *   page's heading ids are known.
 */
export function renderPage(page, { images, known }) {
  const { rel } = page
  const topic = topicOf(rel)
  const slugger = new GithubSlugger()
  const headings = []
  const links = []

  const bad = (node, what) => {
    const at = node.position?.start
    fail(at ? `${rel}:${at.line}` : rel, what)
    return ''
  }

  const toTopic = (target) =>
    path.posix.relative(path.posix.dirname(topic), target) || path.posix.basename(topic)

  /** Link address in the help file, or null after reporting a problem. */
  function resolveLink(node, url) {
    let address = url
    if (/^[a-z][a-z0-9+.-]*:/i.test(address)) {
      const u = URL.canParse(address) ? new URL(address) : null
      if (!u || !/^https?:$/.test(u.protocol)) return bad(node, `link ${url}`) || null
      if (/^(www\.)?jan\.ai$/.test(u.hostname) && u.pathname.startsWith('/docs'))
        address = u.pathname + u.hash
      else if (UNWANTED_HOST.test(u.hostname))
        return bad(node, `link to a Jan or community site: ${url}`) || null
      else return { href: url, external: true }
    }
    const [target, hash = ''] = address.split('#')
    let base
    if (target === '') base = rel.replace(/\.mdx$/, '')
    else if (/^\/docs(\/|$)/.test(target)) base = target.replace(/^\/docs\/?/, '')
    else if (/^\.\.?\//.test(target))
      base = path.posix.join(path.posix.dirname(rel), target)
    else return bad(node, `link ${url}: use /docs/..., ./ or ../`) || null
    base = base.replace(/\/$/, '').replace(/\.mdx?$/, '')
    const found = [`${base}.mdx`, path.posix.join(base, 'index.mdx')].find((p) =>
      known.has(p)
    )
    if (!found) return bad(node, `link ${url}: no such page`) || null
    links.push({ page: found, hash, line: node.position?.start.line, url })
    const href = found === rel && hash ? '' : toTopic(topicOf(found))
    return { href: href + (hash ? `#${hash}` : ''), external: false }
  }

  const anchor = (node, url, inner) => {
    const link = resolveLink(node, url)
    if (!link) return inner
    // A new window hands web links to the browser instead of the help viewer.
    const extra = link.external ? ' class="external" target="_blank"' : ''
    return `<a href="${escapeHtml(link.href)}"${extra}>${inner}</a>`
  }

  function attributes(node, allowed) {
    const out = {}
    for (const a of node.attributes) {
      if (a.type !== 'mdxJsxAttribute' || !allowed.includes(a.name)) {
        bad(node, `<${node.name}> does not take "${a.name ?? '...'}"`)
        continue
      }
      if (a.value === null || typeof a.value === 'string') {
        out[a.name] = a.value ?? true
        continue
      }
      const e = a.value.data?.estree?.body[0]?.expression
      if (e?.type === 'Literal') out[a.name] = e.value
      else if (e?.type === 'ArrayExpression') out[a.name] = e.elements.map((x) => x.value)
    }
    return out
  }

  // Block components, by name.
  const blocks = {
    Callout(node) {
      const { type = 'default' } = attributes(node, ['type'])
      const label = CALLOUT_LABEL[type]
      if (!label) return bad(node, `unknown callout type "${type}"`)
      return `<div class="callout ${type}">\n<p class="label">${label}</p>\n${all(node)}</div>\n`
    },
    Steps(node) {
      attributes(node, [])
      return `<div class="steps">\n${all(node)}</div>\n`
    },
    // Every tab is printed, one below the other, under its own label.
    Tabs(node) {
      const { items } = attributes(node, ['items'])
      const tabs = node.children.filter((c) => c.name === 'Tabs.Tab')
      if (tabs.length !== node.children.length || tabs.length !== items?.length)
        return bad(node, '<Tabs> needs one <Tabs.Tab> per item and nothing else')
      return tabs
        .map(
          (tab, i) =>
            `<div class="tab">\n<p class="label">${escapeHtml(items[i])}</p>\n${all(tab)}</div>\n`
        )
        .join('')
    },
    DocCards(node) {
      attributes(node, ['cols'])
      return `<ul class="cards">\n${all(node)}</ul>\n`
    },
    DocCard(node) {
      const { title, href } = attributes(node, ['title', 'href', 'icon'])
      if (!title || !href) return bad(node, '<DocCard> needs a title and an href')
      return `<li>${anchor(node, href, escapeHtml(title))}<br>${inline(node)}</li>\n`
    },
  }

  // Inline components, by name.
  const inlines = {
    br: () => '<br>',
    kbd: (node) => `<kbd>${inline(node)}</kbd>`,
  }
  for (const name of Object.keys(ICONS))
    inlines[name] = (node) => {
      attributes(node, ['width', 'height', 'size', 'style'])
      const src = toTopic(`images/icon-${name.toLowerCase()}.png`)
      return `<img class="icon" src="${src}" width="16" height="16" alt="">`
    }

  function component(node) {
    const render = blocks[node.name] ?? inlines[node.name]
    return render ? render(node) : bad(node, `unknown component <${node.name}>`)
  }

  const inline = (node) => node.children.map(one).join('')
  const all = (node) => node.children.map(one).join('')

  const isBlockComponent = (n) => n.type.startsWith('mdxJsx') && n.name in blocks
  const isBlank = (n) => n.type === 'text' && !n.value.trim()

  function paragraph(node, tight) {
    // MDX reads a component on a line of its own as part of a paragraph.
    if (node.children.some(isBlockComponent)) {
      if (!node.children.every((c) => isBlockComponent(c) || isBlank(c)))
        return bad(node, 'text next to a block component')
      return node.children.filter(isBlockComponent).map(one).join('')
    }
    if (node.children.every((c) => c.type === 'image' || isBlank(c)))
      return `<p class="figure">${inline(node).trim()}</p>\n`
    const html = inline(node).trim()
    return tight ? html : `<p>${html}</p>\n`
  }

  function list(node) {
    const tag = node.ordered ? 'ol' : 'ul'
    const start = node.ordered && node.start !== 1 ? ` start="${node.start}"` : ''
    const items = node.children.map((item) => {
      const tight = !node.spread && !item.spread
      const body = item.children
        .map((c) => (c.type === 'paragraph' ? paragraph(c, tight) : `\n${one(c)}`))
        .join('')
      return `<li>${body.trim()}</li>\n`
    })
    return `<${tag}${start}>\n${items.join('')}</${tag}>\n`
  }

  function table(node) {
    const row = (r, tag) =>
      `<tr>${r.children
        .map((c, i) => {
          const align = node.align?.[i]
          return `<${tag}${align ? ` style="text-align:${align}"` : ''}>${inline(c)}</${tag}>`
        })
        .join('')}</tr>\n`
    const width = node.children[0].children.length
    for (const r of node.children)
      if (r.children.length !== width) bad(r, 'table row with a different number of cells')
    const [head, ...rows] = node.children
    return `<table>\n<thead>\n${row(head, 'th')}</thead>\n<tbody>\n${rows
      .map((r) => row(r, 'td'))
      .join('')}</tbody>\n</table>\n`
  }

  function one(node) {
    switch (node.type) {
      case 'yaml':
        return ''
      case 'mdxjsEsm':
        return /^export\b/m.test(node.value) ? bad(node, 'export statement') : ''
      case 'mdxFlowExpression':
      case 'mdxTextExpression':
        return node.data?.estree?.body.length ? bad(node, `expression {${node.value}}`) : ''
      case 'mdxJsxFlowElement':
      case 'mdxJsxTextElement':
        return component(node)
      case 'heading': {
        const text = plainText(node)
        const id = slugger.slug(text)
        if (!/^[a-z0-9_-]+$/.test(id)) bad(node, `heading id "${id}" is not plain ASCII`)
        headings.push({ depth: node.depth, text: asciiTitle(text), id })
        return `<h${node.depth} id="${id}">${inline(node)}</h${node.depth}>\n`
      }
      case 'paragraph':
        return paragraph(node, false)
      case 'text':
        return escapeHtml(node.value)
      case 'emphasis':
        return `<em>${inline(node)}</em>`
      case 'strong':
        return `<strong>${inline(node)}</strong>`
      case 'delete':
        return `<del>${inline(node)}</del>`
      case 'inlineCode':
        return `<code>${escapeHtml(node.value)}</code>`
      case 'break':
        return '<br>'
      case 'link':
        return anchor(node, node.url, inline(node))
      case 'image': {
        const image = images(rel, node.url)
        if (!image) return '' // reported when the images were converted
        return `<img src="${toTopic(image.src)}" width="${image.width}" height="${image.height}" alt="${escapeHtml(node.alt ?? '')}">`
      }
      case 'code':
        if (node.lang === 'mermaid') return bad(node, 'the help viewer cannot draw diagrams')
        return `<pre><code>${escapeHtml(node.value)}</code></pre>\n`
      case 'blockquote':
        return `<blockquote>\n${all(node)}</blockquote>\n`
      case 'thematicBreak':
        return '<hr>\n'
      case 'list':
        return list(node)
      case 'table':
        return table(node)
      default:
        return bad(node, `cannot convert "${node.type}"`)
    }
  }

  const html = all(page.tree)
  if (headings.filter((h) => h.depth === 1).length !== 1)
    fail(rel, 'a page needs exactly one top-level heading')
  return { html, headings, links }
}
