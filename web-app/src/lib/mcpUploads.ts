/**
 * MCP servers that deal with files the user attaches. Any server can say so of
 * one of its tools; how, `core/mcp/uploads.rs` describes, and the manual for the
 * authors of servers (integrations/mcp-extensions.mdx).
 */
import { useAttachments } from '@/hooks/useAttachments'
import { getServiceHub } from '@/hooks/useServiceHub'

const UPLOAD_META = 'jan/fileUpload'

export type UploadServer = {
  name: string
  /** Names of files as Windows writes them: `*.pdf`, or `*.*` for all. */
  accept: string[]
}

export const uploadMode = (server: string) => `mcp:${server}` as const

/** The server that a mode leaves a file to. */
export const uploadServerOf = (mode: string): string | undefined =>
  mode.startsWith('mcp:') ? mode.slice('mcp:'.length) : undefined

/** Those that are turned on. The others Jan does not know. */
export async function uploadServers(): Promise<UploadServer[]> {
  const servers = new Map<string, UploadServer>()
  for (const { server, _meta } of await getServiceHub().mcp().getTools()) {
    const mark = _meta?.[UPLOAD_META] as
      | { accept?: unknown; pathArgument?: unknown }
      | undefined
    if (typeof mark?.pathArgument !== 'string' || servers.has(server)) continue
    const accept = Array.isArray(mark.accept) ? mark.accept : ['*.*']
    servers.set(server, {
      name: server,
      accept: accept.filter((pattern) => typeof pattern === 'string'),
    })
  }
  return [...servers.values()]
}

const isEverything = (pattern: string) => /^\*(\.\*)?$/.test(pattern.trim())

export const accepts = ({ accept }: UploadServer, file: string): boolean =>
  accept.some((pattern) => {
    if (isEverything(pattern)) return true
    const source = pattern
      .trim()
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')
    return new RegExp(`^${source}$`, 'i').test(file)
  })

/** The same for a file dialog, which only knows what a name ends in. */
export function extensionsOf({ accept }: UploadServer): string[] {
  const extensions = accept.map((pattern) =>
    isEverything(pattern) ? undefined : /^\*\.([^*?]+)$/.exec(pattern.trim())?.[1]
  )
  return extensions.length > 0 && extensions.every((e) => e !== undefined)
    ? (extensions as string[])
    : ['*']
}

/** Keeps the setting right when its server gets another name, or is deleted. */
export function moveUploads(from: string, to?: string): void {
  const { parseMode, setParseMode } = useAttachments.getState()
  if (parseMode !== uploadMode(from)) return
  setParseMode(to === undefined ? 'auto' : uploadMode(to))
}
