/**
 * What stands for something else in the texts the user can edit: `$(NAME)`, written as in
 * Visual Studio 2019, in upper or lower case. This is the only notation there is, and the
 * same as in the backend (`macros.rs`).
 *
 * Anything else in brackets, such as `$(cat x)`, is no macro and stays as it is, and
 * `%24(` stands for a `$(` that is not to be one.
 */
const MACRO = /\$\(((?!\d)[\w-]+(?:\(x86\))?)\)/gi

/** The names in `text`, in capitals and in the order in which they appear. */
export const macrosOf = (text: string): string[] => [
  ...new Set([...text.matchAll(MACRO)].map((match) => match[1].toUpperCase())),
]

export type TextPart = { text: string } | { macro: string; written: string }

/** `text` taken apart, with what is no macro as it is meant. */
export function partsOf(text: string): TextPart[] {
  const parts: TextPart[] = []
  let from = 0
  const plain = (to?: number) =>
    parts.push({ text: text.slice(from, to).split('%24(').join('$(') })
  for (const found of text.matchAll(MACRO)) {
    plain(found.index)
    parts.push({ macro: found[1].toUpperCase(), written: found[0] })
    from = found.index! + found[0].length
  }
  plain()
  return parts
}

/** `text` with its macros replaced by the `values`. One without a value stays. */
export const fillMacros = (
  text: string,
  values: Record<string, string>
): string =>
  partsOf(text)
    .map((part) =>
      'text' in part ? part.text : (values[part.macro] ?? part.written)
    )
    .join('')
