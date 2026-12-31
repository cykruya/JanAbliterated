import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Route as McpServersRoute } from '../mcp-servers'
import { useAppState } from '@/hooks/useAppState'
import type * as McpServers from '@/hooks/useMCPServers'
import { DEFAULT_MCP_SETTINGS } from '@/hooks/useMCPServers'
import { note, usePrompts } from '@/hooks/usePrompts'

const activateMCPServer = vi.fn()
const deactivateMCPServer = vi.fn()
const getConnectedServers = vi.fn().mockResolvedValue([])
const updateSettings = vi.fn()

vi.mock('@/containers/SettingsMenu', () => ({
  default: () => <div data-testid="settings-menu">Settings Menu</div>,
}))

vi.mock('@/containers/HeaderPage', () => ({
  default: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="header-page">{children}</div>
  ),
}))

vi.mock('@/containers/Card', () => ({
  Card: ({ header, children }: { header?: React.ReactNode; children: React.ReactNode }) => (
    <div data-testid="card">
      {header}
      {children}
    </div>
  ),
  CardItem: ({
    title,
    description,
    actions,
  }: {
    title?: React.ReactNode
    description?: React.ReactNode
    actions?: React.ReactNode
  }) => (
    <div data-testid="card-item">
      <div>{title}</div>
      <div>{description}</div>
      <div>{actions}</div>
    </div>
  ),
}))

vi.mock('@/containers/dialogs/AddEditMCPServer', () => ({
  default: () => null,
}))

vi.mock('@/containers/dialogs/DeleteMCPServerConfirm', () => ({
  default: () => null,
}))

vi.mock('@/containers/dialogs/EditJsonMCPserver', () => ({
  default: () => null,
}))

vi.mock('@/containers/McpRouterModelPicker', () => ({
  McpRouterModelPicker: () => null,
}))

vi.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
  }: {
    children: React.ReactNode
    onClick?: () => void
  }) => <button onClick={onClick}>{children}</button>,
}))

vi.mock('@/components/ui/switch', () => ({
  Switch: ({
    checked,
    onCheckedChange,
    disabled,
  }: {
    checked?: boolean
    onCheckedChange?: (value: boolean) => void
    disabled?: boolean
  }) => (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={checked}
      onClick={() => onCheckedChange?.(!checked)}
    >
      toggle
    </button>
  ),
}))

vi.mock('@/components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}))

vi.mock('@/hooks/useServiceHub', () => ({
  useServiceHub: () => ({
    mcp: () => ({
      activateMCPServer,
      deactivateMCPServer,
      getConnectedServers,
    }),
  }),
}))

vi.mock('@/hooks/useToolApproval', () => ({
  useToolApproval: () => ({
    allowAllMCPPermissions: true,
    setAllowAllMCPPermissions: vi.fn(),
  }),
}))

vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: (selector: (state: { providers: never[] }) => unknown) =>
    selector({ providers: [] }),
}))

const routing = vi.hoisted(() => ({ on: false }))
vi.mock('@/hooks/useMCPServers', async (original) => ({
  DEFAULT_MCP_SETTINGS: (await original<typeof McpServers>()).DEFAULT_MCP_SETTINGS,
  useMCPServers: () => ({
    mcpServers: {
      NotesMCP: {
        command: 'npx',
        args: ['notes'],
        env: {},
        type: 'stdio',
        active: false,
      },
    },
    settings: {
      ...DEFAULT_MCP_SETTINGS,
      enableSmartToolRouting: routing.on,
    },
    addServer: vi.fn(),
    editServer: vi.fn(),
    renameServer: vi.fn(),
    deleteServer: vi.fn(),
    syncServers: vi.fn(),
    syncServersAndRestart: vi.fn(),
    getServerConfig: () => ({
      command: 'npx',
      args: ['notes'],
      env: {},
      type: 'stdio',
      active: false,
    }),
    setSettings: vi.fn(),
    updateSettings,
  }),
}))

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params?.serverKey ? `${key}:${params.serverKey}` : key,
  }),
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}))

vi.mock('@/types/events', () => ({
  SystemEvent: {
    MCP_UPDATE: 'mcp-update',
  },
}))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: (_path: string) => (config: { component: React.ComponentType }) => config,
}))

vi.mock('@/constants/routes', () => ({
  route: {
    settings: {
      mcp_servers: '/settings/mcp-servers',
    },
  },
}))

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}))

