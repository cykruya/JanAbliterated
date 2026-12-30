/**
 * `:has()` for Chromium 96: `S:has(I)` becomes `S[data-has-N]`, and the runtime
 * keeps the attribute on the elements that match `S` and contain `I`.
 */
export type HasQuery = { id: number; subject: string; inner: string }

/** The index after the string, bracket or escape that starts at `i`, or `i`. */
function skip(s: string, i: number): number {
  if (s[i] === '\\') return i + 2
  if (s[i] !== '[' && s[i] !== '"' && s[i] !== "'") return i
  const end = s[i] === '[' ? ']' : s[i]
  for (i++; i < s.length && s[i] !== end; i++) if (s[i] === '\\') i++
  return i + 1
}

/**
 * Replaces each `:has()` of a selector by what `attribute` returns for the
 * elements to look at and what they have to contain.
 */
export function replaceHas(
  selector: string,
  attribute: (subject: string, inner: string) => string
): string {
  // Where the compound selector begins, for each open parenthesis.
  const starts = [0]
  const opened: number[] = []
  let out = ''
  let copied = 0
  for (let i = 0; i < selector.length; ) {
    const after = skip(selector, i)
    if (after !== i) {
      i = after
      continue
    }
    if (selector.startsWith(':has(', i)) {
      let end = i + 5
      for (let depth = 1; depth; ) {
        const next = skip(selector, end)
        if (next !== end) {
          end = next
          continue
        }
        if (selector[end] === '(') depth++
        if (selector[end] === ')') depth--
        end++
      }
      let subject = selector.slice(starts.at(-1), i)
      // In `.a:not(:has(b))` it is `.a` that contains `b`.
      for (let up = opened.length - 1; !subject.trim() && up >= 0; up--)
        subject = selector.slice(
          starts[up],
          selector.lastIndexOf(':', opened[up])
        )
      // The state of the pointer is for the stylesheet to look at.
      subject = subject.replace(/:(hover|active|focus(-visible|-within)?)/g, '')
      out += selector.slice(copied, i)
      out += attribute(subject.trim() || '*', selector.slice(i + 5, end - 1))
      copied = i = end
      continue
    }
    if (selector[i] === '(') {
      opened.push(i)
      starts.push(i + 1)
    } else if (selector[i] === ')') {
      opened.pop()
      starts.pop()
    } else if (/[\s>+~,]/.test(selector[i])) {
      starts[starts.length - 1] = i + 1
    }
    i++
  }
  return out + selector.slice(copied)
}

/** The same for all rules of a stylesheet's text; only those are returned. */
export function hasRules(
  css: string,
  attribute: (subject: string, inner: string) => string
): string {
  return [...css.matchAll(/([^{}]*:has\([^{}]*)(\{[^{}]*\})/g)]
    .map(([, selector, body]) => replaceHas(selector.trim(), attribute) + body)
    .join('\n')
}
