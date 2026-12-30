/**
 * Stands in for `shiki/engine/javascript`, which translates the grammars to
 * regular expressions with the `v` flag of Chromium 112. Without that flag it
 * gives up on some of them, and PHP, for one, is colored all wrong. This is the
 * engine the grammars were written for.
 */
import { createOnigurumaEngine } from 'shiki/engine/oniguruma'

const engine = () => createOnigurumaEngine(import('shiki/wasm'))

export const createJavaScriptRegexEngine = engine
