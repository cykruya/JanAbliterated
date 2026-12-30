import groups from '@janhq/tauri-plugin-agent-tools-api/notes.json'
import { fillMacros, partsOf } from '@/lib/macros'

/**
 * What Jan adds to the results of tools: that a command still runs, that a text has
 * been cut, and the like. The table belongs to the backend, which writes most of them
 * (`notes.rs`); here are those the web app writes, and what finds them again.
 *
 * The user can change them under Settings. A value stands where its macro does, such as
 * `$(SECONDS)`. `note()` in `usePrompts` gives them as the user wants them.
 */
export const NOTE_GROUPS = groups

export type NoteGroup = keyof typeof groups
type IdsOf<Group> = Group extends unknown ? keyof Group : never
export type NoteId = IdsOf<(typeof groups)[NoteGroup]>

type Note = { text: string; values?: string[]; name?: string }

export const NOTES = Object.assign({}, ...Object.values(groups)) as Record<
  NoteId,
  Note
>

/** `text` with the values of the note, which are in the order in which it names them. */
export function fillNote(
  text: string,
  names: string[] = [],
  values: (string | number)[]
): string {
  const given = names
    .slice(0, values.length)
    .map((name, at) => [name, String(values[at])])
  return fillMacros(text, Object.fromEntries(given))
}

/**
 * Finds such a note in a text, with the first of its values as the first group.
 * `undefined` if there is nothing by which to recognise it: the user may have left
 * nothing of it.
 */
export function notePattern(
  text: string,
  names: string[] = []
): RegExp | undefined {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  let told = ''
  let hasFirst = false
  const pattern = partsOf(text).map((part) => {
    if ('macro' in part && names.includes(part.macro)) {
      if (part.macro !== names[0] || hasFirst) return '.*?'
      hasFirst = true
      return '(.*?)'
    }
    const written = 'text' in part ? part.text : part.written
    told += written
    return escape(written)
  })
  return told.trim()
    ? new RegExp(`\\n*^${pattern.join('')}\\s*$`, 'gm')
    : undefined
}

/** A note that was written for `printf`, as in earlier versions. */
export function fromPrintf(format: string, names: string[] = []): string {
  let next = 0
  return format.replace(
    /%(?:(\d+)\$)?[-+ #0]*\d*(?:\.\d*)?(?:hh|h|ll|l|j|z|t|L|I64|I32)?([diuxXocs%])/g,
    (all, position, kind: string) => {
      if (kind === '%') return '%'
      const name = names[position ? Number(position) - 1 : next++]
      return name ? `$(${name})` : all
    }
  )
}
