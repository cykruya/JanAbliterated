type Schema = Record<string, unknown>

const isSchema = (value: unknown): value is Schema =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * A copy of a tool's JSON schema in which `describe` gives the description of
 * everything the tool takes. It is asked with the path of a value and the
 * description it has: `files`, `files[]` for each of them, `files[].name`.
 */
export function mapParameters(
  schema: unknown,
  describe: (path: string, description: string | undefined) => string | undefined,
  path = ''
): unknown {
  if (!isSchema(schema)) return schema
  const mapped: Schema = { ...schema }
  if (path) {
    const text = describe(
      path,
      typeof schema.description === 'string' ? schema.description : undefined
    )
    if (text) mapped.description = text
    else delete mapped.description
  }
  const all = (values: unknown, name: (key: string) => string) =>
    isSchema(values)
      ? Object.fromEntries(
          Object.entries(values).map(([key, value]) => [
            key,
            mapParameters(value, describe, name(key)),
          ])
        )
      : values
  if ('properties' in schema) {
    mapped.properties = all(schema.properties, (key) =>
      path ? `${path}.${key}` : key
    )
  }
  for (const key of ['$defs', 'definitions']) {
    if (key in schema) mapped[key] = all(schema[key], (name) => `#${name}`)
  }
  if ('items' in schema) {
    mapped.items = mapParameters(schema.items, describe, `${path}[]`)
  }
  if ('additionalProperties' in schema) {
    mapped.additionalProperties = mapParameters(
      schema.additionalProperties,
      describe,
      `${path}.*`
    )
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    const options = schema[key]
    if (Array.isArray(options)) {
      mapped[key] = options.map((option, index) =>
        mapParameters(option, describe, `${path}<${index + 1}>`)
      )
    }
  }
  return mapped
}

/** In the `_meta` of a tool of an MCP server. */
export const NOTE_META = 'jan/note'

type McpTool = { description?: string; _meta?: Record<string, unknown> }

/**
 * A tool of an MCP server with the `note` apart that is in its description, if the server
 * says that there is one: it comes from the settings of the server, so it is not for the
 * user to edit, and has to follow those.
 */
export function withoutNote<T extends McpTool>(tool: T): T & { note?: string } {
  const note = tool._meta?.[NOTE_META]
  if (typeof note !== 'string' || !note || !tool.description?.includes(note))
    return tool
  const [before, ...after] = tool.description.split(note)
  const description = [before.trim(), after.join(note).trim()]
    .filter(Boolean)
    .join(' ')
  return { ...tool, description, note }
}

/** What a tool takes, with the descriptions it has. */
export function parametersOf(
  schema: unknown
): { path: string; description: string }[] {
  const parameters: { path: string; description: string }[] = []
  mapParameters(schema, (path, description) => {
    // The parts of a value only if they are described, but every named one.
    if (description || !/(\]|>|\*)$/.test(path)) {
      parameters.push({ path, description: description ?? '' })
    }
    return description
  })
  return parameters
}
