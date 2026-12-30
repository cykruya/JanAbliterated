import { describe, expect, it } from 'vitest'
import { fillMacros, macrosOf } from '../macros'

// The same as in `macros.rs`.
describe('macros', () => {
  const show = (text: string) =>
    fillMacros(text, { 'RNG': '123', 'GONE': '', 'PROGRAMFILES(X86)': 'C:\\x86' })

  it.each([
    ['echo $(RNG)$(rng) $(Rng)', 'echo 123123 123'],
    ['[$(Gone)] [$(NoSuchMacro)]', '[] [$(NoSuchMacro)]'],
    ['a %24(RNG) b', 'a $(RNG) b'],
    ['$(RNG', '$(RNG'],
    ['$ (RNG) $RNG ( $( ) $() %24', '$ (RNG) $RNG ( $( ) $() %24'],
    ['$(ProgramFiles(x86))\\x', 'C:\\x86\\x'],
    // Shells use the same brackets.
    ["$(cat <<'$(RNG)'\né中$(RNG)", "$(cat <<'123'\né中123"],
    ['$( RNG )$((1 + 2))$(2)$(a b)', '$( RNG )$((1 + 2))$(2)$(a b)'],
  ])('fills in %j', (text, expected) => {
    expect(show(text)).toBe(expected)
  })

  it('names what is there, each once and in order', () => {
    expect(macrosOf('$(b) $(A) $(B) %24(c) {{d}} $( e )')).toEqual(['B', 'A'])
  })
})
