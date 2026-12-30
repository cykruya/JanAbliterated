import { beforeEach, describe, expect, it } from 'vitest'
import { note, takeNote, usePrompts } from '@/hooks/usePrompts'
import { NOTES, notePattern, printf, type NoteId } from '../notes'

// The same as in `notes.rs`: whoever writes a note, the user's format means the same.
describe('printf', () => {
  it.each([
    ['%d seconds, %s', '15 seconds, a中c'],
    ['%2$s %1$d %1$03lld', 'a中c 15 015'],
    ['100%% %i%%', '100% 15%'],
    ['[%5d|%-5d]', '[   15|%-5d]'],
    ['[%-5d] [%6.2s]', '[15   ] [    a中]'],
    ['%+d %1$ d %3$05d %3$.4d', '+15  15 -0255 -0255'],
    ['%x %1$#X %1$#o %1$c %1$u', 'f 0XF 017 \u{f} 15'],
    ['%s %s %s %s', '15 a中c -255 %s'],
    // Neither of these is one for its value, and neither may do any harm.
    ['%d %d %f %n %9$d %0$d %', '15 %d %f %n %9$d %0$d %'],
  ])('fills in %j', (format, expected) => {
    expect(printf(format, [15, 'a中c', -255])).toBe(expected)
  })

  it('does not make a text of any width', () => {
    expect(printf('%99999999999d', [1])).toHaveLength(1000)
  })
})

describe('notes', () => {
  beforeEach(() => usePrompts.setState({ texts: {}, tools: {} }))

  it.each(Object.keys(NOTES) as NoteId[])('names the values of %s', (id) => {
    const values = (NOTES[id].values ?? []).map((value) => {
      expect(value).toMatch(/^%[ds] \w/)
      return value.startsWith('%d') ? 7 : 'x'
    })
    expect(note(id, ...values)).not.toContain('%')
  })

  it('are as the user wants them, or not there', () => {
    expect(note('oldProgress', 40)).toBe('[This report is from 40 seconds ago.]')
    usePrompts.getState().setPrompt('oldProgress', 'vor %d s, 100%%')
    expect(note('oldProgress', 40)).toBe('vor 40 s, 100%')
    usePrompts.getState().setPrompt('oldProgress', '')
    expect(note('oldProgress', 40)).toBe('')
    usePrompts.getState().setPrompt('oldProgress', NOTES.oldProgress.text)
    expect(usePrompts.getState().texts).toEqual({})
  })

  it('are found again, changed or as they come', () => {
    const { setPrompt } = usePrompts.getState()
    setPrompt('exitCode', 'Code: %d (%%)')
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
    expect(notePattern('%s')).toBeUndefined()
  })
})
