import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (config: unknown) => config,
}))
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/containers/HeaderPage', () => ({ default: () => null }))
vi.mock('@/containers/SettingsMenu', () => ({ default: () => null }))
const hub = vi.hoisted(() => ({
  app: () => ({ getJanDataFolder: async () => '/data' }),
}))
vi.mock('@/hooks/useServiceHub', () => ({ useServiceHub: () => hub }))
const checkShell = vi.hoisted(() => vi.fn())
vi.mock('@janhq/tauri-plugin-agent-tools-api', () => ({
  checkShell,
  closeShell: vi.fn(),
}))

import { Route } from '../shell'
import {
  DEFAULT_SHELL_LIMITS,
  DEFAULT_TERMINAL,
  SHELL_PRESETS,
} from '@/constants/shell'
import { useChatShell } from '@/hooks/useChatShell'

const FOUND = {
  path: 'C:\\ps.exe',
  runsInContainer: true,
  evaluated: DEFAULT_TERMINAL,
  macros: [['RNG', '42']],
}

const renderPage = () => {
  const Page = (Route as unknown as { component: React.ComponentType }).component
  return render(<Page />)
}
const option = (mode: string) => screen.getByTestId(`shell-mode-${mode}`)
const mode = () => useChatShell.getState().mode

describe('shell settings', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_WINDOWS', true)
    useChatShell.setState(useChatShell.getInitialState(), true)
    checkShell.mockReset()
    checkShell.mockResolvedValue(FOUND)
  })

  it('omits carriage returns unless told otherwise, whatever the preset', async () => {
    renderPage()
    const omit = screen.getByTestId('shell-omit-cr')
    expect(omit).toBeChecked()
    await userEvent.click(omit)
    expect(omit).not.toBeChecked()
    useChatShell.getState().setTerminal(SHELL_PRESETS[2].terminal)
    expect(useChatShell.getState().omitCr).toBe(false)
  })

  it('takes whole numbers for the limits, and what is usual for an empty field', async () => {
    renderPage()
    const limits = () => useChatShell.getState().limits
    const wait = screen.getByTestId('shell-waitSeconds')
    expect(wait).toHaveValue(30)
    await userEvent.clear(wait)
    expect(wait).toHaveValue(null)
    expect(limits()).toEqual(DEFAULT_SHELL_LIMITS)
    await userEvent.type(wait, '600')
    expect(limits()).toEqual({ ...DEFAULT_SHELL_LIMITS, waitSeconds: 600 })

    // Neither a part of a number nor one below 0 arrives there.
    await userEvent.clear(wait)
    await userEvent.type(wait, '-5')
    expect(limits().waitSeconds).toBe(30)
    await userEvent.tab()
    expect(wait).toHaveValue(30)
    await userEvent.clear(wait)
    await userEvent.type(wait, '0')
    expect(limits().waitSeconds).toBe(0)
  })

  it('offers the five modes, confined by default', () => {
    renderPage()
    expect(screen.getAllByRole('radio').map((r) => r.id)).toEqual([
      'shell-mode-disabled',
      'shell-mode-appcontainer',
      'shell-mode-unrestricted',
      'shell-mode-administrator',
      'shell-mode-trustedinstaller',
    ])
    expect(option('appcontainer')).toBeChecked()
    expect(screen.queryByTestId('shell-warning')).not.toBeInTheDocument()
  })

  it('leaves out what only Windows has elsewhere', () => {
    vi.stubGlobal('IS_WINDOWS', false)
    renderPage()
    expect(screen.getAllByRole('radio')).toHaveLength(3)
  })

  it('switches to a safe mode at once', async () => {
    renderPage()
    await userEvent.click(option('disabled'))
    expect(mode()).toBe('disabled')
    expect(screen.queryByTestId('shell-confirm')).not.toBeInTheDocument()
  })

  it.each(['unrestricted', 'administrator', 'trustedinstaller'])(
    'warns before it switches to %s, and as long as that is on',
    async (risky) => {
      renderPage()
      await userEvent.click(option(risky))
      const dialog = within(await screen.findByTestId('shell-confirm'))
      expect(
        dialog.getByText(`settings:shell.warnings.${risky}`)
      ).toBeInTheDocument()
      expect(mode()).toBe('appcontainer')
      expect(option('appcontainer')).toHaveAttribute('data-state', 'checked')

      // Enter on what has the focus must not be a yes.
      await userEvent.keyboard('{Enter}')
      await waitFor(() =>
        expect(screen.queryByTestId('shell-confirm')).not.toBeInTheDocument()
      )
      expect(mode()).toBe('appcontainer')

      await userEvent.click(option(risky))
      await userEvent.click(await screen.findByTestId('shell-confirm-switch'))
      expect(mode()).toBe(risky)
      await waitFor(() =>
        expect(screen.queryByTestId('shell-confirm')).not.toBeInTheDocument()
      )
      expect(screen.getByTestId('shell-warning')).toHaveTextContent(
        `settings:shell.warnings.${risky}`
      )

      await userEvent.click(option('appcontainer'))
      expect(mode()).toBe('appcontainer')
      expect(screen.queryByTestId('shell-warning')).not.toBeInTheDocument()
    }
  )

  describe('terminal', () => {
    const field = (name: string) => screen.getByTestId(`shell-${name}`)
    const status = () => screen.getByTestId('shell-status')
    const terminal = () => useChatShell.getState().terminal
    const choose = async (name: string) => {
      await userEvent.click(screen.getByTestId('shell-presets'))
      await userEvent.click(await screen.findByRole('menuitem', { name }))
    }
    const type = async (name: string, text: string) => {
      await userEvent.clear(field(name))
      await userEvent.click(field(name))
      await userEvent.paste(text)
    }

    it('is Windows PowerShell, and says where that is', async () => {
      renderPage()
      expect(field('shell')).toHaveValue('powershell.exe')
      expect(field('presets')).toHaveTextContent('Windows PowerShell 5.1')
      await waitFor(() => expect(status()).toHaveTextContent('C:\\ps.exe'))
      expect(checkShell).toHaveBeenCalledWith('/data', DEFAULT_TERMINAL)
    })

    it('fills in all fields from a preset, which can still be changed', async () => {
      renderPage()
      for (const { name, terminal: values } of SHELL_PRESETS) {
        await choose(name)
        expect(terminal()).toEqual(values)
        for (const [key, value] of Object.entries(values))
          expect(field(key)).toHaveValue(value)
        expect(field('presets')).toHaveTextContent(name)
      }
      await choose('Command Prompt')
      await type('postfix', 'echo a\necho $(RNG)')
      expect(terminal()).toEqual({
        ...SHELL_PRESETS.find((p) => p.id === 'cmd')!.terminal,
        postfix: 'echo a\necho $(RNG)',
      })
      expect(field('presets')).toHaveTextContent('settings:shell.custom')
    })

    it('looks for the shell once the user has stopped typing', async () => {
      renderPage()
      await waitFor(() => expect(checkShell).toHaveBeenCalled())
      checkShell.mockClear()
      for (const shell of ['c', 'cm', 'cmd'])
        act(() => useChatShell.getState().setTerminal({ shell }))
      await waitFor(() =>
        expect(checkShell).toHaveBeenLastCalledWith('/data', terminal())
      )
      expect(checkShell).toHaveBeenCalledTimes(1)
    })

    it('shows what the macros of a field come to', async () => {
      checkShell.mockImplementation(async (_folder, { ...evaluated }) => {
        evaluated.postfix = evaluated.postfix.replaceAll('$(RNG)', '42')
        return { ...FOUND, evaluated }
      })
      renderPage()
      await type('postfix', 'echo $(RNG)')
      expect(await screen.findByText('echo 42')).toBe(field('postfix-evaluated'))
      expect(screen.queryByTestId('shell-shell-evaluated')).not.toBeInTheDocument()
      await type('postfix', 'echo')
      await waitFor(() =>
        expect(screen.queryByTestId('shell-postfix-evaluated')).not.toBeInTheDocument()
      )
    })

    it('lists the macros, and inserts one where the cursor was', async () => {
      renderPage()
      expect(screen.queryByTestId('shell-macro-RNG')).not.toBeInTheDocument()
      await userEvent.click(field('macros'))
      expect(await screen.findByTestId('shell-macro-RNG')).toHaveTextContent('RNG42')
      await type('terminator', 'ab')
      ;(field('terminator') as HTMLInputElement).setSelectionRange(1, 1)
      await userEvent.click(field('macro-RNG'))
      expect(terminal().terminator).toBe('a$(RNG)b')
      await waitFor(() => expect(field('terminator')).toHaveFocus())
      expect((field('terminator') as HTMLInputElement).selectionStart).toBe(7)
    })

    it('is reported if it is not there', async () => {
      checkShell.mockResolvedValue({ ...FOUND, path: null, runsInContainer: false })
      renderPage()
      await waitFor(() =>
        expect(status()).toHaveTextContent('settings:shell.notFound')
      )
    })

    it('is reported if the chosen mode does not suit it', async () => {
      checkShell.mockResolvedValue({ ...FOUND, runsInContainer: false })
      renderPage()
      await waitFor(() =>
        expect(status()).toHaveTextContent('settings:shell.notInContainer')
      )
      await userEvent.click(option('disabled'))
      expect(status()).toHaveTextContent('C:\\ps.exe')
    })

    it('is for Windows only', () => {
      vi.stubGlobal('IS_WINDOWS', false)
      renderPage()
      expect(screen.queryByTestId('shell-shell')).not.toBeInTheDocument()
    })
  })
})
