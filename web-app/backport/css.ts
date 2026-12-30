/**
 * Rewrites the built stylesheets for Chromium 96, which has neither cascade
 * layers, `color-mix()` and `oklch()`, `:has()`, the `translate`, `rotate` and
 * `scale` properties nor the small viewport units.
 */
import postcss, { type AtRule, type Declaration, type Rule } from 'postcss'
import selectorParser, { type Pseudo } from 'postcss-selector-parser'
import valueParser from 'postcss-value-parser'
import { converter, parse } from 'culori'
import { replaceHas, type HasQuery } from './has.ts'

const toRgb = converter('rgb')
const COLOR_FUNCTIONS = /^(oklch|oklab|lab|lch)$/
const round = (n: number, digits: number) => +n.toFixed(digits)

type Rgba = [number, number, number, number]

function rgba(color: string): Rgba | undefined {
  const c = toRgb(parse(color))
  if (!c) return undefined
  const channel = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255)
  return [channel(c.r), channel(c.g), channel(c.b), round(c.alpha ?? 1, 4)]
}

function print([r, g, b, a]: Rgba): string {
  if (a !== 1) return `rgba(${r},${g},${b},${a})`
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`
}

// --- Colors ---

/**
 * A color in a variable cannot be taken apart, so a variable that is mixed is
 * accompanied by its channels: `--primary--r`, `--g`, `--b` and `--a`. Code that
 * sets such a variable has to set them too, see src/lib/themeColor.ts.
 */
const CHANNELS = ['r', 'g', 'b', 'a'] as const
const channelsOf = (name: string) =>
  CHANNELS.map((c) => `var(${name}--${c})`) as [string, string, string, string]

function mixed(value: string, need: (variable: string) => void): string {
  const parsed = valueParser(value)
  parsed.walk((node) => {
    if (node.type !== 'function' || node.value !== 'color-mix') return
    const text = valueParser.stringify(node.nodes)
    const m =
      /^in \w+,\s*(.+?)\s*(?:([\d.]+)%|(var\([^()]+\)))?,\s*(.+?)$/.exec(text)
    if (!m) throw new Error(`Cannot convert color-mix(${text})`)
    const [, first, percent, variable, second] = m
    const share = variable ?? String(round(Number(percent ?? 50) / 100, 4))
    const channels = (color: string) => {
      // Placeholders are the only thing drawn relative to the text color, and
      // that is the foreground in every field.
      const name = /^currentcolor$/i.test(color)
        ? '--foreground'
        : /^var\((--[\w-]+)\)$/.exec(color)?.[1]
      if (!name) throw new Error(`Cannot convert color-mix(${text})`)
      need(name)
      return channelsOf(name)
    }
    const [r, g, b, a] = channels(first)
    let result: string
    if (second === 'transparent') {
      result = `rgba(${r},${g},${b},calc(${a}*${share}))`
    } else {
      // Both weighted by share and opacity, as the browser does it.
      const [r2, g2, b2, a2] = channels(second)
      const rest = round(1 - Number(share), 4)
      const alpha = `(${a}*${share} + ${a2}*${rest})`
      const mix = (x: string, y: string) =>
        `calc((${x}*${a}*${share} + ${y}*${a2}*${rest})/${alpha})`
      result = `rgba(${mix(r, r2)},${mix(g, g2)},${mix(b, b2)},calc${alpha})`
    }
    Object.assign(node, { type: 'word', value: result })
  })
  return parsed.toString()
}

function plainColors(value: string): string {
  const parsed = valueParser(value)
  parsed.walk((node) => {
    if (node.type !== 'function' || !COLOR_FUNCTIONS.test(node.value)) return
    // The minifier writes "1 0 0/10%".
    const text = valueParser.stringify(node).replace(/\s*\/\s*/, ' / ')
    const color = rgba(text)
    if (!color) throw new Error(`Cannot convert ${text}`)
    Object.assign(node, { type: 'word', value: print(color) })
  })
  return parsed.toString()
}

// --- Transforms ---

/**
 * The browser applies the three properties before `transform`. Here each rule
 * sets its own part and all of them the whole.
 */
const EARLIER = 'var(--bp-translate, ) var(--bp-rotate, ) var(--bp-scale, )'
const CHAIN = `${EARLIER} var(--bp-transform, )`

/** `var(--x)var(--y)`, `none` or `45deg` as the arguments of a function. */
function argumentsOf(value: string): string[] {
  return valueParser(value)
    .nodes.filter((n) => n.type === 'word' || n.type === 'function')
    .map((n) => valueParser.stringify(n))
}

function transform(decl: Declaration) {
  const args = argumentsOf(decl.value)
  if (args[0] === 'none') args[0] = decl.prop === 'rotate' ? '0deg' : ''
  if (decl.prop === 'transform') args.splice(0, 9, decl.value.replace(/^none$/, ''))
  const name = `--bp-${decl.prop}`
  const value =
    decl.prop === 'transform' || !args[0]
      ? args[0] || ' '
      : `${decl.prop}(${args.join(',')})`
  decl.replaceWith(
    decl.clone({ prop: name, value }),
    decl.clone({ prop: 'transform', value: CHAIN })
  )
}

// --- Layers ---

const LAYERS = ['properties', 'theme', 'base', 'components', 'utilities']

function layerOf(node: Rule): string | undefined {
  let p = node.parent as AtRule | undefined
  for (; p; p = p.parent as AtRule | undefined)
    if (p.type === 'atrule' && p.name === 'layer') return p.params
  return undefined
}

const inKeyframes = (node: Rule | Declaration): boolean => {
  let p = node.parent as AtRule | undefined
  for (; p; p = p.parent as AtRule | undefined)
    if (p.type === 'atrule' && /keyframes$/.test(p.name)) return true
  return false
}

/** Class-like selectors weigh nothing, so any utility outweighs the rule. */
const lighten = selectorParser((root) => {
  root.each((selector) =>
    selector.each((node) => {
      const light =
        node.type === 'class' ||
        node.type === 'attribute' ||
        (node.type === 'pseudo' &&
          !node.value.startsWith('::') &&
          !/^:(before|after|root|host|where|is)$/.test(node.value))
      if (light)
        node.replaceWith(
          selectorParser.pseudo({
            value: ':where',
            nodes: [selectorParser.selector({ nodes: [node.clone()], value: '' })],
          } as never)
        )
    })
  )
})

/** Weighs more than any utility, which has at most five classes. */
const HEAVY = `:not(${'._'.repeat(5)})`
const heavier = selectorParser((root) => {
  root.each((selector) => {
    const first = selector.first
    const added = selectorParser.pseudo({ value: HEAVY })
    if (first.type === 'pseudo' && /^::|^:(before|after)$/.test(first.value))
      selector.prepend(added)
    else selector.insertAfter(first, added)
  })
})

// --- :has() ---

type Weight = [number, number, number]

function weigh(node: selectorParser.Container): Weight {
  const total: Weight = [0, 0, 0]
  node.each((child) => {
    let own: Weight = [0, 0, 0]
    if (child.type === 'id') own = [1, 0, 0]
    else if (child.type === 'class' || child.type === 'attribute') own = [0, 1, 0]
    else if (child.type === 'tag') own = [0, 0, 1]
    else if (child.type === 'pseudo') {
      const pseudo = child as Pseudo
      if (pseudo.value.startsWith('::')) own = [0, 0, 1]
      else if (/^:(is|not)$/.test(pseudo.value))
        own = pseudo.nodes
          .map((n) => weigh(n))
          .sort((x, y) => y[0] - x[0] || y[1] - x[1] || y[2] - x[2])[0]
      else if (pseudo.value !== ':where') own = [0, 1, 0]
    }
    own.forEach((v, i) => (total[i] += v))
  })
  return total
}

/** An attribute that weighs as much as the `:has(inner)` it stands for. */
function attribute(id: number, inner: string): string {
  const [ids, classes, tags] = weigh(
    selectorParser().astSync(inner).first as selectorParser.Container
  )
  const name = `[data-has-${id}]`
  return (
    (classes ? name.repeat(classes) : `:where(${name})`) +
    ':not(#_)'.repeat(ids) +
    ':not(_)'.repeat(tags)
  )
}

// --- The stylesheet ---

/**
 * @param queries The `:has()` queries of all stylesheets so far; new ones are
 *   added.
 */
export function backportCss(css: string, queries: HasQuery[]): string {
  const root = postcss.parse(css)

  // What a browser without these features is offered instead comes first, so
  // the converted rule can follow it.
  root.walkAtRules('supports', (rule) => {
    if (rule.params.includes('color-mix(')) rule.replaceWith(rule.nodes ?? [])
    // An interpolation color space, or Tailwind's stand-in for @property.
    else if (/\(in lab|rgb\(from/.test(rule.params)) rule.remove()
  })

  const layered: Rule[] = []
  const unlayered: Rule[] = []
  let transforms = false
  root.walkRules((rule) => {
    if (inKeyframes(rule)) return
    const layer = layerOf(rule)
    if (layer && !LAYERS.includes(layer))
      throw new Error(`Unknown cascade layer ${layer}`)
    if (layer === 'base') rule.selector = lighten.processSync(rule.selector)
    if (layer) layered.push(rule)
    else unlayered.push(rule)
    if (rule.selector.includes(':has('))
      rule.selector = replaceHas(rule.selector, (subject, inner) => {
        let query = queries.find(
          (q) => q.subject === subject && q.inner === inner
        )
        if (!query)
          queries.push((query = { id: queries.length, subject, inner }))
        return attribute(query.id, inner)
      })
  })
  if (layered.length)
    for (const rule of unlayered)
      rule.selector = heavier.processSync(rule.selector)

  root.walkDecls(/^(translate|rotate|scale)$/, (decl) => {
    if (inKeyframes(decl))
      throw new Error(`${decl.prop} in keyframes is not supported`)
    transforms = true
    transform(decl)
  })
  if (transforms)
    root.walkDecls('transform', (decl) => {
      if (inKeyframes(decl))
        decl.value = `${EARLIER} ${decl.value.replace(/^none$/, '')}`
      else if (
        decl.value !== CHAIN &&
        layerOf(decl.parent as Rule) === 'utilities'
      )
        transform(decl)
    })
  // Each element has its own.
  if (transforms)
    for (const name of ['translate', 'rotate', 'scale', 'transform'])
      root.prepend(`@property --bp-${name}{syntax:"*";inherits:false}`)

  // In the order the layers are declared, which is the one they are written in.
  root.walkAtRules('layer', (rule) => {
    if (rule.nodes) rule.replaceWith(rule.nodes)
    else rule.remove()
  })

  const needed = new Set<string>()
  root.walkDecls((decl) => {
    if (decl.value.includes('color-mix('))
      decl.value = mixed(decl.value, (name) => needed.add(name))
    if (/okl|\bl(ab|ch)\(/.test(decl.value)) decl.value = plainColors(decl.value)
    decl.value = decl.value.replace(/(\d)[sld]v([hw])\b/g, '$1v$2')
    // scale() takes no percentages before Chromium 111.
    if (/^--tw-scale-/.test(decl.prop))
      decl.value = decl.value.replace(/^([\d.]+)%$/, (_, n) => `${n / 100}`)
    // An empty fallback needs a space there.
    decl.value = decl.value.replace(/(var\(--[\w-]+),\)/g, '$1, )')
    // Variables that touch, as the minifier leaves them, run together when the
    // value goes through another variable: "black95%".
    if (!decl.value.includes('url('))
      decl.value = decl.value.replace(/\)(?=[\w#.-])/g, ') ')
    if (decl.prop === 'scrollbar-width' && decl.value === 'none') {
      const rule = decl.parent as Rule
      rule.after(
        postcss.rule({
          selector: rule.selectors
            .map((s) => `${s}::-webkit-scrollbar`)
            .join(),
          nodes: [postcss.decl({ prop: 'display', value: 'none' })],
        })
      )
    }
  })

  // The channels, next to the variables; for an alias, those of its target.
  const defined = new Set<string>()
  for (let size = -1; size !== needed.size; ) {
    size = needed.size
    root.walkDecls(/^--/, (decl) => {
      const target = /^var\((--[\w-]+)\)$/.exec(decl.value)?.[1]
      if (needed.has(decl.prop) && target) needed.add(target)
    })
  }
  root.walkDecls(/^--/, (decl) => {
    if (!needed.has(decl.prop)) return
    const target = /^var\((--[\w-]+)\)$/.exec(decl.value)?.[1]
    const channels = target ? channelsOf(target) : rgba(decl.value)
    if (!channels) throw new Error(`Not a color: ${decl.prop}: ${decl.value}`)
    defined.add(decl.prop)
    CHANNELS.forEach((c, i) =>
      decl.cloneAfter({ prop: `${decl.prop}--${c}`, value: String(channels[i]) })
    )
  })
  for (const name of needed)
    if (!defined.has(name)) throw new Error(`${name} is mixed but never set`)

  return root.toString()
}
