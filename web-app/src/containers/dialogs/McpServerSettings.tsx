import { useEffect, useState } from 'react'
import { IconLoader2 } from '@tabler/icons-react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { McpSettingsPage } from '@/containers/McpSettingsPage'
import { ToolEditor } from '@/containers/PromptEditor'
import type { MCPServerConfig } from '@/hooks/useMCPServers'
import { serverTools } from '@/hooks/usePrompts'
import { useServiceHub } from '@/hooks/useServiceHub'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { withoutNote } from '@/lib/toolTexts'
import type { MCPServerDetails } from '@/services/mcp/types'
import { SystemEvent } from '@/types/events'
import { normalizeAppError } from '@/utils/appError'

type McpServerSettingsProps = {
  /** The server whose settings are open. */
  serverName: string | null
  config?: MCPServerConfig
  onClose: () => void
}

/**
 * The settings of one MCP server: the page it has for them, if it does, and
 * what it tells the model of its tools.
 */
export function McpServerSettings({
  serverName,
  config,
  onClose,
}: McpServerSettingsProps) {
  const { t } = useTranslation()
  return (
    <Dialog open={!!serverName} onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-testid="mcp-server-settings">
        <DialogHeader>
          <DialogTitle className="break-all pr-6">
            {t('mcp-servers:serverSettings.title', { serverName })}
          </DialogTitle>
        </DialogHeader>
        {serverName && config && (
          <Settings key={serverName} serverName={serverName} config={config} />
        )}
      </DialogContent>
    </Dialog>
  )
}

function Settings({
  serverName,
  config,
}: {
  serverName: string
  config: MCPServerConfig
}) {
  const { t } = useTranslation()
  const serviceHub = useServiceHub()
  const [details, setDetails] = useState<MCPServerDetails>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    let current = true
    const mcp = serviceHub.mcp()
    const asked = mcp
      .describeServer(serverName, config)
      .then((details) => current && setDetails(details))
      .catch((e) => current && setError(normalizeAppError(e)))
    // Its tools may depend on the settings. The page stays as it is.
    const askAgain = async () => {
      const { tools, instructions } = await mcp.describeServer(serverName, config)
      if (current)
        setDetails((details) => details && { ...details, tools, instructions })
    }
    const listening = asked.then(() =>
      current ? serviceHub.events().listen(SystemEvent.MCP_UPDATE, () => void askAgain().catch(() => {})) : undefined
    )
    return () => {
      current = false
      void listening
        .then((stop) => stop?.())
        .finally(() => mcp.closeServerSettings(serverName))
    }
    // Once for each time the dialog opens, not whenever the server is turned on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (error) {
    return (
      <p role="alert" className="text-sm text-destructive break-words">
        {t('mcp-servers:serverSettings.failed', { error })}
      </p>
    )
  }
  if (!details) {
    return (
      <p role="status" className="flex items-center gap-2 text-sm">
        <IconLoader2 size={16} className="animate-spin" />
        {t('mcp-servers:serverSettings.loading')}
      </p>
    )
  }

  return (
    <div className="min-w-0 space-y-6 text-sm">
      {details.settingsPage && (
        <McpSettingsPage
          url={details.settingsPage}
          title={t('mcp-servers:serverSettings.title', { serverName })}
        />
      )}
      <div>
        <h2 className="font-medium text-base">{t('common:prompts')}</h2>
        <p className="mt-1 mb-2 text-muted-foreground">
          {t(
            details.tools.length
              ? 'mcp-servers:prompts.description'
              : 'mcp-servers:prompts.none'
          )}
        </p>
        <ToolEditor
          scope={serverTools(serverName)}
          tool={{ name: '', description: details.instructions, inputSchema: {} }}
          title={t('mcp-servers:prompts.general')}
        />
        {details.tools.map((tool) => (
          <ToolEditor
            key={tool.name}
            scope={serverTools(serverName)}
            tool={withoutNote(tool)}
          />
        ))}
      </div>
    </div>
  )
}
