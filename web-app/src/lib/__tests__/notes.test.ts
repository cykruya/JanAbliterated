import { beforeEach, describe, expect, it } from 'vitest'
import { note, takeNote, usePrompts } from '@/hooks/usePrompts'
import { macrosOf } from '../macros'
import { fromPrintf, NOTES, notePattern, type NoteId } from '../notes'

describe('fromPrintf', () => {
  it.each([
    ['%d seconds, %s', '$(SECONDS) seconds, $(NAME)'],
    ['%2$s %1$d %1$03lld', '$(NAME) $(SECONDS) $(SECONDS)'],
    ['100%% %5d %-6.2s %d', '100% $(SECONDS) $(NAME) %d'],
  ])('understands %j', (format, expected) => {
    expect(fromPrintf(format, ['SECONDS', 'NAME'])).toBe(expected)
  })
})

describe('notes', () => {
  beforeEach(() => usePrompts.setState({ texts: {}, tools: {} }))

  it.each(Object.keys(NOTES) as NoteId[])('names the values of %s', (id) => {
    const { text, values = [] } = NOTES[id]
    expect(values).toEqual(expect.arrayContaining(macrosOf(text)))
    expect(note(id, ...values.map((_, at) => at))).not.toMatch(/\$\(|%/)
  })

  it('are as the user wants them, or not there', () => {
    expect(note('oldProgress', 40)).toBe('[This report is from 40 seconds ago.]')
    usePrompts.getState().setPrompt('oldProgress', 'vor $(Seconds) s, 100%')
    expect(note('oldProgress', 40)).toBe('vor 40 s, 100%')
    usePrompts.getState().setPrompt('oldProgress', '')
    expect(note('oldProgress', 40)).toBe('')
    usePrompts.getState().setPrompt('oldProgress', NOTES.oldProgress.text)
    expect(usePrompts.getState().texts).toEqual({})
  })

  it('are found again, changed or as they come', () => {
    const { setPrompt } = usePrompts.getState()
    setPrompt('exitCode', 'Code: $(CODE) (%)')
    for (const [text, line] of [
      ['one\nCode: 3 (%)\nCode: -4 (%)', 'Code: -4 (%)'],
      ['one\nCode: 3 (%)\n[exit -4]', undefined],
      ['one\r\n[exit -4]', '[exit -4]'],
    ]) {
      const taken = takeNote(text!, 'exitCode')
      expect(taken.note).toBe(line ?? 'Code: 3 (%)')
      expect(taken.value).toBe(line ? '-4' : '3')
    }
    setPrompt('exitCode', '')
    expect(takeNote('one\n[exit 5]', 'exitCode')).toMatchObject({
      text: 'one',
      value: '5',
    })
    expect(takeNote('one', 'exitCode')).toEqual({ text: 'one' })
    expect(notePattern('$(CODE)', ['CODE'])).toBeUndefined()
    // In another order: it is still the first of the values that counts.
    expect(
      notePattern('$(TOTAL) or $(KEPT), $(KEPT)', ['KEPT', 'TOTAL'])!.exec(
        '9 or 5, 5'
      )![1]
    ).toBe('5')
  })
})
