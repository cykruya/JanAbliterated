import { describe, expect, it } from 'vitest'
import { fillPrompt, placeholdersOf, PROMPTS } from '../prompts'

describe('prompts', () => {
  it('fills in what it is given and leaves the rest as written', () => {
    expect(
      fillPrompt('{{name}} is {{path}}, {{other}}', {
        name: 'a {{path}}',
        path: '$& C:\\x',
      })
    ).toBe('a {{path}} is $& C:\\x, {{other}}')
  })

  it('leaves out a line without any of the values it asks for', () => {
    const text = 'Always\n- {{a}}\n- {{a}} {{b}}\nEnd'
    expect(fillPrompt(text, { a: '', b: 'x' })).toBe('Always\n-  x\nEnd')
    expect(fillPrompt(text, { a: undefined, b: null })).toBe('Always\nEnd')
  })

  it('names what is filled in, each once and in order', () => {
    expect(placeholdersOf('{{b}} {{a}} {{b}} {c} {{ d }}')).toEqual(['b', 'a'])
  })

  it('has a text for everything', () => {
    for (const [id, text] of Object.entries(PROMPTS)) {
      expect(text.trim(), id).not.toBe('')
    }
  })
})
