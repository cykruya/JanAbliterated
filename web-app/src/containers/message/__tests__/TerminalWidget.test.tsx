import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { TerminalWidget } from '../TerminalWidget'

describe('TerminalWidget', () => {
  /// The notice rides after the exit marker, where the body is cut; it must
  /// still reach the user, since the stale hook no longer guards this call.
  it('shows a hook config notice under a finished shell call', () => {
    render(
      <TerminalWidget
        bar={{ variant: 'terminal', command: 'ls' }}
        state="output-available"
        output={
          'ok\n[exit 0]\n[hook config: Hook pre_tool_use matcher names `bash`]'
        }
      />
    )
    expect(screen.getByText('ok')).toBeInTheDocument()
    expect(
      screen.getByText('Hook pre_tool_use matcher names `bash`')
    ).toBeInTheDocument()
    expect(screen.queryByText(/\[hook config/)).not.toBeInTheDocument()
  })
})
