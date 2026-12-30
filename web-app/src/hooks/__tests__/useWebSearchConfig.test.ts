import { beforeEach, describe, expect, it, vi } from 'vitest'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: () => ({ core: () => ({ invoke }) }),
}))

import {
  EMPTY_SEARCH_ENGINE,
  isWebSearchActive,
  useWebSearchConfig,
  webSearchSettled,
} from '../useWebSearchConfig'

describe('useWebSearchConfig', () => {
  beforeEach(() => {
    invoke.mockReset().mockResolvedValue(undefined)
    useWebSearchConfig.setState({
      webSearchEnabled: false,
      engine: EMPTY_SEARCH_ENGINE,
      apiKey: '',
    })
  })

  it('is off until switched on and told what to search with', () => {
    expect(isWebSearchActive()).toBe(false)
    useWebSearchConfig.getState().setWebSearchEnabled(true)
    expect(isWebSearchActive()).toBe(false)
    useWebSearchConfig.getState().updateEngine({ url: 'http://localhost/?q=' })
    expect(isWebSearchActive()).toBe(true)
    useWebSearchConfig.getState().setWebSearchEnabled(false)
    expect(isWebSearchActive()).toBe(false)
  })

  it('converts what an earlier version has saved', () => {
    const { migrate } = useWebSearchConfig.persist.getOptions()
    const engine = {
      url: 'https://a.test/?q={query}&n={count}',
      headers: 'x-api-key: {api_key}',
      body: '{"q":"{query}","n":{count}}',
      results: 'a{1}',
    }
    expect(migrate!({ webSearchEnabled: true, engine }, 0)).toEqual({
      webSearchEnabled: true,
      engine: {
        ...EMPTY_SEARCH_ENGINE,
        url: 'https://a.test/?q=$(QUERY)&n=$(COUNT)',
        headers: 'x-api-key: $(APIKEY)',
        body: '{"q":"$(QUERY)","n":$(COUNT)}',
        results: 'a{1}',
      },
    })
  })

  it('never puts the key into the settings file', () => {
    useWebSearchConfig.getState().setApiKey('secret')
    const { partialize } = useWebSearchConfig.persist.getOptions()
    expect(
      JSON.stringify(partialize!(useWebSearchConfig.getState()))
    ).not.toContain('secret')
  })

  it('stores the key as typed last, however slow the store is', async () => {
    const stored: string[] = []
    let delay = 20
    invoke.mockImplementation(async (_cmd, { value }) => {
      await new Promise((r) => setTimeout(r, (delay -= 10)))
      stored.push(value)
    })
    useWebSearchConfig.getState().setApiKey('a')
    useWebSearchConfig.getState().setApiKey('ab')
    await webSearchSettled()

    expect(invoke).toHaveBeenLastCalledWith('set_secret', {
      key: 'web-search-api-key',
      value: 'ab',
    })
    expect(stored).toEqual(['a', 'ab'])
  })
})
