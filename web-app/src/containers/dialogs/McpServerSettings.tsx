import { useCallback, useEffect, useState } from 'react'
import { IconLoader2 } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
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
import type { McpSettings } from '@/lib/mcpSettingsPage'
import type { MCPServerDetails } from '@/services/mcp/types'
import { normalizeAppError } from '@/utils/appError'

type McpServerSettingsProps = {
  /** The server whose settings are open. */
  serverName: string | null
  config?: MCPServerConfig
  onClose: () => void
  /** Resolves once the server runs with them, if it runs. */
  onSave: (config: MCPServerConfig) => Promise<void>
}

/**
 * The settings of one MCP server: the page it brings along, if it does, and
 * what it tells the model of its tools.
 */
export function McpServerSettings({
  serverName,
  config,
  onClose,
  onSave,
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
          <Settings
            key={serverName}
            serverName={serverName}
            config={config}
            onSave={onSave}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

const settingsOf = (config: MCPServerConfig): McpSettings => ({
  env: config.env ?? {},
  headers: config.headers ?? {},
})

function Settings({
  serverName,
  config,
  onSave,
}: {
  serverName: string
  config: MCPServerConfig
  onSave: McpServerSettingsProps['onSave']
}) {
  const { t } = useTranslation()
  const serviceHub = useServiceHub()
  const [details, setDetails] = useState<MCPServerDetails>()
  const [error, setError] = useState<string>()
  const [settings, setSettings] = useState<McpSettings>()
  const [saving, setSaving] = useState(false)

  const ask = useCallback(
    (config: MCPServerConfig) => serviceHub.mcp().describeServer(serverName, config),
    [serviceHub, serverName]
  )

  useEffect(() => {
    let current = true
    ask(config)
      .then((details) => current && setDetails(details))
      .catch((e) => current && setError(normalizeAppError(e)))
    return () => {
      current = false
    }
    // Once for each time the dialog opens, not whenever the server is turned on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const save = async () => {
    if (!settings) return
    setSaving(true)
    const next = { ...config }
    if (config.type === 'http' || config.type === 'sse') {
      next.headers = settings.headers
    } else {
      next.env = settings.env
    }
    try {
      await onSave(next)
      setSettings(undefined)
      // Its tools may depend on them. The page stays as it is.
      const { tools } = await ask(next)
      setDetails((details) => details && { ...details, tools })
    } catch (e) {
      console.error('Could not read the tools again:', e)
    } finally {
      setSaving(false)
    }
  }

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
        <div className="space-y-3">
          <McpSettingsPage
            page={details.settingsPage}
            title={t('mcp-servers:serverSettings.title', { serverName })}
            settings={settings ?? settingsOf(config)}
            onChange={setSettings}
          />
          <div className="flex justify-end">
            <Button size="sm" disabled={!settings || saving} onClick={save}>
              {t('common:save')}
            </Button>
          </div>
        </div>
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
        {details.tools.map((tool) => (
          <ToolEditor
            key={tool.name}
            scope={serverTools(serverName)}
            tool={tool}
          />
        ))}
      </div>
    </div>
  )
}
