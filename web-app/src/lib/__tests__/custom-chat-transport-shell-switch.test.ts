import { describe, expect, it, vi, beforeEach } from 'vitest'

// #9222: a user who turns the chat shell off must get neither the tool nor the
// prompt paragraph that describes it.
const h = vi.hoisted(() => ({
  sandbox: true,
  schemas: vi.fn(),
  mcpTools: [] as object[],
  instructions: async (): Promise<Record<string, string>> => ({}),
}))

vi.mock('@/lib/agentTools', () => ({
  SHELL_TOOLS: new Set(['NewShell', 'RunCommand']),
  RUNNING_CALL_TOOL: 'running_call',
  getAgentToolSchemas: h.schemas,
  sandboxEnforces: () => h.sandbox,
  memoryDigestNow: () => '',
  refreshMemoryDigest: async () => '',
}))
vi.mock('@/hooks/useServiceHub', () => ({
  useServiceStore: {
    getState: () => ({
      serviceHub: {
        mcp: () => ({
          getTools: async () => h.mcpTools,
          getServerInstructions: () => h.instructions(),
        }),
        rag: () => ({ getTools: async () => [] }),
      },
    }),
  },
}))
vi.mock('@/hooks/useToolAvailable', () => ({
  useToolAvailable: { getState: () => ({ getDisabledTools: () => [] }) },
}))
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({
      selectedModel: { capabilities: ['tools'] },
      selectedProvider: '',
      getProviderByName: () => null,
    }),
  },
}))
vi.mock('@/hooks/useAssistant', () => ({
  useAssistant: { getState: () => ({ currentAssistant: null }) },
}))
vi.mock('@/hooks/useThreads', () => ({
  useThreads: { getState: () => ({ threads: {} }) },
}))
vi.mock('@/hooks/useAttachments', () => ({
  useAttachments: { getState: () => ({ enabled: false }) },
}))
vi.mock('@/hooks/useMCPServers', () => ({
  useMCPServers: {
    getState: () => ({ settings: { enableSmartToolRouting: false } }),
  },
}))
vi.mock('@/hooks/useWebSearchConfig', () => ({
  isWebSearchActive: () => false,
}))
vi.mock('@/lib/extension', () => ({
  ExtensionManager: { getInstance: () => ({ get: () => null }) },
}))
vi.mock('@/lib/mcp-orchestrator', () => ({
  mcpOrchestrator: { getRelevantTools: vi.fn() },
}))
vi.mock('../model-factory', () => ({
  ModelFactory: { createModel: vi.fn() },
}))

import { CustomChatTransport } from '../custom-chat-transport'
import { usePrompts } from '@/hooks/usePrompts'
import { useChatShell } from '@/hooks/useChatShell'

const switchOff = (threadId = 'thread-1') =>
  useChatShell.getState().setShellEnabled(threadId, false)

