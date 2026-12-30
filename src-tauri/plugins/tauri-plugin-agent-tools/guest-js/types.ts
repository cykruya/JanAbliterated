/** A skill's summary as returned by `skillList`. */
export interface SkillMeta {
  name: string
  description: string
  user_invocable?: boolean
  model_invocable?: boolean
}

/** An image a tool returned, as a `data:` URL plus its display name. */
export interface ToolImage {
  dataUrl: string
  name: string
}

/** Outcome of a built-in tool execution. */
export interface ToolResult {
  content: string
  /** Display-only diff for write/edit; never part of model context. */
  diff: string | null
  isError: boolean
  /** Present when the tool returned images (`read` of an image, `screenshot`). */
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

/** Which sandbox namespace an id belongs to. */
export type WorkspaceScope = 'thread' | 'session'

/** One fragment of a tool's live output. */
export type ToolOutputChunk = {
  /** Monotonic per call, so a receiver can assert ordering. */
  seq: number
  /** The tool call this belongs to; a backgrounded `bash` needs it. */
  callId: string | null
  text: string
}

/**
 * One monitor notice, in the two registers a background ping needs: `headline`
 * for the transcript row, `text` for the `<SYSTEM>` reminder the model gets.
 * Every update is terminal (the script matched, or the monitor timed out), so
 * it also closes the monitor; `matched` tells the two apart.
 */
export type MonitorUpdate = {
  monitorId: string
  name: string
  headline: string
  text: string
  matched: boolean
}
