import { describe, expect, it } from 'vitest'
import { fillPrompt, PROMPTS } from '../prompts'

describe('prompts', () => {
  it('fills in what it is given and leaves the rest as written', () => {
    expect(
      fillPrompt('$(NAME) is $(Path), $(OTHER) %24(NAME)', {
        name: 'a $(PATH)',
        path: '$& C:\\x',
      })
    ).toBe('a $(PATH) is $& C:\\x, $(OTHER) $(NAME)')
  })

  it('leaves out a line without any of the values it asks for', () => {
    const text = 'Always\n- $(A)\n- $(A) $(B)\nEnd'
    expect(fillPrompt(text, { a: '', b: 'x' })).toBe('Always\n-  x\nEnd')
    expect(fillPrompt(text, { a: undefined, b: null })).toBe('Always\nEnd')
  })

  it('has a text for everything', () => {
    for (const [id, text] of Object.entries(PROMPTS)) {
      expect(text.trim(), id).not.toBe('')
    }
  })
})
