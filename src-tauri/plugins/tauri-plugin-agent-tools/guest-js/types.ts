/** An image a tool returned, as a `data:` URL plus its display name. */
export interface ToolImage {
  dataUrl: string
  name: string
}

/** Outcome of a built-in tool execution. */
export interface ToolResult {
  content: string
  isError: boolean
  /** Present when the tool returned images. */
  images?: ToolImage[]
}

/**
 * An OpenAI-shaped function schema for a built-in tool, as produced by the
 * plugin's `schema.rs` (the single source of truth).
 */
export interface ToolSchema {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
  /**
   * What the settings say about the shell. It belongs before the description, but is no
   * part of it: the user can edit that, and it holds for every shell.
   */
  note?: string | null
}

/**
 * One memory-catalog row: enough to advertise a note without its body.
 * `mtimeMs` is Unix millis (0 when the filesystem withholds it), so callers can
 * keep the newest notes when they cannot keep them all.
 */
export interface MemoryCatalogEntry {
  name: string
  summary: string
  mtimeMs: number
}

/**
 * What the shell may do: nothing, run commands in the OS sandbox (the default),
 * or run them without it, with the user's rights or more. The last two exist on
 * Windows only, and Windows asks the user before each command.
 */
export type ShellMode =
  | 'disabled'
  | 'appcontainer'
  | 'unrestricted'
  | 'administrator'
  | 'trustedinstaller'
