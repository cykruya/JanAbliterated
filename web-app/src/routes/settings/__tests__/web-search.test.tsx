import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const h = vi.hoisted(() => ({
  webSearch: vi.fn(),
  invoke: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@janhq/tauri-plugin-websearch-api', () => ({ webSearch: h.webSearch }))
vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: () => ({ core: () => ({ invoke: h.invoke }) }),
}))
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (config: unknown) => config,
}))
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/containers/HeaderPage', () => ({ default: () => null }))
vi.mock('@/containers/SettingsMenu', () => ({ default: () => null }))

import { Route } from '../web-search'
import presets from '@/constants/webSearchPresets.json'
import {
  DEFAULT_WEB_LIMITS,
  EMPTY_SEARCH_ENGINE,
  useWebSearchConfig,
} from '@/hooks/useWebSearchConfig'
import { useToolApproval } from '@/hooks/useToolApproval'
import { webToolValues } from '@/lib/webSearchTool'

const renderPage = () => {
  const Page = (Route as unknown as { component: React.ComponentType }).component
  return render(<Page />)
}
const field = (name: string) =>
  screen.getByTestId(`web-search-${name}`) as HTMLInputElement
const pick = async (trigger: string, item: string) => {
  await userEvent.click(screen.getByTestId(trigger))
  await userEvent.click(await screen.findByRole('menuitem', { name: item }))
}

describe('web search settings', () => {
  beforeEach(() => {
    h.webSearch.mockReset()
    useWebSearchConfig.setState({
      webSearchEnabled: true,
      engine: EMPTY_SEARCH_ENGINE,
      apiKey: '',
    })
  })

  it('takes an engine typed in by hand', async () => {
    renderPage()
    const typed = {
      url: 'https://s.test/?q={query}',
      headers: 'X-Token: {api_key}',
      payload: 'data',
      results: 'items',
      title: 'name',
      link: 'href',
      snippet: 'text',
      date: 'when',
    }
    for (const [name, value] of Object.entries(typed))
      fireEvent.change(field(name), { target: { value } })

    // Only a POST has a body.
    expect(screen.queryByTestId('web-search-body')).not.toBeInTheDocument()
    await pick('web-search-method', 'POST')
    fireEvent.change(field('body'), { target: { value: '{"q":"{query}"}' } })
    await pick('web-search-format', 'HTML')

    expect(useWebSearchConfig.getState().engine).toEqual({
      ...typed,
      method: 'POST',
      body: '{"q":"{query}"}',
      format: 'html',
    })
  })

  it('goes as far as the user wants', () => {
    renderPage()
    expect(field('timeoutSeconds')).toHaveValue(30)
    fireEvent.change(field('timeoutSeconds'), { target: { value: '0' } })
    fireEvent.change(field('mostResults'), { target: { value: '50' } })
    fireEvent.change(field('userAgent'), { target: { value: 'Mine/1' } })
    const { limits, userAgent } = useWebSearchConfig.getState()
    expect(limits).toEqual({
      ...DEFAULT_WEB_LIMITS,
      timeoutSeconds: 0,
      mostResults: 50,
    })
    expect(userAgent).toBe('Mine/1')
    // The model is told.
    expect(webToolValues()).toEqual({
      DEFAULTRESULTS: '5',
      MOSTRESULTS: '50',
    })
  })

  it('lets the user have each tool ask first', () => {
    renderPage()
    useToolApproval.setState({ approvedToolsGlobal: ['web_search', 'other'] })
    fireEvent.click(screen.getByTestId('ask-first-web_search'))
    const { asksFirst, approvedToolsGlobal } = useToolApproval.getState()
    expect(asksFirst).toEqual({ web_search: true })
    expect(approvedToolsGlobal).toEqual(['other'])
  })

  it('offers the engines Jan came with and the requested new ones', () => {
    expect(presets.map((p) => p.name)).toEqual(
      expect.arrayContaining([
        'Exa',
        'Tavily',
        'SearXNG',
        'You.com',
        'YaCy',
        'DuckDuckGo',
        'Bing',
        'Yandex',
      ])
    )
    // The same fields the form has, no more and no less.
    for (const preset of presets)
      expect(Object.keys(preset.config).sort()).toEqual(
        Object.keys(EMPTY_SEARCH_ENGINE).sort()
      )
  })

  it('fills the form from a preset, and leaves it editable', async () => {
    useWebSearchConfig.setState({ apiKey: 'for-the-previous-engine' })
    renderPage()
    await pick('web-search-preset', 'Bing')

    const bing = presets.find((p) => p.name === 'Bing')!.config
    expect(field('url').value).toBe(bing.url)
    expect(field('results').value).toBe('item')
    expect(useWebSearchConfig.getState().apiKey).toBe('')

    fireEvent.change(field('url'), { target: { value: 'https://cn.bing.com/' } })
    expect(useWebSearchConfig.getState().engine).toEqual({
      ...bing,
      url: 'https://cn.bing.com/',
    })
  })

  it('tries the engine out', async () => {
    renderPage()
    expect(screen.getByTestId('web-search-test-run')).toBeDisabled()
    fireEvent.change(field('url'), { target: { value: 'https://s.test/' } })
    fireEvent.change(screen.getByTestId('web-search-test-query'), {
      target: { value: 'jan' },
    })

    h.webSearch.mockResolvedValueOnce([
      { title: 'Found', url: 'https://a.test/', snippet: 'here' },
    ])
    fireEvent.click(screen.getByTestId('web-search-test-run'))
    expect(await screen.findByText('Found')).toBeInTheDocument()
    expect(h.webSearch).toHaveBeenCalledWith('jan')

    h.webSearch.mockRejectedValueOnce({ message: 'no list' })
    fireEvent.click(screen.getByTestId('web-search-test-run'))
    await waitFor(() =>
      expect(screen.getByTestId('web-search-test-error')).toHaveTextContent(
        'no list'
      )
    )
    expect(screen.queryByText('Found')).not.toBeInTheDocument()
  })
})
