/**
 * How Jan and the settings page of an MCP server talk: as MCP Apps (SEP-1865)
 * has it, JSON-RPC over `postMessage`, and two things of Jan's own. The page
 * gets the server's settings as `hostContext['jan/settings']` and reports what
 * the user changes with `jan/settings-changed`. Described for the authors of
 * servers in docs/src/pages/docs/desktop/integrations/mcp-extensions.mdx.
 */

/** What a server is set up with: a program by `env`, a remote one by `headers`. */
export type McpSettings = {
  env: Record<string, string>
  headers: Record<string, string>
}

export const SETTINGS_KEY = 'jan/settings'
export const SETTINGS_CHANGED = 'jan/settings-changed'
export const PROTOCOL_VERSION = '2026-01-26'

/** Those of MCP Apps' names that Jan has something for. */
const VARIABLES: Record<string, string> = {
  '--color-background-primary': 'var(--background)',
  '--color-background-secondary': 'var(--secondary)',
  '--color-background-info': 'var(--primary)',
  '--color-background-danger': 'var(--destructive)',
  '--color-text-primary': 'var(--foreground)',
  '--color-text-secondary': 'var(--muted-foreground)',
  '--color-text-danger': 'var(--destructive)',
  '--color-border-primary': 'var(--input)',
  '--color-border-secondary': 'var(--border)',
  '--color-ring-primary': 'var(--ring)',
}

/** The look of Jan right now, as the page can use it. */
export function hostStyles(): Record<string, string> {
  const probe = document.createElement('span')
  probe.style.display = 'none'
  document.body.append(probe)
  const style = getComputedStyle(probe)
  const variables: Record<string, string> = {
    '--font-sans': style.fontFamily,
    '--border-radius-md': '0.5rem',
  }
  probe.style.fontSize = 'var(--text-sm)'
  variables['--font-text-sm-size'] = style.fontSize
  for (const [name, value] of Object.entries(VARIABLES)) {
    probe.style.color = value
    variables[name] = style.color
  }
  probe.remove()
  return variables
}

/** Jan's names of its languages, where they are not those of BCP 47. */
export const localeOf = (language: string) =>
  ({ vn: 'vi' })[language] ?? language

/** `values` with the changes a page reports; `null` takes one away. */
function changed(
  values: Record<string, string>,
  changes: unknown
): Record<string, string> {
  if (typeof changes !== 'object' || !changes) return values
  const next = { ...values }
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) delete next[name]
    else if (typeof value === 'string') next[name] = value
  }
  return next
}

export const withChanges = (
  settings: McpSettings,
  params: unknown
): McpSettings => {
  const { env, headers } = (params ?? {}) as Record<string, unknown>
  return {
    env: changed(settings.env, env),
    headers: changed(settings.headers, headers),
  }
}
