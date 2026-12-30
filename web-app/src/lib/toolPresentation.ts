import type { ToolUIPart } from 'ai'
import type { ToolOrigin } from './toolOrigin'
import { takeNote } from '@/hooks/usePrompts'
import { isRecordedShellCall } from '@/lib/agentTools'
import type { NoteId } from '@/lib/notes'

/** The call is still being written or executed: no result yet. */
export const isToolRunning = (state: ToolUIPart['state']) =>
  state === 'input-streaming' || state === 'input-available'

/**
 * The chrome a native tool call is presented as: web search reads as a search
 * bar the model types into, web fetch as an address bar.
 */
export type ToolCallBar =
  | { variant: 'search'; query: string; count?: number }
  | { variant: 'address'; url: string }
  | { variant: 'documents'; query: string; count?: number; fileCount?: number }
  /** `shell`, presented as a terminal. */
  | { variant: 'terminal'; command: string }

/**
 * Owned by the RAG extension (extensions/rag-extension/src/tools.ts) and not
 * exported through @janhq/core, so this must stay in sync with it. Only
 * `retrieve` gets a bar; the other RAG tools fall back to the generic card.
 */
export const RAG_RETRIEVE_TOOL = 'retrieve'

const asString = (value: unknown): string =>
  typeof value === 'string' ? value : ''

/**
 * Build the bar for a native tool call from its arguments. Arguments stream in,
 * so a missing or partial value is normal and renders as an empty/partial bar
 * rather than being suppressed.
 */
export function describeNativeToolCall(
  origin: ToolOrigin | undefined,
  toolName: string,
  input: unknown
): ToolCallBar | undefined {
  if (!origin) return undefined
  const args = (input ?? {}) as Record<string, unknown>
  const asCount = (value: unknown) =>
    typeof value === 'number' ? value : undefined

  if (origin.kind === 'web-search') {
    return {
      variant: 'search',
      query: asString(args.query),
      count: asCount(args.count),
    }
  }
  if (origin.kind === 'web-fetch') {
    return { variant: 'address', url: asString(args.url) }
  }
  if (origin.kind === 'rag' && toolName === RAG_RETRIEVE_TOOL) {
    return {
      variant: 'documents',
      query: asString(args.query),
      count: asCount(args.top_k),
      fileCount: Array.isArray(args.file_ids)
        ? args.file_ids.length
        : undefined,
    }
  }
  if (origin.kind === 'agent' && isRecordedShellCall(toolName)) {
    return { variant: 'terminal', command: asString(args.command) }
  }
  return undefined
}

export type BashOutput = {
  /** Combined stdout/stderr with the status and notice lines removed. */
  text: string
  exit?: number
  /** The run was killed by a signal instead of exiting. */
  signaled: boolean
  /** Output exceeded the cap; only the last lines are present. */
  truncated: boolean
  /** The OS sandbox refused something; explains the limits that applied. */
  sandboxNote?: string
  /** Config problems the call surfaced, e.g. a hook matcher on a renamed tool. */
  configNotes: string[]
}

/**
 * The exit code as the shells of a chat print it themselves (`shell-presets.json`).
 * Only the end of the output, or it is something the command has printed.
 */
const SAID_EXIT_LINE = /(?:^|\n)\s*Exit code: (-?\d+)\s*$/

/**
 * Split `shell`'s `[exit N]`, `Exit code: N` or `[terminated by signal]` status and its trailing
 * notices off its output (see the tool description in `schema.rs`), so the
 * terminal can show a status of its own instead of leaving markers in the
 * scrollback. Absent or partial markers are normal: the run may still be going.
 *
 * The exit marker is deliberately not anchored to the end of the string. Rust
 * appends the truncation notice and the sandbox hint *after* it, so anchoring
 * would silently lose the exit code exactly when something went wrong.
 */
export function parseBashOutput(output: unknown): BashOutput {
  const text =
    typeof output === 'string'
      ? output
      : typeof (output as { content?: unknown })?.content === 'string'
        ? (output as { content: string }).content
        : ''

  let body = text
  const take = (id: NoteId) => {
    const taken = takeNote(body, id)
    body = taken.text
    return taken
  }
  const configNotes: string[] = []
  for (let last = take('hookConfig'); last.note; last = take('hookConfig')) {
    configNotes.unshift(last.value ?? last.note)
  }
  const sandboxNote = take('sandbox').note
  const truncated = [take('outputTruncatedSaved'), take('outputTruncated')].some(
    (taken) => taken.note
  )
  const signaled = !!take('terminated').note
  // The last marker is the real one: a command can echo `[exit 0]` itself.
  let exit = take('exitCode').value
  if (exit === undefined) {
    const said = body.match(SAID_EXIT_LINE)
    if (said) body = body.slice(0, said.index)
    exit = said?.[1]
  }

  return {
    text: body.replace(/\s+$/, ''),
    exit: exit === undefined ? undefined : Number(exit),
    signaled,
    truncated,
    sandboxNote,
    configNotes,
  }
}

export type WebFetchPage = {
  title?: string
  url?: string
  content: string
  truncated: boolean
}

const FETCH_HEADER = /^Title: (.*)\nURL: (.*)\n\n([\s\S]*)$/

/**
 * web_fetch returns a plain-text blob prefixed with `Title:` / `URL:` lines
 * (see executeWebTool), not a structured payload. Split it back apart so the
 * page can be presented as a page instead of a wall of text.
 */
export function parseWebFetchOutput(output: unknown): WebFetchPage | undefined {
  const text =
    typeof output === 'string'
      ? output
      : typeof (output as { content?: unknown })?.content === 'string'
        ? (output as { content: string }).content
        : undefined
  if (text === undefined) return undefined

  const taken = takeNote(text, 'contentTruncated')
  const truncated = !!taken.note && text.trimEnd().endsWith(taken.note)
  const body = truncated ? taken.text : text

  const match = body.match(FETCH_HEADER)
  if (!match) return { content: body, truncated }

  return {
    title: match[1] || undefined,
    url: match[2] || undefined,
    content: match[3],
    truncated,
  }
}
