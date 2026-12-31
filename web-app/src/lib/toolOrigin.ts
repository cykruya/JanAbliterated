/**
 * Where a tool call came from. Jan runs four families of tools -- the native
 * web tools, the built-in RAG tools, the built-in agent tools, and MCP server
 * tools -- and a collapsed card is ambiguous without saying which.
 */
export type ToolOrigin =
  | { kind: 'web-search'; detail: string }
  | { kind: 'web-fetch' }
  | { kind: 'rag' }
  | { kind: 'agent' }
  | { kind: 'mcp'; detail: string }

export type ToolOriginContext = {
  /** MCP server owning this tool, when it is an MCP tool. */
  mcpServer?: string
  isRagTool: boolean
  isAgentTool: boolean
  /** Whether Jan's own web tools are on. If not, a server may have some of their names. */
  webSearch: boolean
  /** Host of the configured search engine, e.g. "bing.com". */
  searchEngine: string
}

export const WEB_SEARCH_TOOL = 'web_search'
export const WEB_FETCH_TOOL = 'web_fetch'

/**
 * Resolution order mirrors the execution order in the thread route: Jan's own tools have
 * their names, and one of a server that is called the same has that of its server in its
 * name (see `mcpToolNames.ts`).
 */
export function resolveToolOrigin(
  toolName: string,
  {
    mcpServer,
    isRagTool,
    isAgentTool,
    webSearch,
    searchEngine,
  }: ToolOriginContext
): ToolOrigin | undefined {
  const isWebTool = toolName === WEB_SEARCH_TOOL || toolName === WEB_FETCH_TOOL
  if (isWebTool && !webSearch && mcpServer)
    return { kind: 'mcp', detail: mcpServer }
  if (toolName === WEB_SEARCH_TOOL) {
    return { kind: 'web-search', detail: searchEngine }
  }
  if (toolName === WEB_FETCH_TOOL) return { kind: 'web-fetch' }
  if (isAgentTool) return { kind: 'agent' }
  if (isRagTool) return { kind: 'rag' }
  if (mcpServer) return { kind: 'mcp', detail: mcpServer }
  return undefined
}
