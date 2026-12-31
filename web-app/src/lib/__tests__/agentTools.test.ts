import { beforeEach, describe, expect, it, vi } from 'vitest'

const toolSchemas = vi.fn()
const LIMITS = (waitSeconds = 15) => ({
  startSeconds: 60,
  waitSeconds,
  terminatorMilliseconds: 200,
  endMilliseconds: 1000,
  outputKilobytes: 64,
  outputLines: 2000,
})
const executeTool = vi.fn()
const threadWorkspaceDelete = vi.fn()
const threadWorkspaceSweep = vi.fn()
const sandboxStatus = vi.fn()
const memoryCatalog = vi.fn()
const memoryRead = vi.fn()
const getJanDataFolder = vi.fn()

vi.mock('@janhq/tauri-plugin-agent-tools-api', () => ({
  toolSchemas: (...args: unknown[]) => toolSchemas(...args),
  executeTool: (...args: unknown[]) => executeTool(...args),
  closeShell: vi.fn().mockResolvedValue(undefined),
  threadWorkspaceDelete: (...args: unknown[]) => threadWorkspaceDelete(...args),
  threadWorkspaceSweep: (...args: unknown[]) => threadWorkspaceSweep(...args),
  sandboxStatus: () => sandboxStatus(),
  memoryCatalog: (...args: unknown[]) => memoryCatalog(...args),
  memoryRead: (...args: unknown[]) => memoryRead(...args),
}))

vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: () => ({ app: () => ({ getJanDataFolder }) }),
}))

const schemaFor = (name: string) => ({
  type: 'function' as const,
  function: { name, description: `${name} desc`, parameters: {} },
})

