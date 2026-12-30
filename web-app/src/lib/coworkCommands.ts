import { toast } from 'sonner'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { useCoworkRun } from '@/hooks/useCoworkRun'
import { prompt } from '@/hooks/usePrompts'

/**
 * Slash commands available from the composer. Client-side actions — they never
 * reach the agent (except /init, which submits a canned user turn). `descKey`
 * is an i18n key resolved at render time. mode 'run' executes on select;
 * 'args' fills the input so the user can type an argument (/models -> picker).
 */
export const SLASH_COMMANDS = [
  { name: '/help', descKey: 'common:cmdHelp', mode: 'run' },
  { name: '/clear', descKey: 'common:cmdClear', mode: 'run' },
  { name: '/compact', descKey: 'common:cmdCompact', mode: 'run' },
  { name: '/models', descKey: 'common:cmdModels', mode: 'args' },
  { name: '/plan', descKey: 'common:cmdPlan', mode: 'run' },
  { name: '/todo', descKey: 'common:cmdTodo', mode: 'run' },
  { name: '/tasks', descKey: 'common:cmdTasks', mode: 'run' },
  { name: '/init', descKey: 'common:cmdInit', mode: 'run' },
] as const

/**
 * Render-scoped values and callbacks the dispatcher needs but that live in the
 * CoworkPage component. Injected so the dispatch logic is pure and testable;
 * the durable stores are imported directly.
 */
export type SlashCommandDeps = {
  t: (key: string, opts?: Record<string, unknown>) => string
  running: boolean
  currentId: string | null
  submitTurn: (text: string) => void
  openRail: (kind: 'todos' | 'tasks') => void
  compact: () => void
}

export function runSlashCommand(raw: string, deps: SlashCommandDeps): void {
  const { t, running, currentId, submitTurn, openRail, compact } = deps
  const name = raw.trim().split(/\s+/)[0]
  switch (name) {
    case '/compact':
      if (running) {
        toast.error(t('common:cmdBusy'))
        break
      }
      compact()
      break
    case '/help':
      toast(t('common:commands'), {
        description: SLASH_COMMANDS.map(
          (c) => `${c.name} - ${t(c.descKey)}`
        ).join('\n'),
      })
      break
    case '/clear':
      // Clearing mid-run would wipe the session the in-flight run is about to
      // commit its transcript into, leaving it inconsistent.
      if (running) {
        toast.error(t('common:cmdBusy'))
        break
      }
      if (currentId) {
        useCoworkSessions.getState().clearSession(currentId)
        useCoworkRun.getState().clearCodeRun(currentId)
      }
      break
    case '/models':
      // 'args' mode: the picker opens from the menu while "/models" is typed;
      // reaching here means it was submitted with no selection made.
      toast(t('common:cmdModelsHint'))
      break
    case '/plan': {
      if (!currentId) break
      const next = !(
        useCoworkSessions.getState().sessions.find((s) => s.id === currentId)
          ?.planMode ?? false
      )
      useCoworkSessions.getState().setPlanMode(currentId, next)
      toast(t(next ? 'common:cmdPlanOn' : 'common:cmdPlanOff'))
      break
    }
    case '/todo':
      openRail('todos')
      break
    case '/tasks':
      openRail('tasks')
      break
    case '/init':
      if (running) {
        toast.error(t('common:cmdBusy'))
        break
      }
      toast(t('common:cmdInitRunning'))
      // Sent as a normal user turn, so the agent runs it with the regular toolset.
      submitTurn(prompt('coworkInit'))
      break
    default:
      toast.error(t('common:cmdUnknown', { name }))
  }
}
