import { describe, expect, it } from 'vitest'
import { backportCss } from '../css'
import type { HasQuery } from '../has'

const convert = (css: string, queries: HasQuery[] = []) =>
  backportCss(css, queries).replace(/\s*\n\s*/g, '')

describe('backportCss', () => {
  it('flattens layers so that their order still decides', () => {
    const css = convert(
      '@layer base,utilities;@layer base{a.b.c{color:red}}@layer utilities{.x{color:blue}}.y{color:lime}'
    )
    expect(css).not.toContain('@layer')
    expect(css).toMatch(/:where\([^{]*\)\{color:red\}/)
    expect(css).toContain('.x{color:blue}')
    // What is in no layer wins over all layers.
    expect(css).toMatch(/\.y:not\([^)]*\)\{color:lime\}/)
  })

  it('mixes a variable color with transparent through its channels', () => {
    const css = convert(
      ':root{--primary:#ff0000}.a{color:color-mix(in oklab,var(--primary) 40%,transparent)}'
    )
    expect(css).not.toContain('color-mix')
    expect(css).toContain('--primary--r:255')
    expect(css).toContain(
      'color:rgba(var(--primary--r),var(--primary--g),var(--primary--b),calc(var(--primary--a)*0.4))'
    )
  })

  it('writes oklch as sRGB', () => {
    expect(convert('.a{color:oklch(1 0 0)}')).toMatch(/color:#fff/i)
    expect(convert('.a{color:oklch(0 0 0 / 50%)}')).toMatch(
      /rgba\(0,\s*0,\s*0,\s*0?\.5\)/
    )
  })

  it('turns translate, rotate and scale into one transform', () => {
    const css = convert(
      '@layer utilities{.a{--tw-scale-x:90%;scale:var(--tw-scale-x) var(--tw-scale-x)}}'
    )
    expect(css).toContain('--tw-scale-x:0.9')
    expect(css).toMatch(/--bp-scale:scale\(var\(--tw-scale-x\),\s*var\(--tw-scale-x\)\)/)
    // Chromium 96 takes `var(--x,)` for an error: the fallback needs a space.
    expect(css).toMatch(/transform:var\(--bp-translate, \)/)
    expect(css).not.toMatch(/var\(--[\w-]+,\)/)
  })

  it('keeps variables apart that a minifier has joined', () => {
    expect(convert('.a{--g:linear-gradient(var(--c)var(--p))}')).toContain(
      'linear-gradient(var(--c) var(--p))'
    )
  })

  it('moves :has() to an attribute and lists what it asks for', () => {
    const queries: HasQuery[] = []
    const css = convert('.a:has(>svg){color:red}.b .a:has(>svg){color:lime}', queries)
    expect(css).not.toContain(':has(')
    expect(queries[0]).toEqual({ id: 0, subject: '.a', inner: '>svg' })
    expect(css).toContain('[data-has-0]')
  })

  it('knows no dynamic viewport units', () => {
    expect(convert('.a{height:calc(100dvh - 2svh)}')).toContain(
      'height:calc(100vh - 2vh)'
    )
  })
})
