import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const describeServer = vi.hoisted(() => vi.fn())
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      [key, ...Object.values(values ?? {})].join(' '),
    i18n: { language: 'vn' },
  }),
}))
vi.mock('@/hooks/useServiceHub', () => {
  const hub = {
    mcp: () => ({ describeServer }),
    core: () => ({
      convertFileSrc: (path: string, scheme: string) => `${scheme}://localhost/${path}`,
    }),
  }
  return { useServiceHub: () => hub, getServiceHub: () => hub }
})

import { McpServerSettings } from '../McpServerSettings'
import { usePrompts } from '@/hooks/usePrompts'
import type { MCPServerConfig } from '@/hooks/useMCPServers'

const config: MCPServerConfig = {
  command: 'npx',
  args: ['-y', 'some-server'],
  env: { TOKEN: 'secret', OTHER: '1' },
}
const tools = [
  { name: 'say', description: 'Says it', inputSchema: {}, server: 'some' },
]
const onSave = vi.fn().mockResolvedValue(undefined)
const renderDialog = (of = config) =>
  render(
    <McpServerSettings serverName="some" config={of} onClose={vi.fn()} onSave={onSave} />
  )

/** The page in the frame: what it says, and what it is told. */
async function thePage() {
  const frame = (await screen.findByTestId('mcp-settings-page')) as HTMLIFrameElement
  const told = vi.spyOn(frame.contentWindow!, 'postMessage')
  return {
    frame,
    told,
    says: (data: unknown, source: unknown = frame.contentWindow) =>
      act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', { data, source: source as Window })
        )
      }),
  }
}
const save = () => screen.getByRole('button', { name: 'common:save' })

describe('McpServerSettings', () => {
  beforeEach(() => {
    vi.stubGlobal('VERSION', '1.2.3')
    usePrompts.setState({ texts: {}, tools: {} })
    onSave.mockClear()
    describeServer.mockReset()
    describeServer.mockResolvedValue({ tools, settingsPage: 'page-id' })
  })

  it("shows the server's page, sandboxed, and hands it the settings", async () => {
    renderDialog()
    const { frame, told, says } = await thePage()
    expect(describeServer).toHaveBeenCalledWith('some', config)
    expect(frame.src).toBe('mcp-ui://localhost/page-id')
    expect(frame.getAttribute('sandbox')).not.toContain('same-origin')

    await says({ jsonrpc: '2.0', id: 7, method: 'ui/initialize', params: {} })
    const [answer] = told.mock.calls.map(([message]) => message).filter((m) => m.id === 7)
    expect(answer.result.hostInfo).toEqual({ name: 'JanAbliterated', version: '1.2.3' })
    expect(answer.result.hostContext).toMatchObject({
      'theme': 'light',
      'locale': 'vi',
      'jan/settings': { env: config.env, headers: {} },
    })
    await says({
      jsonrpc: '2.0',
      method: 'ui/notifications/size-changed',
      params: { height: 321 },
    })
    expect(frame.style.height).toBe('321px')
    await says({ jsonrpc: '2.0', id: 'x', method: 'tools/call', params: {} })
    expect(told).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'x', error: expect.anything() }),
      '*'
    )
  })

  it('saves what is changed in it, and nothing before that', async () => {
    renderDialog()
    const { frame, says } = await thePage()
    const change = (env: unknown) => ({
      jsonrpc: '2.0',
      method: 'jan/settings-changed',
      params: { env },
    })
    expect(save()).toBeDisabled()
    await says(change({ TOKEN: 'theirs' }), window)
    expect(save()).toBeDisabled()

    await says(change({ TOKEN: ' new ' }))
    await says(change({ NEW: 'x', OTHER: null, BAD: 5 }))
    expect(onSave).not.toHaveBeenCalled()
    describeServer.mockResolvedValue({
      tools: [{ ...tools[0], name: 'shout' }],
      settingsPage: 'other-id',
    })
    await userEvent.click(save())
    expect(onSave).toHaveBeenCalledWith({
      ...config,
      env: { TOKEN: ' new ', NEW: 'x' },
    })
    // The tools as they are now, but the same page.
    expect(await screen.findByTestId('tool-shout')).toBeInTheDocument()
    expect(frame).toBeInTheDocument()
    expect(frame.src).toContain('page-id')
    await waitFor(() => expect(save()).toBeDisabled())
  })

  it('sets up a remote server by its headers', async () => {
    const remote: MCPServerConfig = {
      command: '',
      args: [],
      env: {},
      type: 'http',
      url: 'https://x',
    }
    renderDialog(remote)
    const { says } = await thePage()
    await says({
      jsonrpc: '2.0',
      method: 'jan/settings-changed',
      params: { headers: { Authorization: 'Bearer x' }, env: { A: 'b' } },
    })
    await userEvent.click(save())
    expect(onSave).toHaveBeenCalledWith({
      ...remote,
      headers: { Authorization: 'Bearer x' },
    })
  })

  it('edits what any server says of its tools, with or without a page', async () => {
    describeServer.mockResolvedValue({ tools, settingsPage: null })
    renderDialog()
    const row = within(await screen.findByTestId('tool-say'))
    expect(screen.queryByTestId('mcp-settings-page')).not.toBeInTheDocument()
    await userEvent.click(row.getByRole('button'))
    await userEvent.type(row.getByRole('textbox'), ' aloud')
    expect(usePrompts.getState().tools).toEqual({
      'mcp:some': { say: { '': 'Says it aloud' } },
    })
  })

  it('says why a server could not be asked', async () => {
    describeServer.mockRejectedValue('no such program')
    renderDialog()
    expect(await screen.findByRole('alert')).toHaveTextContent('no such program')
  })
})
