import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { localStorageKey } from '@/constants/localStorage'
import { backendStorage } from '@/lib/backendStorage'
import {
  fillNote,
  fromPrintf,
  notePattern,
  NOTES,
  type NoteId,
} from '@/lib/notes'
import { fillPrompt, PROMPTS, type PromptId } from '@/lib/prompts'
import { mapParameters } from '@/lib/toolTexts'

/** By the path of what they describe: `''` for the tool itself. */
type ToolTexts = Record<string, string>

type PromptsState = {
  /**
   * Only what the user has changed: whatever is not here follows its default,
   * also when a new version of Jan or of an MCP server brings another one.
   */
  texts: Partial<Record<PromptId | NoteId, string>>
  /** By scope and by the tool's name, which is `''` for an MCP server itself. */
  tools: Record<string, Record<string, ToolTexts>>
  /** `undefined`, like the default itself, goes back to the default. */
  setPrompt: (id: PromptId | NoteId, text: string | undefined) => void
  setToolText: (
    scope: string,
    tool: string,
    path: string,
    text: string | undefined
  ) => void
  renameScope: (from: string, to: string) => void
  removeScope: (scope: string) => void
}

export const defaultText = (id: PromptId | NoteId): string =>
  id in NOTES ? NOTES[id as NoteId].text : PROMPTS[id as PromptId]

/** The tools of Jan itself. */
export const CHAT_TOOLS = 'chat'
export const serverTools = (server: string) => `mcp:${server}`

/** `record` with `key` set, or without it if there is no value or an empty object. */
function withKey<T>(
  record: Record<string, T>,
  key: string,
  value: T | undefined
): Record<string, T> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { [key]: _previous, ...rest } = record
  const empty =
    value === undefined ||
    (typeof value === 'object' && !Object.keys(value as object).length)
  return empty ? rest : { ...rest, [key]: value as T }
}

export const usePrompts = create<PromptsState>()(
  persist(
    (set) => ({
      texts: {},
      tools: {},
      setPrompt: (id, text) =>
        set((state) => ({
          texts: withKey(
            state.texts as Record<string, string>,
            id,
            text === defaultText(id) ? undefined : text
          ),
        })),
      setToolText: (scope, tool, path, text) =>
        set((state) => ({
          tools: withKey(
            state.tools,
            scope,
            withKey(
              state.tools[scope] ?? {},
              tool,
              withKey(state.tools[scope]?.[tool] ?? {}, path, text)
            )
          ),
        })),
      renameScope: (from, to) =>
        set((state) => ({
          tools: withKey(
            withKey(state.tools, from, undefined),
            to,
            state.tools[from]
          ),
        })),
      removeScope: (scope) =>
        set((state) => ({ tools: withKey(state.tools, scope, undefined) })),
    }),
    {
      name: localStorageKey.settingPrompts,
      storage: createJSONStorage(() => backendStorage),
      skipHydration: true,
      version: 1,
      // Before, there were `{{name}}` in the prompts and `%d` in the notes.
      migrate: (stored) => {
        const state = stored as PromptsState
        const texts = Object.entries(state.texts ?? {}).map(([id, text]) => [
          id,
          id in NOTES
            ? fromPrintf(text, NOTES[id as NoteId].values)
            : text.replace(
                /\{\{(\w+)\}\}/g,
                (_, name: string) => `$(${name.toUpperCase()})`
              ),
        ])
        return { ...state, texts: Object.fromEntries(texts) }
      },
    }
  )
)

/** The text for a model, as the user wants it. */
export const prompt = (
  id: PromptId,
  values: Record<string, string | null | undefined> = {}
): string =>
  fillPrompt(usePrompts.getState().texts[id] ?? PROMPTS[id], values)

/** What an MCP server tells the model in general, as the user wants it: maybe `''`. */
export const serverInstructions = (server: string, said = ''): string =>
  usePrompts.getState().tools[serverTools(server)]?.['']?.[''] ?? said

/** One of Jan's notes in the results of tools, as the user wants it: maybe `''`. */
export const note = (id: NoteId, ...values: (string | number)[]): string =>
  fillNote(
    usePrompts.getState().texts[id] ?? NOTES[id].text,
    NOTES[id].values,
    values
  )

/**
 * Takes a note off a text, the last one if there are more: as the user has it now or,
 * in an older chat, as it comes.
 */
export function takeNote(
  text: string,
  id: NoteId
): { text: string; note?: string; value?: string } {
  const { text: original, values } = NOTES[id]
  for (const mine of [usePrompts.getState().texts[id], original]) {
    const pattern = mine && notePattern(mine, values)
    const found = pattern && [...text.matchAll(pattern)].at(-1)
    if (!found) continue
    const end = found.index! + found[0].length
    return {
      text: text.slice(0, found.index) + text.slice(end),
      note: found[0].trim(),
      value: found[1],
    }
  }
  return { text }
}

/**
 * A tool as the model gets it: with the descriptions the user wants, after the `note`
 * that comes from the settings.
 */
export function describeTool(
  scope: string,
  name: string,
  description: string | undefined,
  schema: unknown,
  note?: string | null
): { description: string; schema: Record<string, unknown> } {
  const texts = usePrompts.getState().tools[scope]?.[name] ?? {}
  return {
    description: [note, texts[''] ?? description].filter(Boolean).join('\n\n'),
    schema: (Object.keys(texts).length
      ? mapParameters(schema, (path, text) => texts[path] ?? text)
      : schema) as Record<string, unknown>,
  }
}
