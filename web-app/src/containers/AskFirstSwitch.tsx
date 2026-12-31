import { CardItem } from '@/containers/Card'
import { Switch } from '@/components/ui/switch'
import { useAppState } from '@/hooks/useAppState'
import { useToolApproval, type BuiltInTool } from '@/hooks/useToolApproval'
import { RUN_COMMAND_TOOL } from '@/lib/agentTools'
import { useTranslation } from '@/i18n/react-i18next-compat'

/** Whether a tool of the app itself asks the user first, as those of MCP servers do. */
export function AskFirstSwitch({ tool }: { tool: BuiltInTool }) {
  const { t } = useTranslation()
  const { asksFirst, setAsksFirst } = useToolApproval()
  const ragToolNames = useAppState((state) => state.ragToolNames)
  const names =
    tool === 'documents'
      ? [...ragToolNames]
      : [tool === 'shell' ? RUN_COMMAND_TOOL : tool]
  return (
    <CardItem
      title={t(`settings:askFirst.${tool}`)}
      description={t('settings:askFirst.desc')}
      actions={
        <Switch
          data-testid={`ask-first-${tool}`}
          aria-label={t(`settings:askFirst.${tool}`)}
          checked={!!asksFirst[tool]}
          onCheckedChange={(asks) => setAsksFirst(tool, asks, names)}
        />
      }
    />
  )
}
