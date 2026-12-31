import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import {
  closeShell,
  type ShellLimits,
  type ShellMode,
  type Terminal,
} from '@janhq/tauri-plugin-agent-tools-api'
import { localStorageKey } from '@/constants/localStorage'
import { HOME_CHAT_ID } from '@/constants/chat'
import {
  DEFAULT_SHELL_LIMITS,
  DEFAULT_TERMINAL,
  EMPTY_TERMINAL,
  isSameTerminal,
  renamedMacros,
  upgradedTerminal,
} from '@/constants/shell'
import { backendStorage } from '@/lib/backendStorage'

export type { ShellMode }

/** The modes as they are called everywhere, in every language. */
export const SHELL_MODES: Record<ShellMode, string> = {
  disabled: 'Disabled',
  appcontainer: 'AppContainer',
  unrestricted: 'Unrestricted',
  administrator: 'Administrator',
  trustedinstaller: 'TrustedInstaller',
}

/** Modes in which nothing isolates the commands. */
export type UnconfinedMode = Exclude<ShellMode, 'disabled' | 'appcontainer'>

export const isUnconfined = (mode: ShellMode): mode is UnconfinedMode =>
  mode !== 'disabled' && mode !== 'appcontainer'

type ChatShellState = {
  /**
   * What the shell may do wherever it is on. A command runner is something a
   * user must be able to refuse outright (#9222), so `disabled` is among them.
   */
  mode: ShellMode
  /** Whether commands in the AppContainer may connect to the internet. */
  allowNetwork: boolean
  /** The same for the user's own network and servers on this computer. */
  allowLocalNetwork: boolean
  /** Whether they may use the devices of Windows that Git needs. */
  allowGit: boolean
  /** The program that runs the commands, and how it is talked to. */
  terminal: Terminal
  /** Whether a carriage return does to the output what it does in a terminal. */
  omitCr: boolean
  /** How long to wait, and how much output to give to the model. */
  limits: ShellLimits
  /** The conversations whose switch is off. It is on in every other one. */
  offThreads: Record<string, true>
  setMode: (mode: ShellMode) => void
  setAllowNetwork: (allowNetwork: boolean) => void
  setAllowLocalNetwork: (allowLocalNetwork: boolean) => void
  setAllowGit: (allowGit: boolean) => void
  setTerminal: (values: Partial<Terminal>) => void
  setOmitCr: (omitCr: boolean) => void
  setLimits: (limits: Partial<ShellLimits>) => void
  setShellEnabled: (threadId: string, enabled: boolean) => void
  /** Give a conversation that was just created the switch of the home screen. */
  adoptThread: (threadId: string) => void
  removeThread: (threadId: string) => void
}

const without = (threads: Record<string, true>, threadId: string) => {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { [threadId]: _removed, ...rest } = threads
  return rest
}

export const useChatShell = create<ChatShellState>()(
  persist(
    (set, get) => ({
      mode: 'appcontainer',
      allowNetwork: true,
      allowLocalNetwork: false,
      allowGit: true,
      terminal: DEFAULT_TERMINAL,
      omitCr: true,
      limits: DEFAULT_SHELL_LIMITS,
      offThreads: {},
      setMode: (mode) => set({ mode }),
      setAllowNetwork: (allowNetwork) => set({ allowNetwork }),
      setAllowLocalNetwork: (allowLocalNetwork) => set({ allowLocalNetwork }),
      setAllowGit: (allowGit) => set({ allowGit }),
      setTerminal: (values) =>
        set(({ terminal }) => ({ terminal: { ...terminal, ...values } })),
      setOmitCr: (omitCr) => set({ omitCr }),
      setLimits: (values) =>
        set(({ limits }) => ({ limits: { ...limits, ...values } })),
      setShellEnabled: (threadId, enabled) =>
        set((state) => ({
          offThreads: enabled
            ? without(state.offThreads, threadId)
            : { ...state.offThreads, [threadId]: true },
        })),
      adoptThread: (threadId) => {
        if (threadId === HOME_CHAT_ID) return
        if (!get().offThreads[HOME_CHAT_ID]) return
        get().setShellEnabled(threadId, false)
        get().removeThread(HOME_CHAT_ID)
      },
      removeThread: (threadId) => {
        if (!get().offThreads[threadId]) return
        set((state) => ({ offThreads: without(state.offThreads, threadId) }))
      },
    }),
    {
      name: localStorageKey.settingChatShell,
      storage: createJSONStorage(() => backendStorage),
      skipHydration: true,
      version: 3,
      migrate: (stored, version) => {
        const saved = (stored ?? {}) as Partial<ChatShellState> & {
          shellEnabled?: boolean
        }
        if (version > 0) {
          const { terminal, ...rest } = saved
          const upgraded = version > 1 ? renamedMacros : upgradedTerminal
          return terminal ? { ...rest, terminal: upgraded(terminal) } : rest
        }
        // Before, one switch was for all conversations. Off stays off.
        const isOff = saved.shellEnabled === false
        return { mode: isOff ? 'disabled' : 'appcontainer', offThreads: {} }
      },
      // A field that was not there yet when the form was saved is empty.
      merge: (stored, state) => {
        const saved = (stored ?? {}) as Partial<ChatShellState>
        return {
          ...state,
          ...saved,
          terminal: saved.terminal
            ? { ...EMPTY_TERMINAL, ...saved.terminal }
            : state.terminal,
          limits: { ...state.limits, ...saved.limits },
        }
      },
    }
  )
)

/**
 * End the shell that one conversation keeps, or those of all, with what it runs.
 * What the user allowed at a UAC prompt ends with it: the next command that needs
 * these rights asks again.
 */
export async function endShell(threadId?: string): Promise<void> {
  try {
    await closeShell(threadId)
  } catch (e) {
    console.warn('[useChatShell] Failed to end the shell:', e)
  }
}

// A conversation keeps its shell as long as its switch is on and the settings
// stay the same. Moving between conversations changes neither, so one that goes
// on in the background keeps it. Deleting one is up to the backend.
useChatShell.subscribe((now, before) => {
  if (
    now.mode !== before.mode ||
    (now.mode === 'appcontainer' &&
      (now.allowNetwork !== before.allowNetwork ||
        now.allowLocalNetwork !== before.allowLocalNetwork ||
        now.allowGit !== before.allowGit)) ||
    !isSameTerminal(now.terminal, before.terminal)
  ) {
    void endShell()
    return
  }
  for (const threadId of Object.keys(now.offThreads)) {
    if (!before.offThreads[threadId]) void endShell(threadId)
  }
})

/** The mode a conversation's shell runs in: `disabled` if its switch is off. */
export function chatShellMode(threadId?: string): ShellMode {
  const { mode, offThreads } = useChatShell.getState()
  return offThreads[threadId ?? HOME_CHAT_ID] ? 'disabled' : mode
}

/** The shell of every conversation. Elsewhere it is up to the system. */
export function chatTerminal(): Terminal | undefined {
  return IS_WINDOWS ? useChatShell.getState().terminal : undefined
}
