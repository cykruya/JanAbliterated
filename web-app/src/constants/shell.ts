import type {
  ShellLimits,
  Terminal,
} from '@janhq/tauri-plugin-agent-tools-api'
import presets from '@janhq/tauri-plugin-agent-tools-api/shell-presets.json'

/** What the shell settings offer to fill in. Nothing else knows about them. */
export const SHELL_PRESETS = presets.map(({ id, name, ...preset }) => ({
  id,
  name,
  terminal: {
    ...preset,
    initialize: preset.initialize.join('\n'),
    prefix: preset.prefix.join('\n'),
    postfix: preset.postfix.join('\n'),
    interrupt: preset.interrupt.join('\n'),
  } satisfies Terminal,
}))

/** Windows PowerShell 5.1, which every Windows has. */
export const DEFAULT_TERMINAL: Terminal = SHELL_PRESETS[0].terminal

/** Those of the backend, for a call that does not say. */
export const DEFAULT_SHELL_LIMITS: ShellLimits = {
  startSeconds: 60,
  waitSeconds: 15,
  outputKilobytes: 64,
  outputLines: 2000,
}

export const isSameTerminal = (a: Terminal, b: Terminal) =>
  a === b ||
  (Object.keys(DEFAULT_TERMINAL) as (keyof Terminal)[]).every(
    (field) => a[field] === b[field]
  )