describe('chat shell switch (#9222)', () => {
  let transport: CustomChatTransport

  beforeEach(() => {
    useChatShell.setState({ mode: 'appcontainer', offThreads: {} })
    h.sandbox = true
    h.schemas.mockReset()
    h.schemas.mockResolvedValue(
      ['NewShell', 'RunCommand', 'running_call', 'read'].map((name) => ({
        type: 'function',
        function: {
          name,
          description: 'run',
          parameters: { type: 'object' },
        },
      }))
    )
    h.mcpTools = []
    transport = new CustomChatTransport('sys', 'thread-1')
  })

  it('offers the shell and describes it while the switch is on', async () => {
    await transport.refreshTools()
    expect(Object.keys(transport.getTools())).toContain('RunCommand')
    expect(transport.buildAgentToolsSystemInstruction()).toContain('# Shell')
  })

  it('tells the model whether its commands reach the internet', () => {
    const { setAllowNetwork, setAllowLocalNetwork, setMode } =
      useChatShell.getState()
    const said = () => transport.buildAgentToolsSystemInstruction()
    expect(said()).toContain('can reach the internet')
    expect(said()).toContain('neither the local network')
    setAllowNetwork(false)
    setAllowLocalNetwork(true)
    expect(said()).toContain('cannot reach the internet')
    expect(said()).toContain('can reach the local network')
    setMode('unrestricted')
    expect(said()).not.toContain('reach the')
    setAllowNetwork(true)
    setAllowLocalNetwork(false)
  })

  it('withholds the shell and its prompt text once the switch is off', async () => {
    switchOff()
    await transport.refreshTools()
    expect(Object.keys(transport.getTools())).not.toContain('RunCommand')
    expect(transport.buildAgentToolsSystemInstruction()).toBe('')
  })

  it('does not even ask the sandbox for schemas when the switch is off', async () => {
    switchOff()
    await transport.refreshTools()
    expect(h.schemas).not.toHaveBeenCalled()
  })

  it('takes effect on the very next send without a new transport', async () => {
    await transport.refreshTools()
    expect(Object.keys(transport.getTools())).toContain('RunCommand')
    switchOff()
    await transport.refreshTools()
    expect(Object.keys(transport.getTools())).not.toContain('RunCommand')
  })

  // The shells have tools of their own for a command that takes long.
  it('offers what waits for a running call along with the tools of MCP servers', async () => {
    const offered = async () => {
      await transport.refreshTools()
      return Object.keys(transport.getTools())
    }
    expect(await offered()).toEqual(['NewShell', 'RunCommand'])
    h.mcpTools = [
      { name: 'look', description: 'x', inputSchema: {}, server: 'eye' },
    ]
    expect(await offered()).toEqual(['look', 'NewShell', 'RunCommand', 'running_call'])
    switchOff()
    expect(await offered()).toEqual(['look', 'running_call'])
  })

  it('says which shell it is as it is set now, whatever the user has changed', async () => {
    const shells = (note: string) => [
      {
        type: 'function',
        function: {
          name: 'RunCommand',
          description: 'run',
          parameters: { type: 'object' },
        },
        note,
      },
    ]
    h.mcpTools = [
      {
        name: 'ssh_exec',
        description: 'Runs it. Write Nu. It stays.',
        inputSchema: {},
        server: 'ssh',
        _meta: { 'jan/note': 'Write Nu.' },
      },
    ]
    const told = async (name: string) => {
      await transport.refreshTools()
      return transport.getTools()[name].description
    }
    h.schemas.mockResolvedValue(shells('Write PowerShell.'))
    expect(await told('RunCommand')).toBe('Write PowerShell.\n\nrun')
    expect(await told('ssh_exec')).toBe('Write Nu.\n\nRuns it. It stays.')
    const { setToolText } = usePrompts.getState()
    setToolText('chat', 'RunCommand', '', 'run it')
    setToolText('mcp:ssh', 'ssh_exec', '', 'Mine.')
    h.schemas.mockResolvedValue(shells('Write bash.'))
    expect(await told('RunCommand')).toBe('Write bash.\n\nrun it')
    expect(await told('ssh_exec')).toBe('Write Nu.\n\nMine.')
    usePrompts.setState({ texts: {}, tools: {} })
  })

  it('tells the model what the servers say in general, as the user has it', async () => {
    const tool = { name: 'look', description: 'x', inputSchema: {} }
    h.mcpTools = [
      { ...tool, server: 'nose' },
      { ...tool, name: 'see', server: 'eye' },
      { ...tool, name: 'hear', server: 'ear' },
    ]
    // Not those whose tools the model does not get.
    h.instructions = async () => ({ eye: 'Look first.', nose: ' ', off: 'No.' })
    const said = () => transport.buildMcpSystemInstruction()
    await transport.refreshTools()
    expect(said()).toBe('# MCP Server eye\nLook first.')
    const { setToolText, setPrompt } = usePrompts.getState()
    setToolText('mcp:ear', '', '', 'Listen: $(SERVER).')
    setToolText('mcp:eye', '', '', '')
    setPrompt('serverInstructions', '[$(SERVER)] $(INSTRUCTIONS)')
    expect(said()).toBe('[ear] Listen: $(SERVER).')
    usePrompts.setState({ texts: {}, tools: {} })

    // They are no reason to do without the tools.
    h.instructions = () => Promise.reject(new Error('gone'))
    await transport.refreshTools()
    expect(Object.keys(transport.getTools())).toContain('look')
    expect(said()).toBe('')
    h.mcpTools = []
    await transport.refreshTools()
    expect(said()).toBe('')
  })

  it("is not affected by another conversation's switch", async () => {
    switchOff('thread-2')
    await transport.refreshTools()
    expect(Object.keys(transport.getTools())).toContain('RunCommand')
  })

  it('withholds the shell in every conversation when it is disabled', async () => {
    useChatShell.setState({ mode: 'disabled' })
    await transport.refreshTools()
    expect(h.schemas).not.toHaveBeenCalled()
    expect(transport.buildAgentToolsSystemInstruction()).toBe('')
  })

  it('tells the model what it may do in each mode', async () => {
    const text = (mode: 'unrestricted' | 'administrator' | 'trustedinstaller') => {
      useChatShell.setState({ mode })
      return transport.buildAgentToolsSystemInstruction()
    }
    // These run without a sandbox, so that there is none changes nothing.
    h.sandbox = false
    expect(text('unrestricted')).toContain("rights of the user's account")
    expect(text('unrestricted')).not.toContain('Windows asks')
    expect(text('administrator')).toContain('as administrator')
    expect(text('trustedinstaller')).toContain('as TrustedInstaller')
    for (const mode of ['administrator', 'trustedinstaller'] as const) {
      expect(text(mode)).toContain('Windows asks the user for permission')
    }
    for (const mode of ['unrestricted', 'administrator'] as const) {
      expect(text(mode)).toContain('Nothing isolates the commands')
      expect(text(mode)).not.toContain('sandbox')
    }
    await transport.refreshTools()
    expect(h.schemas).toHaveBeenCalledWith(true, undefined)
    // In the shell the user has set, which is a matter of Windows.
    vi.stubGlobal('IS_WINDOWS', true)
    useChatShell.getState().setTerminal({ shell: 'cmd.exe' })
    await transport.refreshTools()
    expect(h.schemas).toHaveBeenLastCalledWith(
      true,
      expect.objectContaining({ shell: 'cmd.exe', parameters: expect.any(String) })
    )
    vi.unstubAllGlobals()
  })
})
