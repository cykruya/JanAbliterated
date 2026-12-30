import type { Terminal } from '@janhq/tauri-plugin-agent-tools-api'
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
  } satisfies Terminal,
}))

/** Windows PowerShell 5.1, which every Windows has. */
export const DEFAULT_TERMINAL: Terminal = SHELL_PRESETS[0].terminal

export const isSameTerminal = (a: Terminal, b: Terminal) =>
  a === b ||
  (Object.keys(DEFAULT_TERMINAL) as (keyof Terminal)[]).every(
    (field) => a[field] === b[field]
  )
