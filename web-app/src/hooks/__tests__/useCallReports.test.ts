import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  reports: [] as { id: number; text: string }[],
  tell: vi.fn(),
}))
vi.mock('@janhq/tauri-plugin-agent-tools-api', () => ({
  CALL_ENDED_EVENT: 'agent-call-ended',
  takeCallReports: vi.fn(async () => h.reports.splice(0)),
}))
vi.mock('@/lib/platform/utils', () => ({ isPlatformTauri: () => true }))
vi.mock('@/hooks/useServiceHub', () => ({ useServiceHub: () => ({}) }))
vi.mock('@/hooks/useCoworkSessions', () => ({
  useCoworkSessions: { getState: () => ({ sessions: [{ id: 'session' }] }) },
}))
vi.mock('@/lib/coworkMonitor', () => ({
  monitorLaneFor: (id: string) => ({
    tell: (note: unknown) => h.tell(id, note),
  }),
}))

import { asPing, splitPing, useCallReports, withPing } from '../useCallReports'

describe('reports of calls that have ended', () => {
  beforeEach(() => {
    h.reports = []
    h.tell.mockClear()
    useCallReports.setState({ reports: {} })
  })

  it('are kept for their chat until it takes them', async () => {
    const { load, take } = useCallReports.getState()
    h.reports = [
      { id: 1, text: 'one' },
      { id: 2, text: '' },
    ]
    await load('chat')
    h.reports = [{ id: 3, text: 'three' }]
    await load('chat')
    expect(take('other')).toEqual([])
    expect(take('chat')).toEqual(['one', 'three'])
    expect(take('chat')).toEqual([])
    expect(h.tell).not.toHaveBeenCalled()
  })

  it('go to the session of Cowork that has made the call', async () => {
    h.reports = [{ id: 1, text: 'Call 1 has ended.\nDone' }]
    await useCallReports.getState().load('session')
    expect(h.tell).toHaveBeenCalledExactlyOnceWith('session', {
      headline: 'Call 1 has ended.',
      text: 'Call 1 has ended.\nDone',
    })
    expect(useCallReports.getState().take('session')).toEqual([])
  })

  it.each([
    'what it said',
    '',
    [{ type: 'text', text: 'what it said' }],
    [],
  ])('come off the result of a tool again: %j', (output) => {
    expect(withPing(output, [])).toBe(output)
    expect(splitPing(output)).toEqual({ output })
    expect(splitPing(withPing(output, ['one', 'two']))).toEqual({
      output,
      ping: asPing(['one', 'two']),
    })
  })

  it('leave a result alone that only looks like it', () => {
    const output = 'see </SYSTEM>'
    expect(splitPing(output)).toEqual({ output })
    expect(splitPing(undefined)).toEqual({ output: undefined })
  })
})
