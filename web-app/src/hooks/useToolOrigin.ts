import { useMemo } from 'react'
import { useAppState } from '@/hooks/useAppState'
import {
  isWebSearchActive,
  useWebSearchConfig,
} from '@/hooks/useWebSearchConfig'
import { hostOf } from '@/lib/webUrl'
import { mcpToolOf } from '@/lib/mcpToolNames'
import { resolveToolOrigin, type ToolOrigin } from '@/lib/toolOrigin'
import { CHAT_AGENT_TOOL_NAMES } from '@/lib/agentTools'

/**
 * Resolve which family a tool call belongs to. Each selector returns a
 * primitive so a refreshed-but-equivalent tool list does not re-render every
 * card on screen.
 */
export const useToolOrigin = (toolName: string): ToolOrigin | undefined => {
  const mcpServer = useAppState((s) => mcpToolOf(toolName, s.tools)?.server)
  const isRagTool = useAppState((s) => s.ragToolNames.has(toolName))
  const isAgentTool = CHAT_AGENT_TOOL_NAMES.has(toolName)
  const searchEngine = useWebSearchConfig((s) => hostOf(s.engine.url))
  const webSearch = useWebSearchConfig(isWebSearchActive)

  return useMemo(
    () =>
      resolveToolOrigin(toolName, {
        mcpServer,
        isRagTool,
        isAgentTool,
        webSearch,
        searchEngine,
      }),
    [toolName, mcpServer, isRagTool, isAgentTool, webSearch, searchEngine]
  )
}
