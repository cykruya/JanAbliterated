import { invoke } from '@tauri-apps/api/core'
import {
  toolSchemas,
  executeTool,
  sandboxStatus,
  threadWorkspaceDelete,
  threadWorkspaceSweep,
  memoryCatalog,
  memoryRead,
  copyToWorkspace,
  cancelThreadBash,
  type SandboxStatus,
  type ToolImage,
  type Terminal,
  type ToolSchema,
} from '@janhq/tauri-plugin-agent-tools-api'
import { getServiceHub } from '@/hooks/useServiceHub'
import { chatShellMode, chatTerminal, useChatShell } from '@/hooks/useChatShell'

/**
 * Whether a recorded tool call ran the shell, for *displaying saved history*
 * only. Turns saved before the tool was renamed carry its old name `bash`; they
 * keep their terminal view and artifacts. Nothing dispatches or allows `bash`:
 * the sets above and below name only `shell`.
 */
export const isRecordedShellCall = (toolName: string): boolean =>
  toolName === 'shell' || toolName === 'bash'

/** Offered with the shell and with the tools of MCP servers, whose calls it is about. */
export const RUNNING_CALL_TOOL = 'running_call'

/**
 * The built-in tools of the plugin that chats offer: the shell, as Settings > Shell
 * says, and what is about its calls. `web_search` and `web_fetch` come from another
 * plugin (see `webSearchTool.ts`).
 */
export const CHAT_AGENT_TOOL_NAMES = new Set(['shell', RUNNING_CALL_TOOL])

/**
 * Tools that only run under an enforcing OS sandbox. They are held back from the
 * advertised schemas when no backend can confine them.
 */
const SANDBOX_REQUIRED_TOOLS = new Set(['shell'])

/** By the settings of the shell, which the description of `shell` depends on. */
let schemaCache: Record<string, ToolSchema[]> = {}
let statusCache: Promise<SandboxStatus> | null = null

/**
 * The sandbox backend for this machine, fetched once. A failure is treated as
 * "no sandbox", which withholds `shell` rather than offering something that
 * cannot run.
 */
export function getSandboxStatus(): Promise<SandboxStatus> {
  statusCache ??= sandboxStatus()
    .catch((e) => {
      console.warn('[agentTools] Failed to read sandbox status:', messageOf(e))
      return { backend: 'none', enforces: false }
    })
    .then((s) => {
      enforcesNow = s.enforces
      return s
    })
  return statusCache
}

let enforcesNow = false

/**
 * Re-probe the sandbox, dropping both caches. Installing a backend (bubblewrap
 * on Linux) cannot take effect otherwise: `statusCache` is module-level, and
 * leaving `schemaCache` behind would keep `shell` withheld even once a backend
 * enforces.
 */
export function refreshSandboxStatus(): Promise<SandboxStatus> {
  statusCache = null
  schemaCache = {}
  return getSandboxStatus()
}

/**
 * Synchronous view of the sandbox, for building the system prompt. `false` until
 * the probe resolves, which is safe: the prompt is assembled after
 * `getAgentToolSchemas`, so by then the answer is known.
 */
export function sandboxEnforces(): boolean {
  return enforcesNow
}

/**
 * Schemas for the advertised subset. Rust's `schema.rs` is the only source, and
 * the sandbox decides whether `shell` is among them, unless it is to run
 * `unconfined`. It says in which `shell` commands are to be written, and what the
 * limits of the settings are.
 */
export async function getAgentToolSchemas(
  unconfined = false,
  terminal?: Terminal
): Promise<ToolSchema[]> {
  const { limits } = useChatShell.getState()
  const sandbox = await getSandboxStatus()
  const schemas = (schemaCache[JSON.stringify([terminal, limits])] ??= (
    await toolSchemas(terminal, limits)
  ).filter((s) => CHAT_AGENT_TOOL_NAMES.has(s.function.name)))
  return unconfined || sandbox.enforces
    ? schemas
    : schemas.filter((s) => !SANDBOX_REQUIRED_TOOLS.has(s.function.name))
}

export type { ToolImage }

/**
 * There may be any number of memories, but what every conversation pays for is
 * limited: at most 2 KiB of whole notes, the newest first. Beyond that, the settings
 * page is the pruning tool.
 */
export const MEMORY_DIGEST_BUDGET = 2048

let memoryCache: Promise<string> | null = null
let digestNow = ''

/**
 * Forget the cached digest so the next message re-reads the store. Called from
 * every in-app write path (the settings page, the Remember action of chats); an
 * edit made outside the app is picked up on restart.
 */
export function invalidateMemory(): void {
  memoryCache = null
}

