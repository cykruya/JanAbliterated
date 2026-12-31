import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { describeServer, closeServerSettings, listeners } = vi.hoisted(() => ({
  describeServer: vi.fn(),
  closeServerSettings: vi.fn(),
  listeners: new Set<() => void>(),
}))
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      [key, ...Object.values(values ?? {})].join(' '),
    i18n: { language: 'vn' },
  }),
}))
vi.mock('@/hooks/useServiceHub', () => {
  const hub = {
    mcp: () => ({ describeServer, closeServerSettings }),
    events: () => ({
      listen: async (_: string, listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }),
  }
  return { useServiceHub: () => hub, getServiceHub: () => hub }
})
const openExternalUrl = vi.hoisted(() => vi.fn())
vi.mock('@/lib/externalLink', () => ({ openExternalUrl }))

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
const renderDialog = (of = config) =>
  render(<McpServerSettings serverName="some" config={of} onClose={vi.fn()} />)

describe('McpServerSettings', () => {
  beforeEach(() => {
    usePrompts.setState({ texts: {}, tools: {} })
    describeServer.mockReset()
    closeServerSettings.mockReset()
    describeServer.mockResolvedValue({
      tools,
      settingsPage: 'http://127.0.0.1:4321/key/?tab=1',
    })
  })

  it("opens the server's website, and tells it what Jan looks like", async () => {
    const { unmount } = renderDialog()
    const frame = (await screen.findByTestId('mcp-settings-page')) as HTMLIFrameElement
    expect(describeServer).toHaveBeenCalledWith('some', config)
    const { origin, pathname, searchParams } = new URL(frame.src)
    expect(origin + pathname).toBe('http://127.0.0.1:4321/key/')
    expect(Object.fromEntries(searchParams)).toMatchObject({ tab: '1', theme: 'light', locale: 'vi' })
    // It cannot take the place of the app.
    expect(frame.getAttribute('sandbox')).not.toContain('top-navigation')

    // What the server says of its tools can change with the settings.
    describeServer.mockResolvedValue({ tools: [{ ...tools[0], name: 'shout' }], settingsPage: 'http://127.0.0.1:4321/other/' })
    await waitFor(() => expect(listeners.size).toBe(1))
    listeners.forEach((listener) => listener())
    expect(await screen.findByTestId('tool-shout')).toBeInTheDocument()
    expect(screen.getByTestId('mcp-settings-page')).toBe(frame)
    expect(frame.src).toContain('/key/')

    expect(closeServerSettings).not.toHaveBeenCalled()
    unmount()
    await waitFor(() => expect(closeServerSettings).toHaveBeenCalledWith('some'))
    expect(listeners.size).toBe(0)
  })

  it('opens that of another computer in the browser', async () => {
    describeServer.mockResolvedValue({ tools, settingsPage: 'https://nas.lan/settings' })
    renderDialog()
    await userEvent.click(await screen.findByRole('button', { name: 'mcp-servers:serverSettings.openPage' }))
    expect(openExternalUrl).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/nas\.lan\/settings\?theme=light&/))
    expect(screen.queryByTestId('mcp-settings-page')).not.toBeInTheDocument()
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

  it('does not show what comes from the settings of the server itself', async () => {
    const tool = { ...tools[0], description: 'Says it. In German. Loudly.' }
    describeServer.mockResolvedValue({
      tools: [{ ...tool, _meta: { 'jan/note': 'In German.' } }],
      settingsPage: null,
    })
    renderDialog()
    const row = within(await screen.findByTestId('tool-say'))
    await userEvent.click(row.getByRole('button'))
    expect(row.getByRole('textbox')).toHaveValue('Says it. Loudly.')
  })

  it('edits what a server says in general, even if it says nothing', async () => {
    describeServer.mockResolvedValue({ tools, settingsPage: null, instructions: 'Ask first.' })
    const { unmount } = renderDialog()
    const general = async () => within(await screen.findByTestId('tool-'))
    let row = await general()
    await userEvent.click(row.getByRole('button', { name: 'mcp-servers:prompts.general' }))
    expect(row.getByRole('textbox')).toHaveValue('Ask first.')
    unmount()

    describeServer.mockResolvedValue({ tools, settingsPage: null, instructions: '' })
    renderDialog()
    row = await general()
    await userEvent.click(row.getByRole('button', { name: 'mcp-servers:prompts.general' }))
    await userEvent.type(row.getByRole('textbox'), 'Be nice.')
    expect(usePrompts.getState().tools).toEqual({
      'mcp:some': { '': { '': 'Be nice.' } },
    })
  })

  it('says why a server could not be asked', async () => {
    describeServer.mockRejectedValue('no such program')
    renderDialog()
    expect(await screen.findByRole('alert')).toHaveTextContent('no such program')
  })
})
