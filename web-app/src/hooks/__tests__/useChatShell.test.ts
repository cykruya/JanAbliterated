import { describe, it, expect, vi, beforeEach } from 'vitest'

// Real zustand persist, fake disk.
const disk = vi.hoisted(() => new Map<string, string>())
vi.mock('@/lib/backendStorage', () => ({
  backendStorage: {
    getItem: async (name: string) => disk.get(name) ?? null,
    setItem: async (name: string, value: string) => {
      disk.set(name, value)
    },
    removeItem: async (name: string) => {
      disk.delete(name)
    },
  },
}))

const closeShell = vi.hoisted(() => vi.fn())
vi.mock('@janhq/tauri-plugin-agent-tools-api', () => ({ closeShell }))

import { chatShellMode, chatTerminal, useChatShell } from '../useChatShell'
import { HOME_CHAT_ID } from '@/constants/chat'
import {
  DEFAULT_SHELL_LIMITS,
  DEFAULT_TERMINAL,
  SHELL_PRESETS,
} from '@/constants/shell'

const saved = () => JSON.parse(disk.get('setting-chat-shell') ?? '{}')

describe('useChatShell', () => {
  beforeEach(() => {
    useChatShell.setState(useChatShell.getInitialState(), true)
    disk.clear()
  })

  it('is confined, and on in every conversation, by default', () => {
    expect(chatShellMode('t1')).toBe('appcontainer')
    expect(chatShellMode()).toBe('appcontainer')
  })

  it('switches one conversation, not the others', () => {
    const { setShellEnabled, setMode } = useChatShell.getState()
    setMode('unrestricted')
    setShellEnabled('t1', false)
    expect(chatShellMode('t1')).toBe('disabled')
    expect(chatShellMode('t2')).toBe('unrestricted')
    setShellEnabled('t1', true)
    expect(chatShellMode('t1')).toBe('unrestricted')
  })

  it('is off everywhere when disabled, whatever the switches say', () => {
    useChatShell.getState().setShellEnabled('t1', true)
    useChatShell.getState().setMode('disabled')
    expect(chatShellMode('t1')).toBe('disabled')
  })

  describe('the shell a conversation keeps', () => {
    beforeEach(() => {
      const { setMode, setShellEnabled } = useChatShell.getState()
      setMode('administrator')
      setShellEnabled('off', false)
      closeShell.mockReset()
    })

    it('ends for a conversation once its shell is turned off', () => {
      const { setShellEnabled, removeThread } = useChatShell.getState()
      setShellEnabled('t1', false)
      expect(closeShell.mock.calls).toEqual([['t1']])
      setShellEnabled('t1', true)
      removeThread('off')
      expect(closeShell).toHaveBeenCalledTimes(1)
    })

    it('ends for all with another mode, not with the same one', () => {
      useChatShell.getState().setMode('administrator')
      expect(closeShell).not.toHaveBeenCalled()
      useChatShell.getState().setMode('trustedinstaller')
      expect(closeShell.mock.calls).toEqual([[undefined]])
    })

    it.each(Object.keys(DEFAULT_TERMINAL))(
      'ends for all with another %s, not with the same one',
      (field) => {
        const { terminal, setTerminal } = useChatShell.getState()
        setTerminal({ ...terminal })
        expect(closeShell).not.toHaveBeenCalled()
        setTerminal({ [field]: 'x' })
        expect(closeShell.mock.calls).toEqual([[undefined]])
      }
    )

    it('does not get in the way when it cannot be ended', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      closeShell.mockRejectedValueOnce('no backend')
      useChatShell.getState().setMode('disabled')
      expect(chatShellMode('t1')).toBe('disabled')
      await vi.waitFor(() => expect(warn).toHaveBeenCalled())
      warn.mockRestore()
    })
  })

  it("hands the home screen's switch to the conversation it starts", () => {
    const { setShellEnabled, adoptThread } = useChatShell.getState()
    adoptThread('t1')
    expect(useChatShell.getState().offThreads).toEqual({})
    setShellEnabled(HOME_CHAT_ID, false)
    adoptThread('t2')
    expect(useChatShell.getState().offThreads).toEqual({ t2: true })
  })

  it('survives a restart', async () => {
    useChatShell.getState().setMode('administrator')
    useChatShell.getState().setShellEnabled('t1', false)
    useChatShell.getState().setOmitCr(false)
    useChatShell.getState().setLimits({ waitSeconds: 0 })
    await vi.waitFor(() =>
      expect(saved()).toEqual({
        state: {
          mode: 'administrator',
          allowNetwork: true,
          allowLocalNetwork: false,
          terminal: DEFAULT_TERMINAL,
          omitCr: false,
          limits: { ...DEFAULT_SHELL_LIMITS, waitSeconds: 0 },
          offThreads: { t1: true },
        },
        version: 1,
      })
    )
    const record = disk.get('setting-chat-shell')!
    useChatShell.setState(useChatShell.getInitialState(), true)
    disk.set('setting-chat-shell', record)
    await useChatShell.persist.rehydrate()
    expect(useChatShell.getState()).toMatchObject({
      mode: 'administrator',
      omitCr: false,
      limits: { ...DEFAULT_SHELL_LIMITS, waitSeconds: 0 },
      offThreads: { t1: true },
    })
  })

  it('has the usual limits after an update that brings new ones', async () => {
    disk.set(
      'setting-chat-shell',
      JSON.stringify({ state: { limits: { outputLines: 7 } }, version: 1 })
    )
    await useChatShell.persist.rehydrate()
    expect(useChatShell.getState().limits).toEqual({
      ...DEFAULT_SHELL_LIMITS,
      outputLines: 7,
    })
  })

  // The switch was global before. Whoever turned it off keeps it off.
  it.each([
    [false, 'disabled'],
    [true, 'appcontainer'],
  ])('reads the old switch set to %s as %s', async (shellEnabled, mode) => {
    disk.set(
      'setting-chat-shell',
      JSON.stringify({ state: { shellEnabled }, version: 0 })
    )
    await useChatShell.persist.rehydrate()
    expect(useChatShell.getState()).toMatchObject({ mode, offThreads: {} })
  })

  it('is Windows PowerShell unless told otherwise, on Windows', () => {
    vi.stubGlobal('IS_WINDOWS', true)
    expect(chatTerminal()).toEqual(DEFAULT_TERMINAL)
    expect(chatTerminal()?.shell).toBe('powershell.exe')
    expect(chatTerminal()?.postfix.split('\n').length).toBeGreaterThan(5)
    useChatShell.getState().setTerminal({ shell: 'C:\\Git\\bash' })
    expect(chatTerminal()).toEqual({ ...DEFAULT_TERMINAL, shell: 'C:\\Git\\bash' })
    vi.stubGlobal('IS_WINDOWS', false)
    expect(chatTerminal()).toBeUndefined()
  })

  // A preset only fills in the form.
  it('has seven values from every preset, and nothing else', () => {
    for (const { terminal } of SHELL_PRESETS) {
      expect(Object.keys(terminal).sort()).toEqual(
        ['initialize', 'interrupt', 'parameters', 'postfix', 'prefix', 'shell', 'terminator']
      )
      expect(Object.values(terminal).every((v) => typeof v === 'string')).toBe(true)
    }
  })

  it('has empty fields where the saved form lacks them', async () => {
    const saved = { shell: 'cmd', parameters: '/Q', prefix: '', postfix: 'echo x', terminator: 'x' }
    disk.set(
      'setting-chat-shell',
      JSON.stringify({ state: { mode: 'unrestricted', offThreads: {}, terminal: saved }, version: 1 })
    )
    await useChatShell.persist.rehydrate()
    expect(useChatShell.getState().terminal).toEqual({ ...saved, initialize: '', interrupt: '' })
  })

  it('has the default shell with settings saved before there was a choice', async () => {
    disk.set(
      'setting-chat-shell',
      JSON.stringify({ state: { mode: 'unrestricted', offThreads: {} }, version: 1 })
    )
    await useChatShell.persist.rehydrate()
    expect(useChatShell.getState()).toMatchObject({
      mode: 'unrestricted',
      terminal: DEFAULT_TERMINAL,
    })
  })
})