async function loadMemoryDigest(): Promise<string> {
  const dataFolder = await getServiceHub().app().getJanDataFolder()
  if (!dataFolder) return ''
  const newestFirst = (await memoryCatalog(dataFolder)).sort(
    (a, b) => b.mtimeMs - a.mtimeMs
  )

  // Whole notes only: chats have no tool to read the rest of one with.
  let remaining = MEMORY_DIGEST_BUDGET
  const parts: string[] = []
  for (const entry of newestFirst) {
    if (remaining <= 0) break
    const body = (
      await memoryRead(dataFolder, entry.name).catch(() => '')
    ).trim()
    if (!body) continue
    const block = `## ${entry.name}\n${body}`
    // The joiner counts too, or the assembled digest could exceed the budget.
    const cost = block.length + (parts.length > 0 ? 2 : 0)
    if (cost > remaining) continue
    parts.push(block)
    remaining -= cost
  }
  return parts.join('\n\n')
}

/** Ensure the digest is loaded; chat awaits this before building its prompt. */
export function refreshMemoryDigest(): Promise<string> {
  memoryCache ??= loadMemoryDigest()
    .catch((e) => {
      console.warn('[agentTools] Failed to load memory:', messageOf(e))
      return ''
    })
    .then((digest) => (digestNow = digest))
  return memoryCache
}

/**
 * Synchronous view of the digest, for the sync prompt builder. `''` until
 * `refreshMemoryDigest` resolves, which `sendMessages` awaits first.
 */
export function memoryDigestNow(): string {
  return digestNow
}

type AgentToolResult = {
  content?: unknown
  error?: string
  /** Images the tool returned, for a vision model to see. */
  images?: ToolImage[]
}

const messageOf = (e: unknown): string =>
  e && typeof e === 'object' && 'message' in e
    ? String((e as { message: unknown }).message)
    : String(e)

/**
 * Execute one built-in tool, in the work directory of this conversation and as
 * Settings > Shell says.
 */
export async function executeAgentTool(
  toolName: string,
  input: unknown,
  threadId: string
): Promise<AgentToolResult> {
  try {
    const dataFolder = await getServiceHub().app().getJanDataFolder()
    if (!dataFolder)
      return { error: 'JanAbliterated data folder is unavailable' }
    const args =
      input && typeof input === 'object'
        ? (input as Record<string, unknown>)
        : {}
    const { allowNetwork, allowLocalNetwork, allowGit, omitCr, limits } =
      useChatShell.getState()
    const result = await executeTool(dataFolder, threadId, toolName, args, {
      shellMode: chatShellMode(threadId),
      allowNetwork,
      allowLocalNetwork,
      allowGit,
      terminal: chatTerminal(),
      omitCr,
      limits,
    })
    if (result.isError) return { error: result.content }
    return {
      content: result.content,
      images: result.images?.length ? result.images : undefined,
    }
  } catch (e) {
    return { error: messageOf(e) }
  }
}

/**
 * Kill every `shell` tree this session started when the user presses Stop.
 * Best-effort: aborting the JS run already unwinds the turn, so a failure here
 * only means a shell keeps running, not user-visible damage.
 */
export async function cancelAgentThreadBash(sessionId: string): Promise<void> {
  try {
    await cancelThreadBash(sessionId)
  } catch (e) {
    console.warn('[agentTools] Failed to cancel session shells:', messageOf(e))
  }
}

/**
 * Copy a file the user attached into the folder the conversation's shell works
 * in. Rejects with the reason if it cannot be.
 */
export async function copyToWorkDirectory(
  threadId: string,
  source: string
): Promise<string> {
  const dataFolder = await getServiceHub().app().getJanDataFolder()
  if (!dataFolder) throw new Error('There is no data folder')
  return await copyToWorkspace(dataFolder, threadId, source)
}

/**
 * Delete a thread's sandbox. Best-effort: a failure here leaves a directory
 * behind for the next startup sweep to collect, which is not worth surfacing
 * while the user is deleting a thread.
 */
export async function cleanupThreadWorkspace(threadId: string): Promise<void> {
  try {
    const dataFolder = await getServiceHub().app().getJanDataFolder()
    if (!dataFolder) return
    await threadWorkspaceDelete(dataFolder, threadId)
  } catch (e) {
    console.warn(
      `[agentTools] Failed to delete workspace for thread ${threadId}:`,
      messageOf(e)
    )
  }
}

/** Let the MCP servers close what they keep for a deleted thread, such as connections. */
export async function closeMcpChat(threadId: string): Promise<void> {
  try {
    await invoke('close_mcp_chat', { threadId })
  } catch (e) {
    console.warn(
      `[agentTools] Failed to tell the MCP servers of the end of thread ${threadId}:`,
      messageOf(e)
    )
  }
}

/**
 * Delete sandboxes left behind by threads that no longer exist, returning how
 * many were removed. Best-effort, same reasoning as above.
 */
export async function sweepThreadWorkspaces(
  liveThreadIds: string[]
): Promise<number> {
  try {
    const dataFolder = await getServiceHub().app().getJanDataFolder()
    if (!dataFolder) return 0
    return await threadWorkspaceSweep(dataFolder, liveThreadIds)
  } catch (e) {
    console.warn(
      '[agentTools] Failed to sweep thread workspaces:',
      messageOf(e)
    )
    return 0
  }
}
