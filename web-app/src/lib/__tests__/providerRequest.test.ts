import { describe, expect, it, vi } from 'vitest'
import { extraFields, reasoningTags, withExtraFields } from '../providerRequest'

describe('what the user sets for the requests to a provider', () => {
  it('has tags for thoughts, however they are written', () => {
    expect(reasoningTags()).toEqual(['think', 'thought'])
    expect(reasoningTags({ reasoning_tags: '<think>, seed:x my-tag think' })).toEqual(
      ['think', 'seed', 'x', 'my-tag']
    )
    expect(reasoningTags({ reasoning_tags: ' ' })).toEqual([])
  })

  it('has fields only if they are a JSON object', () => {
    expect(extraFields()).toEqual({})
    expect(extraFields({ extra_fields: ' ' })).toEqual({})
    expect(extraFields({ extra_fields: '{"a": {"b": 1}}' })).toEqual({ a: { b: 1 } })
    for (const wrong of ['{', '[1]', 'null', '5', '"a"'])
      expect(extraFields({ extra_fields: wrong })).toBeUndefined()
  })

  it('adds them to a request, and takes out what is null', async () => {
    const inner = vi.fn().mockResolvedValue(new Response(''))
    expect(withExtraFields(inner, {})).toBe(inner)
    const send = withExtraFields(inner, { a: 1, b: null, c: { d: [] } })
    await send('u', { method: 'POST', body: '{"a": 0, "b": 0, "x": "y"}' })
    expect(JSON.parse(inner.mock.lastCall![1].body)).toEqual({ a: 1, c: { d: [] }, x: 'y' })
    await send('u')
    expect(inner).toHaveBeenLastCalledWith('u', undefined)
  })
})
