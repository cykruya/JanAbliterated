/**
 * What Jan tells the model by itself goes to it in a message of the user, or with the
 * result of a tool. It is marked, so that the model can tell it from what the user has
 * written, and so can whatever looks for the user's own messages.
 */
export const PING_OPEN = '<SYSTEM>'
export const PING_CLOSE = '</SYSTEM>'

/** True when a message carries nothing the user typed. */
export function isPingOnly(message: { role: string; parts?: unknown }): boolean {
  if (message.role !== 'user') return false
  const parts = (message.parts ?? []) as Array<{ type?: string; text?: string }>
  const texts = parts.filter((p) => p.type === 'text')
  return (
    texts.length > 0 &&
    texts.every((p) => (p.text ?? '').trim().startsWith(PING_OPEN))
  )
}
