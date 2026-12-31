import type { MCPTool } from '@/types/completion'
import { useAppState } from '@/hooks/useAppState'

/**
 * The name of a tool that another one has, too: with that of its server. The API server
 * does the same (`with_server` in `upstream.rs`), with what every provider takes: 64
 * letters, digits, `_` and `-`.
 */
const withServer = ({ server, name }: MCPTool) =>
  `${server
    .replace(/[^A-Za-z0-9-]/g, '_')
    .slice(0, Math.max(1, 63 - name.length))}_${name}`

/**
 * What the model calls a tool of an MCP server: by its name, unless another server has
 * one of that name, or it is one of `taken`, which are Jan's own.
 */
export const offeredName = (tool: MCPTool, taken: Set<string>): string =>
  taken.has(tool.name) ||
  useAppState
    .getState()
    .tools.some((t) => t.name === tool.name && t.server !== tool.server)
    ? withServer(tool)
    : tool.name

/** The tool of an MCP server that the model calls by this name. */
export const mcpToolOf = (
  offered: string,
  tools: MCPTool[] = useAppState.getState().tools
): MCPTool | undefined =>
  tools.find((tool) => tool.name === offered) ??
  tools.find((tool) => withServer(tool) === offered)
