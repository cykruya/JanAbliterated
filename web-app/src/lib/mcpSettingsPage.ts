/**
 * The settings page of an MCP server is a website of the server's own. Jan opens it and
 * says in the address what it looks like itself. Described for the authors of servers in
 * docs/src/pages/docs/desktop/integrations/mcp-extensions.mdx.
 */

/** What a server wants to have kept: values that have changed, or `null` for one that is gone. */
export type McpSettingsChanges = { env?: unknown; headers?: unknown }

/** Whether the page can be shown in the app: `frame-src` in tauri.conf.json has the same hosts. */
export const isOnThisComputer = (url: string) =>
  ['127.0.0.1', 'localhost'].includes(new URL(url).hostname)

/** Jan's names of its languages, where they are not those of BCP 47. */
const localeOf = (language: string) => ({ vn: 'vi' })[language] ?? language

/** `url` with what Jan looks like right now. */
export function withLook(url: string, isDark: boolean, language: string) {
  const probe = document.createElement('span')
  probe.style.display = 'none'
  probe.style.color = 'var(--primary)'
  probe.style.fontSize = 'var(--text-sm)'
  document.body.append(probe)
  const { color, fontSize } = getComputedStyle(probe)
  const page = new URL(url)
  const look = {
    theme: isDark ? 'dark' : 'light',
    locale: localeOf(language),
    accent: color,
    fontSize,
  }
  probe.remove()
  for (const [name, value] of Object.entries(look)) {
    page.searchParams.set(name, value)
  }
  return page.href
}

/** `values` with the changes a server reports. */
export function withChanges(
  values: Record<string, string> = {},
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
