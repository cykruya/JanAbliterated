import { toast } from 'sonner'
import { create } from 'zustand'
import { getServiceHub } from '@/hooks/useServiceHub'
import { withChanges, type McpSettingsChanges } from '@/lib/mcpSettingsPage'

// Define the structure of an MCP server configuration
export type MCPServerConfig = {
  command: string
  args: string[]
  env: Record<string, string>
  active?: boolean
  type?: 'stdio' | 'http' | 'sse'
  url?: string
  headers?: Record<string, string>
  timeout?: number
  // Capability tags used by the orchestrator to route requests (e.g. ["web", "filesystem"])
  capabilities?: string[]
  // Short description of what the server provides, used by the intent classifier
  description?: string
}

// Define the structure of all MCP servers
export type MCPServers = {
  [key: string]: MCPServerConfig
}

export type MCPSettings = {
  /** How long the model waits for a tool, which then goes on. `0` lifts any limit. */
  toolCallTimeoutSeconds: number
  /** How long a server may take for any other answer, such as to list its tools. */
  listToolsTimeoutSeconds: number
  /** How long it may take to accept a file, on top of the time its size takes. */
  uploadTimeoutSeconds: number
  /** How long it may take to show that it still works. */
  healthCheckTimeoutSeconds: number
  /** How often it has to do so. */
  healthCheckIntervalSeconds: number
  /** How long it may take to end when it is told to. */
  stopTimeoutSeconds: number
  /** How long to wait for the user to sign in to a server in the browser. */
  signInTimeoutSeconds: number
  /** How long to wait before a lost server is started again: at first, at most, and how many times as long each time. */
  baseRestartDelayMs: number
  maxRestartDelayMs: number
  backoffMultiplier: number
  enableSmartToolRouting: boolean
  /** When smart routing is on, use a dedicated (e.g. smaller) model for routing instead of the chat model. */
  useLightweightRouterModel: boolean
  routerModelProvider: string
  routerModelId: string
  /** How long the model may take to choose servers. */
  routerTimeoutSeconds: number
  /** How many servers may be chosen for a message. `0` for all. */
  maxRoutedServers: number
  /**
   * Per-tool-result character cap applied before the result enters conversation
   * history, so one oversized result cannot exhaust the model's context. `0`
   * disables the cap.
   */
  maxToolOutputChars: number
  /**
   * How much of the model's context window one result may fill, in percent, where
   * the size of the window is known. The tighter of the two caps wins. `0`
   * leaves `maxToolOutputChars` in sole charge.
   */
  maxToolOutputContextPercent: number
  /** What runs instead of a command, one per line: `npx = $(BUN) x`. */
  commandReplacements: string
}

export const DEFAULT_MCP_SETTINGS: MCPSettings = {
  toolCallTimeoutSeconds: 15,
  listToolsTimeoutSeconds: 30,
  uploadTimeoutSeconds: 60,
  healthCheckTimeoutSeconds: 2,
  healthCheckIntervalSeconds: 30,
  stopTimeoutSeconds: 2,
  signInTimeoutSeconds: 300,
  baseRestartDelayMs: 1000,
  maxRestartDelayMs: 30000,
  backoffMultiplier: 2,
  enableSmartToolRouting: true,
  useLightweightRouterModel: false,
  routerModelProvider: '',
  routerModelId: '',
  routerTimeoutSeconds: 3.5,
  maxRoutedServers: 5,
  maxToolOutputChars: 40000,
  maxToolOutputContextPercent: 25,
  commandReplacements: 'npx = $(BUN) x\nuvx = $(UV) tool run',
}