describe('agentTools', () => {
  beforeEach(() => {
    vi.resetModules()
    toolSchemas.mockReset()
    executeTool.mockReset()
    threadWorkspaceDelete.mockReset().mockResolvedValue(undefined)
    threadWorkspaceSweep.mockReset().mockResolvedValue(0)
    sandboxStatus
      .mockReset()
      .mockResolvedValue({ backend: 'bubblewrap', enforces: true })
    memoryCatalog.mockReset().mockResolvedValue([])
    memoryRead.mockReset().mockResolvedValue('')
    getJanDataFolder.mockReset().mockResolvedValue('/data')
  })

  it('offers the shell, and what waits for calls that take long, alone', async () => {
    const { CHAT_AGENT_TOOL_NAMES } = await import('../agentTools')
    expect([...CHAT_AGENT_TOOL_NAMES]).toEqual(['shell', 'running_call'])
  })

  // `bash` is recognised only when reading saved history; nothing dispatches
  // or advertises it.
  it('reads a saved bash call as the shell without accepting bash', async () => {
    const { isRecordedShellCall, CHAT_AGENT_TOOL_NAMES } =
      await import('../agentTools')
    expect(isRecordedShellCall('bash')).toBe(true)
    expect(isRecordedShellCall('shell')).toBe(true)
    expect(isRecordedShellCall('mcp__x__bash')).toBe(false)
    expect(CHAT_AGENT_TOOL_NAMES.has('bash')).toBe(false)
  })

  it('filters Rust schemas down to the advertised subset', async () => {
    toolSchemas.mockResolvedValue([
      schemaFor('read'),
      schemaFor('shell'),
      schemaFor('memory_write'),
      schemaFor('running_call'),
      schemaFor('web_search'),
    ])
    const { getAgentToolSchemas } = await import('../agentTools')
    const names = (await getAgentToolSchemas()).map((s) => s.function.name)
    expect(names).toEqual(['shell', 'running_call'])
  })

  it('passes returned images through, dropping an empty list', async () => {
    const images = [{ dataUrl: 'data:image/png;base64,AA', name: 'a.png' }]
    executeTool.mockResolvedValue({
      content: 'A picture',
      isError: false,
      images,
    })
    const { executeAgentTool } = await import('../agentTools')
    expect(
      (await executeAgentTool('shell', { command: 'x' }, 'thread-1')).images
    ).toEqual(images)
    executeTool.mockResolvedValue({ content: 'x', isError: false })
    expect(
      (await executeAgentTool('shell', { command: 'y' }, 'thread-1')).images
    ).toBeUndefined()
  })

  it('offers shell when the sandbox can enforce', async () => {
    toolSchemas.mockResolvedValue([
      schemaFor('running_call'),
      schemaFor('shell'),
    ])
    const { getAgentToolSchemas } = await import('../agentTools')
    const names = (await getAgentToolSchemas()).map((s) => s.function.name)
    expect(names).toEqual(['running_call', 'shell'])
  })

  // Offering a tool the executor will always refuse wastes a model turn, so an
  // unconfinable host must not see shell at all.
  it('withholds shell when no sandbox backend exists', async () => {
    sandboxStatus.mockResolvedValue({ backend: 'none', enforces: false })
    toolSchemas.mockResolvedValue([
      schemaFor('running_call'),
      schemaFor('shell'),
    ])
    const { getAgentToolSchemas } = await import('../agentTools')
    const names = (await getAgentToolSchemas()).map((s) => s.function.name)
    expect(names).toEqual(['running_call'])
  })

  it('offers a shell that needs no sandbox where there is none', async () => {
    sandboxStatus.mockResolvedValue({ backend: 'none', enforces: false })
    toolSchemas.mockResolvedValue([
      schemaFor('running_call'),
      schemaFor('shell'),
    ])
    const { getAgentToolSchemas } = await import('../agentTools')
    const names = async (unconfined: boolean) =>
      (await getAgentToolSchemas(unconfined)).map((s) => s.function.name)
    expect(await names(true)).toEqual(['running_call', 'shell'])
    expect(await names(false)).toEqual(['running_call'])
  })

  // The thread id scopes the sandbox, so it must reach the plugin on every call;
  // without it two conversations would share one work directory.
  it('runs a tool for the calling thread, as the settings of the shell say', async () => {
    vi.stubGlobal('IS_WINDOWS', true)
    executeTool.mockResolvedValue({ content: 'hello', isError: false })
    const { executeAgentTool } = await import('../agentTools')
    const { useChatShell } = await import('@/hooks/useChatShell')
    const { DEFAULT_TERMINAL } = await import('@/constants/shell')
    await expect(
      executeAgentTool('shell', { command: 'dir' }, 'thread-1')
    ).resolves.toEqual({ content: 'hello' })
    expect(executeTool).toHaveBeenLastCalledWith(
      '/data',
      'thread-1',
      'shell',
      { command: 'dir' },
      {
        shellMode: 'appcontainer',
        allowNetwork: true,
        allowLocalNetwork: false,
        allowGit: true,
        terminal: DEFAULT_TERMINAL,
        omitCr: true,
        limits: LIMITS(),
      }
    )

    const settings = async () => {
      await executeAgentTool('shell', { command: 'dir' }, 'thread-1')
      return executeTool.mock.calls.at(-1)?.[4]
    }
    useChatShell.getState().setAllowNetwork(false)
    expect(await settings()).toMatchObject({ allowNetwork: false })
    useChatShell.getState().setTerminal({ shell: 'cmd.exe' })
    expect(await settings()).toMatchObject({ terminal: { shell: 'cmd.exe' } })
    useChatShell.getState().setOmitCr(false)
    expect(await settings()).toMatchObject({ omitCr: false })
    useChatShell.getState().setMode('trustedinstaller')
    expect(await settings()).toMatchObject({ shellMode: 'trustedinstaller' })
    useChatShell.getState().setShellEnabled('thread-1', false)
    expect(await settings()).toMatchObject({ shellMode: 'disabled' })
    vi.unstubAllGlobals()
  })

  // The schema states them, so it cannot be the one from before.
  it('asks for the schemas anew when the user changes the limits', async () => {
    sandboxStatus.mockResolvedValue({ backend: 'appcontainer', enforces: true })
    toolSchemas.mockResolvedValue([schemaFor('shell')])
    const { getAgentToolSchemas } = await import('../agentTools')
    const { useChatShell } = await import('@/hooks/useChatShell')
    await getAgentToolSchemas()
    await getAgentToolSchemas()
    expect(toolSchemas).toHaveBeenCalledTimes(1)
    useChatShell.getState().setLimits({ waitSeconds: 0 })
    await getAgentToolSchemas()
    expect(toolSchemas).toHaveBeenCalledTimes(2)
    expect(toolSchemas).toHaveBeenLastCalledWith(undefined, LIMITS(0))
  })

  it('withholds shell when the sandbox probe itself fails', async () => {
    sandboxStatus.mockRejectedValue(new Error('probe exploded'))
    toolSchemas.mockResolvedValue([
      schemaFor('running_call'),
      schemaFor('shell'),
    ])
    const { getAgentToolSchemas, sandboxEnforces } =
      await import('../agentTools')
    const names = (await getAgentToolSchemas()).map((s) => s.function.name)
    expect(names).toEqual(['running_call'])
    expect(sandboxEnforces()).toBe(false)
  })

  it('caches the schemas so every turn does not re-cross IPC', async () => {
    toolSchemas.mockResolvedValue([schemaFor('shell')])
    const { getAgentToolSchemas } = await import('../agentTools')
    await getAgentToolSchemas()
    await getAgentToolSchemas()
    expect(toolSchemas).toHaveBeenCalledTimes(1)
  })

  it('asks again for another shell, which the description is about', async () => {
    toolSchemas.mockImplementation(async (terminal?: { shell: string }) => [
      {
        ...schemaFor('shell'),
        function: {
          ...schemaFor('shell').function,
          description: terminal?.shell,
        },
      },
    ])
    const { getAgentToolSchemas } = await import('../agentTools')
    const { DEFAULT_TERMINAL } = await import('@/constants/shell')
    for (const shell of ['cmd.exe', 'pwsh.exe', 'cmd.exe']) {
      const schemas = await getAgentToolSchemas(false, {
        ...DEFAULT_TERMINAL,
        shell,
      })
      expect(schemas[0].function.description).toBe(shell)
    }
    expect(toolSchemas).toHaveBeenCalledTimes(2)
  })

  it('maps a gate refusal to an error rather than content', async () => {
    executeTool.mockResolvedValue({
      content: "tool 'write' needs user approval",
      isError: true,
    })
    const { executeAgentTool } = await import('../agentTools')
    await expect(executeAgentTool('write', {}, 'thread-1')).resolves.toEqual({
      error: "tool 'write' needs user approval",
    })
  })

  it('reports a rejected invoke as an error instead of throwing', async () => {
    executeTool.mockRejectedValue({ message: 'denied by policy' })
    const { executeAgentTool } = await import('../agentTools')
    await expect(executeAgentTool('read', {}, 'thread-1')).resolves.toEqual({
      error: 'denied by policy',
    })
  })

  it('coerces a non-object input to empty args', async () => {
    executeTool.mockResolvedValue({ content: '', isError: false })
    const { executeAgentTool } = await import('../agentTools')
    await executeAgentTool('running_call', undefined, 'thread-1')
    expect(executeTool.mock.calls.at(-1)?.[3]).toEqual({})
  })

  it('errors when the data folder is unavailable', async () => {
    getJanDataFolder.mockResolvedValue(undefined)
    const { executeAgentTool } = await import('../agentTools')
    const result = await executeAgentTool('read', {}, 'thread-1')
    expect(result.error).toBeTruthy()
    expect(executeTool).not.toHaveBeenCalled()
  })

  const note = (
    name: string,
    mtimeMs: number,
    summary = `${name} summary`
  ) => ({
    name,
    summary,
    mtimeMs,
  })

  it('builds a whole-note digest, newest first, under the byte budget', async () => {
    const { refreshMemoryDigest, memoryDigestNow, MEMORY_DIGEST_BUDGET } =
      await import('../agentTools')
    expect(memoryDigestNow()).toBe('')
    memoryCatalog.mockResolvedValue([
      note('old', 1),
      note('huge', 3),
      note('new', 2),
    ])
    const bodies: Record<string, string> = {
      old: 'user prefers tabs',
      huge: 'x'.repeat(MEMORY_DIGEST_BUDGET + 1),
      new: 'project targets Node 22',
    }
    memoryRead.mockImplementation(
      async (_df: string, name: string) => bodies[name]
    )
    const digest = await refreshMemoryDigest()
    // Whole notes only: the oversized note is absent, not truncated.
    expect(digest).not.toContain('xxx')
    expect(digest).toContain('## new\nproject targets Node 22')
    expect(digest).toContain('## old\nuser prefers tabs')
    // Newest first.
    expect(digest.indexOf('## new')).toBeLessThan(digest.indexOf('## old'))
    expect(digest.length).toBeLessThanOrEqual(MEMORY_DIGEST_BUDGET)
    expect(memoryDigestNow()).toBe(digest)
  })

  it('reads the digest once until a write invalidates it', async () => {
    const { refreshMemoryDigest, invalidateMemory } =
      await import('../agentTools')
    memoryCatalog.mockResolvedValue([note('a', 1)])
    await refreshMemoryDigest()
    await refreshMemoryDigest()
    expect(memoryCatalog).toHaveBeenCalledTimes(1)
    invalidateMemory()
    await refreshMemoryDigest()
    expect(memoryCatalog).toHaveBeenCalledTimes(2)
  })

  it('degrades to no memories when the store is unreachable', async () => {
    memoryCatalog.mockRejectedValue(new Error('no backend'))
    const { refreshMemoryDigest } = await import('../agentTools')
    await expect(refreshMemoryDigest()).resolves.toBe('')
  })

  it('deletes one thread sandbox on cleanup', async () => {
    const { cleanupThreadWorkspace } = await import('../agentTools')
    await cleanupThreadWorkspace('thread-1')
    expect(threadWorkspaceDelete).toHaveBeenCalledWith('/data', 'thread-1')
  })

  /// Deleting a thread must not fail loudly over a leftover directory; the next
  /// startup sweep collects it.
  it('swallows a cleanup failure', async () => {
    threadWorkspaceDelete.mockRejectedValue({ message: 'busy' })
    const { cleanupThreadWorkspace } = await import('../agentTools')
    await expect(cleanupThreadWorkspace('thread-1')).resolves.toBeUndefined()
  })

  it('sweeps with the surviving thread ids', async () => {
    threadWorkspaceSweep.mockResolvedValue(3)
    const { sweepThreadWorkspaces } = await import('../agentTools')
    await expect(sweepThreadWorkspaces(['a', 'b'])).resolves.toBe(3)
    expect(threadWorkspaceSweep).toHaveBeenCalledWith('/data', ['a', 'b'])
  })

  it('reports zero swept when the sweep fails', async () => {
    threadWorkspaceSweep.mockRejectedValue(new Error('nope'))
    const { sweepThreadWorkspaces } = await import('../agentTools')
    await expect(sweepThreadWorkspaces(['a'])).resolves.toBe(0)
  })
})
