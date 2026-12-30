import { converter, parse } from 'culori'

const toRgb = converter('rgb')

/**
 * Sets a color variable of the theme on the document, and its channels, which
 * stand in for `color-mix()` in the build (see backport/css.ts).
 */
export function setThemeColor(name: `--${string}`, color: string) {
  const { style } = document.documentElement
  const { r, g, b, alpha = 1 } = toRgb(parse(color))!
  style.setProperty(name, color)
  style.setProperty(`${name}--r`, `${Math.round(r * 255)}`)
  style.setProperty(`${name}--g`, `${Math.round(g * 255)}`)
  style.setProperty(`${name}--b`, `${Math.round(b * 255)}`)
  style.setProperty(`${name}--a`, `${alpha}`)
}
