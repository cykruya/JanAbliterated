import { useEffect, useState } from 'react'
import {
  runningCalls,
  stopCall,
  type RunningCall,
} from '@janhq/tauri-plugin-agent-tools-api'
import { IconLoader2 } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { isPlatformTauri } from '@/lib/platform/utils'

const elapsed = (seconds: number) =>
  [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part) => String(part).padStart(2, '0'))
    .join(':')
    .replace(/^00:/, '')

/**
 * The commands and tools of a chat that go on although the model no longer waits for
 * them, and a button to stop each. `busy` is whether there can be new ones.
 */
export function RunningCalls({
  threadId,
  busy,
}: {
  threadId: string
  busy: boolean
}) {
  const { t } = useTranslation()
  const [calls, setCalls] = useState<RunningCall[]>([])
  const [stopping, setStopping] = useState<number[]>([])
  const watching = busy || calls.length > 0

  useEffect(() => setCalls([]), [threadId])

  useEffect(() => {
    if (!isPlatformTauri()) return
    let current = true
    const look = () =>
      runningCalls(threadId)
        .then((calls) => current && setCalls(calls))
        .catch((e) => console.error('Failed to list what is running:', e))
    void look()
    const timer = watching ? setInterval(look, 1000) : undefined
    return () => {
      current = false
      clearInterval(timer)
    }
  }, [threadId, watching])

  if (!calls.length) return null
  return (
    <ul
      aria-label={t('common:stillRunning')}
      className="mb-2 max-h-32 space-y-1 overflow-y-auto rounded-md border bg-card/60 px-2 py-1.5 text-xs text-muted-foreground"
    >
      {calls.map(({ id, what, seconds }) => (
        <li key={id} className="flex items-center gap-2">
          <IconLoader2 size={14} className="shrink-0 animate-spin" />
          <span className="min-w-0 flex-1 truncate font-mono" title={what}>
            {what}
          </span>
          <span className="shrink-0 tabular-nums">{elapsed(seconds)}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 shrink-0 px-2 text-xs"
            disabled={stopping.includes(id)}
            onClick={() => {
              setStopping((ids) => [...ids, id])
              void stopCall(threadId, id).catch((e) =>
                console.error('Failed to stop a call:', e)
              )
            }}
          >
            {t('common:stop')}
          </Button>
        </li>
      ))}
    </ul>
  )
}
