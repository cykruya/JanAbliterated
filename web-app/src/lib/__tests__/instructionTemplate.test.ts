import { describe, it, expect, vi } from 'vitest'
import { renderInstructions } from '../instructionTemplate'

describe('renderInstructions', () => {
  it('replaces $(CURRENTDATE) with today when no params provided', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2025-08-16T00:00:00Z'))

    const input = 'Today is $(CURRENTDATE).'
    const out = renderInstructions(input)

    expect(out).not.toBe(input)
    expect(out).toMatch(/^Today is /)
    expect(out).not.toContain('$(CURRENTDATE)')

    vi.useRealTimers()
  })

  it('replaces multiple occurrences of $(CURRENTDATE)', () => {
    const input = 'A $(CURRENTDATE) B $(CURRENTDATE) C'
    const out = renderInstructions(input)
    expect(out).not.toContain('$(CURRENTDATE)')
    expect(out.startsWith('A ')).toBe(true)
    expect(out.includes(' B ')).toBe(true)
    expect(out.endsWith(' C')).toBe(true)
  })

  it('still knows how the date was written before', () => {
    const [now, before] = ['$(CurrentDate)', '{{ current_date }}'].map((date) =>
      renderInstructions(`Today is ${date}. $(date) {{other}}`)
    )
    expect(before).toBe(now)
    expect(now).toMatch(/^Today is \w+ \d+, \d+\. \$\(date\) \{\{other\}\}$/)
  })
})
