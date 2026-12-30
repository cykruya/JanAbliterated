import { useEffect } from 'react'
import { create } from 'zustand'
import {
  CALL_ENDED_EVENT,
  takeCallReports,
} from '@janhq/tauri-plugin-agent-tools-api'
import { useServiceHub } from '@/hooks/useServiceHub'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { monitorLaneFor } from '@/lib/coworkMonitor'
import { PING_CLOSE, PING_OPEN } from '@/lib/coworkPing'
import { isPlatformTauri } from '@/lib/platform/utils'
import type { UnlistenFn } from '@/services/events/types'

/**
 * Commands and tools of MCP servers go on when the model no longer waits for them.
 * What they have said at their end is kept here until their chat can tell the model.
 */
type CallReportsState = {
  /** What to tell the model of a chat, by chat. */
  reports: Record<string, string[]>
  /** Gets what is new from the backend. */
  load: (threadId: string) => Promise<void>
  /** Hands it over, for the model to be told now. */
  take: (threadId: string) => string[]
}

export const useCallReports = create<CallReportsState>((set, get) => ({
  reports: {},
  load: async (threadId) => {
    if (!isPlatformTauri()) return
    const reports = await takeCallReports(threadId).catch((e) => {
      console.error('Failed to read what calls have said:', e)
      return []
    })
    // The user may have left nothing of the text for one.
    const texts = reports.map(({ text }) => text).filter(Boolean)
    if (!texts.length) return
    const isSession = useCoworkSessions
      .getState()
      .sessions.some(({ id }) => id === threadId)
    if (isSession) {
      const lane = monitorLaneFor(threadId)
      texts.forEach((text) => lane.tell({ headline: text.split('\n')[0], text }))
      return
    }
    set(({ reports }) => ({
      reports: {
        ...reports,
        [threadId]: [...(reports[threadId] ?? []), ...texts],
      },
    }))
  },
  take: (threadId) => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { [threadId]: texts = [], ...reports } = get().reports
    if (texts.length) set({ reports })
    return texts
  },
}))

/** Something Jan tells the model by itself, as the user did not say it. */
export const asPing = (texts: string[]) =>
  `${PING_OPEN}\n${texts.join('\n\n')}\n${PING_CLOSE}`

/** The result of a tool, and what Jan has to tell the model at this occasion. */
export function withPing(output: unknown, texts: string[]): unknown {
  if (!texts.length) return output
  const text = asPing(texts)
  if (Array.isArray(output)) return [...output, { type: 'text', text }]
  return `${typeof output === 'string' ? output : JSON.stringify(output ?? '')}\n\n${text}`
}

/** Takes it apart again: what the tool has said, and what Jan has. */
export function splitPing(output: unknown): { output: unknown; ping?: string } {
  if (Array.isArray(output)) {
    const last = (output[output.length - 1] as { text?: unknown })?.text
    return typeof last === 'string' && last.startsWith(PING_OPEN)
      ? { output: output.slice(0, -1), ping: last }
      : { output }
  }
  if (typeof output !== 'string' || !output.endsWith(PING_CLOSE)) return { output }
  const at = output.lastIndexOf(`\n\n${PING_OPEN}`)
  return at < 0
    ? { output }
    : { output: output.slice(0, at), ping: output.slice(at + 2) }
}

/** Mounted once at the root: a chat that is not open is told when it is again. */
export function useEndedCalls() {
  const serviceHub = useServiceHub()

  useEffect(() => {
    if (!isPlatformTauri()) return
    let unlisten: UnlistenFn | undefined
    let cancelled = false
    void serviceHub
      .events()
      .listen<string>(CALL_ENDED_EVENT, ({ payload }) => {
        void useCallReports.getState().load(payload)
      })
      .then((fn) => {
        if (cancelled) fn()
        else unlisten = fn
      })
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [serviceHub])
}
