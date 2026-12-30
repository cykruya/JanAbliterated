import groups from '@janhq/tauri-plugin-agent-tools-api/notes.json'

/**
 * What Jan adds to the results of tools: that a command still runs, that a text has
 * been cut, and the like. The table belongs to the backend, which writes most of them
 * (`notes.rs`); here are those the web app writes, and what finds them again.
 *
 * They are formats for `printf`, as in C++, that the user can change under Settings.
 * `note()` in `usePrompts` gives them as the user wants them.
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

/** `%[n$][flags][width][.precision][length]type`, as in `notes.rs`. */
const CONVERSION =
  /%(?:(\d+)\$)?([-+ #0]*)(\d+)?(?:\.(\d*))?(?:hh|h|ll|l|j|z|t|L|I64|I32)?([diuxXocs%])/g

/** No conversion makes more than this of a value that has less. */
const WIDEST = 1000

/** What does not fit the values stays as it is written. */
export function printf(format: string, values: (string | number)[]): string {
  let next = 0
  return format.replace(
    CONVERSION,
    (all, position, flags: string, wide, exact, kind: string) => {
      if (kind === '%') return '%'
      const value = values[position ? Number(position) - 1 : next++]
      const isNumber = typeof value === 'number'
      if (value === undefined || (!isNumber && kind !== 's')) return all
      const precision =
        exact === undefined ? undefined : Math.min(Number(exact), WIDEST)
      let sign = ''
      let digits = String(value)
      if (kind === 's') {
        if (!isNumber) digits = [...digits].slice(0, precision).join('')
      } else if (kind === 'c') {
        digits = String.fromCodePoint(value as number)
      } else {
        const radix = { x: 16, X: 16, o: 8 }[kind] ?? 10
        digits = Math.abs(value as number).toString(radix)
        if (kind === 'X') digits = digits.toUpperCase()
        if (kind === 'd' || kind === 'i') {
          sign = Number(value) < 0 ? '-' : (/[+]/.exec(flags) ?? / /.exec(flags))?.[0] ?? ''
        } else if (flags.includes('#') && value) {
          sign = { x: '0x', X: '0X', o: '0' }[kind] ?? ''
        }
        digits = digits.padStart(precision ?? 1, '0')
      }
      const width = Math.min(Number(wide ?? 0), WIDEST)
      const missing = Math.max(
        width - [...sign].length - [...digits].length,
        0
      )
      if (flags.includes('-')) return sign + digits + ' '.repeat(missing)
      return flags.includes('0') && !'sc'.includes(kind) && precision === undefined
        ? sign + '0'.repeat(missing) + digits
        : ' '.repeat(missing) + sign + digits
    }
  )
}

/**
 * Finds such a note in a text. `undefined` if there is nothing by which to recognise
 * it: the user may have left nothing of it.
 */
export function notePattern(format: string): RegExp | undefined {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  let pattern = ''
  let end = 0
  let told = ''
  for (const found of format.matchAll(CONVERSION)) {
    const between = format.slice(end, found.index)
    told += between
    pattern += escape(between) + (found[5] === '%' ? '%' : '(.*?)')
    end = found.index! + found[0].length
  }
  told += format.slice(end)
  pattern += escape(format.slice(end))
  return told.trim() ? new RegExp(`\\n*^${pattern}\\s*$`, 'gm') : undefined
}
