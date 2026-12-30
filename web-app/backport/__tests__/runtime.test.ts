import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

describe('runtime', () => {
  let observer: MutationObserver
  beforeAll(async () => {
    vi.stubGlobal(
      'MutationObserver',
      class extends MutationObserver {
        constructor(callback: MutationCallback) {
          super(callback)
          // eslint-disable-next-line @typescript-eslint/no-this-alias
          observer = this
        }
      }
    )
    // The build fills the queries in.
    vi.spyOn(JSON, 'parse').mockReturnValueOnce([
      { id: 0, subject: '.a', inner: '> svg' },
    ])
    vi.stubGlobal('CSS', { supports: () => false })
    await import('../runtime')
  })
  afterAll(() => observer.disconnect())

  it('marks what :has() would match, and unmarks it', async () => {
    document.body.innerHTML = '<div class="a"><svg></svg></div><div class="a"></div>'
    await vi.waitFor(() =>
      expect(document.querySelectorAll('[data-has-0]')).toHaveLength(1)
    )
    document.querySelector('svg')!.remove()
    await vi.waitFor(() =>
      expect(document.querySelectorAll('[data-has-0]')).toHaveLength(0)
    )
  })

  it('converts stylesheets added later and skips selectors nobody can read', async () => {
    document.head.innerHTML =
      '<style>.p:has(input:checked){color:red}.p:has(input(:x)){color:lime}</style>'
    await vi.waitFor(() =>
      expect(document.querySelectorAll('style')).toHaveLength(2)
    )
    expect(document.querySelectorAll('style')[1].textContent).toContain(
      '.p[data-has-1]{color:red}'
    )
    document.body.innerHTML =
      '<div class="p"><input type="checkbox" checked></div>'
    await vi.waitFor(() =>
      expect(document.querySelector('[data-has-1]')).not.toBeNull()
    )
    expect(document.querySelector('[data-has-2]')).toBeNull()
  })

  it('gives an aborted signal a reason', () => {
    const controller = new AbortController()
    controller.abort('why')
    expect(controller.signal.reason).toBe('why')
    expect(AbortSignal.any([controller.signal]).reason).toBe('why')
  })
})