describe('MCP servers route error handling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAppState.setState({
      errorMessage: undefined,
    })
    getConnectedServers.mockResolvedValue([])
  })

  it('stores a normalized activation error when activation rejects with an Error', async () => {
    activateMCPServer.mockRejectedValueOnce(new Error('stdio startup failed'))

    const Component = McpServersRoute.component as React.ComponentType
    render(<Component />)

    const toggles = screen.getAllByRole('button', { name: 'toggle' })
    await act(async () => {
      fireEvent.click(toggles[toggles.length - 1])
    })

    await waitFor(() => {
      expect(useAppState.getState().errorMessage).toEqual({
        message: 'stdio startup failed',
        subtitle: 'mcp-servers:checkParams',
      })
    })
  })

  it('stores a normalized activation error when activation rejects with an object payload', async () => {
    activateMCPServer.mockRejectedValueOnce({ message: 'wrapped startup failed' })

    const Component = McpServersRoute.component as React.ComponentType
    render(<Component />)

    const toggles = screen.getAllByRole('button', { name: 'toggle' })
    await act(async () => {
      fireEvent.click(toggles[toggles.length - 1])
    })

    await waitFor(() => {
      expect(useAppState.getState().errorMessage?.message).toBe('wrapped startup failed')
    })
  })
})

// #8557: users had no way to bound an MCP result before it filled the context.
describe('max tool output characters control', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getConnectedServers.mockResolvedValue([])
  })

  const capInput = (): HTMLInputElement => {
    const inputs = screen.getAllByRole<HTMLInputElement>('spinbutton')
    const found = inputs.find((i) => i.value === '40000')
    if (!found) throw new Error('cap input not rendered')
    return found
  }

  it('shows the configured cap and saves an edited one', async () => {
    const Component = McpServersRoute.component as React.ComponentType
    await act(async () => {
      render(<Component />)
    })

    fireEvent.change(capInput(), { target: { value: '12000' } })

    expect(updateSettings).toHaveBeenCalledWith({ maxToolOutputChars: 12000 })
  })

  it('accepts 0 as an explicit opt-out rather than rejecting it', async () => {
    const Component = McpServersRoute.component as React.ComponentType
    await act(async () => {
      render(<Component />)
    })

    fireEvent.change(capInput(), { target: { value: '0' } })

    expect(updateSettings).toHaveBeenCalledWith({ maxToolOutputChars: 0 })
  })

  it('restores the default when the field is cleared', async () => {
    // An empty box must not persist as "0 characters of tool output".
    const Component = McpServersRoute.component as React.ComponentType
    await act(async () => {
      render(<Component />)
    })

    fireEvent.change(capInput(), { target: { value: '' } })

    expect(updateSettings).toHaveBeenCalledWith({ maxToolOutputChars: 40000 })
  })
})

describe('waits and limits of MCP servers', () => {
  const show = async () => {
    vi.clearAllMocks()
    getConnectedServers.mockResolvedValue([])
    const Component = McpServersRoute.component as React.ComponentType
    await act(async () => {
      render(<Component />)
    })
  }

  it.each([
    ['tool-call-timeout', 'toolCallTimeoutSeconds', 15],
    ['list-tools-timeout', 'listToolsTimeoutSeconds', 30],
    ['upload-timeout', 'uploadTimeoutSeconds', 60],
    ['health-check-timeout', 'healthCheckTimeoutSeconds', 2],
    ['health-check-interval', 'healthCheckIntervalSeconds', 30],
    ['base-restart-delay', 'baseRestartDelayMs', 1000],
    ['max-restart-delay', 'maxRestartDelayMs', 30000],
    ['backoff-multiplier', 'backoffMultiplier', 2],
    ['stop-timeout', 'stopTimeoutSeconds', 2],
    ['sign-in-timeout', 'signInTimeoutSeconds', 300],
    ['router-timeout', 'routerTimeoutSeconds', 3.5],
    ['max-routed-servers', 'maxRoutedServers', 5],
  ])('are all in the page: %s', async (id, setting, initial) => {
    routing.on = true
    await show()
    const input = screen.getByTestId(`mcp-${id}`)
    expect(input).toHaveValue(initial)
    for (const [typed, value] of [['0', 0], ['7', 7], ['', initial]] as const) {
      fireEvent.change(input, { target: { value: typed } })
      expect(updateSettings).toHaveBeenLastCalledWith({ [setting]: value })
    }
    updateSettings.mockClear()
    fireEvent.change(input, { target: { value: '1.25' } })
    if (['routerTimeoutSeconds', 'backoffMultiplier'].includes(setting)) {
      expect(updateSettings).toHaveBeenCalledWith({ [setting]: 1.25 })
    } else {
      expect(updateSettings).not.toHaveBeenCalled()
    }
  })

  it('has those of routing only while it is on', async () => {
    routing.on = false
    await show()
    expect(screen.queryByTestId('mcp-router-timeout')).not.toBeInTheDocument()
  })

  it('has the notes in the results of their tools', async () => {
    usePrompts.setState({ texts: {} })
    await show()
    const row = within(screen.getByTestId('note-oldProgress'))
    fireEvent.click(row.getAllByRole('button')[0])
    fireEvent.change(row.getByRole('textbox'), { target: { value: '$(SECONDS) s old' } })
    expect(note('oldProgress', 40)).toBe('40 s old')
    expect(screen.getByTestId('note-stillRunning')).toBeInTheDocument()
  })
})
