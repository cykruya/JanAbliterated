import { act, render, screen, within } from '@testing-library/react'
import { fireEvent } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  calls: {} as Record<string, object[]>,
  stop: vi.fn(async () => true),
}))
vi.mock('@janhq/tauri-plugin-agent-tools-api', () => ({
  runningCalls: vi.fn(async (thread: string) => h.calls[thread] ?? []),
  stopCall: h.stop,
}))
vi.mock('@/lib/platform/utils', () => ({ isPlatformTauri: () => true }))
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { RunningCalls } from '../RunningCalls'
import { SystemNote } from '../SystemNote'
import { asPing } from '@/hooks/useCallReports'

const pass = (seconds: number) =>
  act(() => vi.advanceTimersByTimeAsync(seconds * 1000))

describe('RunningCalls', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    h.stop.mockClear()
    h.calls = {}
  })
  afterEach(() => vi.useRealTimers())

  it('shows what goes on without the model, and stops it', async () => {
    h.calls.one = [
      { id: 1, what: 'ping -t', seconds: 75 },
      { id: 2, what: 'ssh: ssh_exec', seconds: 7384 },
    ]
    const { rerender } = render(<RunningCalls threadId="one" busy={false} />)
    await pass(0)
    const [ping, ssh] = screen.getAllByRole('listitem')
    expect(ping).toHaveTextContent('ping -t01:15')
    expect(ssh).toHaveTextContent('ssh: ssh_exec02:03:04')

    const button = within(ssh).getByRole('button')
    fireEvent.click(button)
    expect(h.stop).toHaveBeenCalledExactlyOnceWith('one', 2)
    expect(button).toBeDisabled()

    h.calls.one = []
    await pass(1)
    expect(screen.queryByRole('list')).not.toBeInTheDocument()

    h.calls.two = [{ id: 3, what: 'dir', seconds: 1 }]
    rerender(<RunningCalls threadId="two" busy={false} />)
    await pass(0)
    expect(screen.getByRole('listitem')).toHaveTextContent('dir00:01')
  })

  it('looks for new ones only while there can be any', async () => {
    const { rerender } = render(<RunningCalls threadId="one" busy={false} />)
    await pass(0)
    h.calls.one = [{ id: 1, what: 'dir', seconds: 1 }]
    await pass(5)
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    rerender(<RunningCalls threadId="one" busy />)
    await pass(0)
    expect(screen.getByRole('listitem')).toBeInTheDocument()
  })
})

describe('SystemNote', () => {
  it('opens if there is more than a line', () => {
    render(<SystemNote text={asPing(['Call 1 has ended.\nall of it'])} />)
    expect(screen.queryByText('all of it')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Call 1 has ended.' }))
    expect(screen.getByText('all of it')).toBeInTheDocument()
  })

  it('is only the line if that is all', () => {
    render(<SystemNote text={asPing(['Call 1 has ended.'])} />)
    expect(screen.getByTestId('system-note')).toHaveTextContent(/^Call 1 has ended\.$/)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
