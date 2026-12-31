/** What a provider has as long as the user has set nothing else. */
export const DEFAULT_REASONING_TAGS = 'think thought'

/** The names of the tags, however they are written. */
export const reasoningTags = (request?: ProviderRequestOptions): string[] => [
  ...new Set(
    (request?.reasoning_tags ?? DEFAULT_REASONING_TAGS).match(/[\w-]+/g)
  ),
]

/** The fields the user has set, or undefined if that is no JSON object. */
export function extraFields(
  request?: ProviderRequestOptions
): Record<string, unknown> | undefined {
  const text = request?.extra_fields?.trim()
  if (!text) return {}
  try {
    const fields = JSON.parse(text)
    return fields && typeof fields === 'object' && !Array.isArray(fields)
      ? fields
      : undefined
  } catch {
    return undefined
  }
}

/** Adds these fields to every request. `null` takes one out, whoever has put it there. */
export function withExtraFields(
  inner: typeof globalThis.fetch,
  fields: Record<string, unknown>
): typeof globalThis.fetch {
  if (Object.keys(fields).length === 0) return inner
  return (input, init) => {
    if (typeof init?.body !== 'string') return inner(input, init)
    const body = { ...JSON.parse(init.body), ...fields }
    for (const [name, value] of Object.entries(fields)) {
      if (value === null) delete body[name]
    }
    return inner(input, { ...init, body: JSON.stringify(body) })
  }
}
