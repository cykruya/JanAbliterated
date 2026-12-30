import { describe, expect, it } from 'vitest'
import { hasRules, replaceHas } from '../has'

const run = (selector: string) => {
  const found: string[][] = []
  const out = replaceHas(selector, (...query) => {
    found.push(query)
    return `[h${found.length - 1}]`
  })
  return { out, found }
}

describe('replaceHas', () => {
  it.each([
    ['.a:has(.b)', '.a[h0]', [['.a', '.b']]],
    ['.x > .a:has(> .b) .c', '.x > .a[h0] .c', [['.a', '> .b']]],
    [':is(.a:has(.b),.c)', ':is(.a[h0],.c)', [['.a', '.b']]],
    ['.a:not(:has(.b))', '.a:not([h0])', [['.a', '.b']]],
    ['.a:hover:has(:is(.b,.c))', '.a:hover[h0]', [['.a', ':is(.b,.c)']]],
    ['.has-\\[\\>svg\\]\\:p:has(>svg)', '.has-\\[\\>svg\\]\\:p[h0]', [['.has-\\[\\>svg\\]\\:p', '>svg']]],
    ['.a[x=":has("]', '.a[x=":has("]', []],
  ])('%s', (selector, expected, queries) => {
    expect(run(selector)).toEqual({ out: expected, found: queries })
  })
})

it('hasRules returns the converted rules only', () => {
  expect(hasRules('.z{a:b}.a:has(.b){c:d}', () => '[h]')).toBe('.a[h]{c:d}')
})