type MCPServerStoreState = {
  open: boolean
  mcpServers: MCPServers
  settings: MCPSettings
  loading: boolean
  deletedServerKeys: string[]
  getServerConfig: (key: string) => MCPServerConfig | undefined
  setLeftPanel: (value: boolean) => void
  addServer: (key: string, config: MCPServerConfig) => void
  editServer: (key: string, config: MCPServerConfig) => void
  renameServer: (
    oldKey: string,
    newKey: string,
    config: MCPServerConfig
  ) => void
  deleteServer: (key: string) => void
  setServers: (servers: MCPServers) => void
  setSettings: (settings: MCPSettings) => void
  updateSettings: (partial: Partial<MCPSettings>) => void
  /** Keeps what a server says has changed in its settings. */
  keepSettings: (key: string, changes: McpSettingsChanges) => Promise<void>
  syncServers: () => Promise<void>
  syncServersAndRestart: () => Promise<void>
}

export const useMCPServers = create<MCPServerStoreState>()((set, get) => ({
  open: true,
  mcpServers: {}, // Start with empty object
  settings: { ...DEFAULT_MCP_SETTINGS },
  loading: false,
  deletedServerKeys: [],
  setLeftPanel: (value) => set({ open: value }),
  getServerConfig: (key) => {
    const mcpServers = get().mcpServers
    // Return the server configuration if it exists, otherwise return undefined
    return mcpServers[key] ? mcpServers[key] : undefined
  },
  // Add a new MCP server or update if the key already exists
  addServer: (key, config) =>
    set((state) => {
      // Remove the key first if it exists to maintain insertion order
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { [key]: _, ...restServers } = state.mcpServers
      const mcpServers = { [key]: config, ...restServers }
      return { mcpServers }
    }),

  // Edit an existing MCP server configuration
  editServer: (key, config) =>
    set((state) => {
      // Only proceed if the server exists
      if (!state.mcpServers[key]) return state

      const mcpServers = { ...state.mcpServers, [key]: config }
      return { mcpServers }
    }),

  // Rename a server while preserving its position
  renameServer: (oldKey, newKey, config) =>
    set((state) => {
      // Only proceed if the server exists
      if (!state.mcpServers[oldKey]) return state

      const entries = Object.entries(state.mcpServers)
      const mcpServers: MCPServers = {}

      // Rebuild the object with the same order, replacing the old key with the new key
      entries.forEach(([key, serverConfig]) => {
        if (key === oldKey) {
          mcpServers[newKey] = config
        } else {
          mcpServers[key] = serverConfig
        }
      })

      return { mcpServers }
    }),
  setServers: (servers) =>
    set((state) => {
      const mcpServers = { ...state.mcpServers, ...servers }
      return { mcpServers }
    }),
  setSettings: (settings) =>
    set(() => ({
      settings: {
        ...DEFAULT_MCP_SETTINGS,
        ...settings,
      },
    })),
  updateSettings: (partial) =>
    set((state) => ({
      settings: {
        ...state.settings,
        ...partial,
      },
    })),
  // Delete an MCP server by key
  deleteServer: (key) =>
    set((state) => {
      // Create a copy of the current state
      const updatedServers = { ...state.mcpServers }

      // Delete the server if it exists
      if (updatedServers[key]) {
        delete updatedServers[key]
      }
      return {
        mcpServers: updatedServers,
        deletedServerKeys: [...state.deletedServerKeys, key],
      }
    }),
  keepSettings: async (key, { env, headers }) => {
    const config = get().mcpServers[key]
    if (!config) return
    get().editServer(key, {
      ...config,
      env: withChanges(config.env, env),
      ...(headers ? { headers: withChanges(config.headers, headers) } : {}),
    })
    await get().syncServers()
  },
  syncServers: async () => {
    const { mcpServers, settings } = get()
    try {
      await getServiceHub()
        .mcp()
        .updateMCPConfig(
          JSON.stringify({ mcpServers, mcpSettings: settings })
        )
    } catch (error) {
      toast.error('MCP servers', { description: String(error) })
      throw error
    }
  },
  syncServersAndRestart: async () => {
    await get().syncServers()
    await getServiceHub().mcp().restartMCPServers()
  },
}))
