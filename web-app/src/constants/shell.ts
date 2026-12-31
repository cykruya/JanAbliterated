import type {
  BreakEvent,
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
    lineEnd: preset.lineEnd as Terminal['lineEnd'],
    initialize: preset.initialize.join('\n'),
    prefix: preset.prefix.join('\n'),
    postfix: preset.postfix.join('\n'),
    breakEvent: preset.breakEvent as BreakEvent,
    breakKeys: preset.breakKeys.join('\n'),
    interrupt: preset.interrupt.join('\n'),
  } satisfies Terminal,
}))

/** What the settings have until the user sets something else: the first of these. */
export const DEFAULT_TERMINAL: Terminal = SHELL_PRESETS[0].terminal

/** The form with nothing in it. */
export const EMPTY_TERMINAL: Terminal = {
  shell: '',
  parameters: '',
  initialize: '',
  writeToFile: false,
  commandExt: '',
  lineEnd: 'lf',
  prefix: '',
  postfix: '',
  terminator: '',
  breakEvent: 'ctrl-c',
  breakKeys: '',
  interrupt: '',
  instructions: '',
}

/** The line ends there are, as the settings call them. */
export const LINE_ENDS: Record<Terminal['lineEnd'], string> = {
  lf: 'LF (Linux)',
  crlf: 'CRLF (Windows)',
  cr: 'CR (Mac OS)',
}

/** What can be done to stop a command, by the functions of Windows for that. */
export const BREAK_EVENTS: Record<BreakEvent, string> = {
  'ctrl-c': 'GenerateConsoleCtrlEvent(CTRL_C_EVENT)',
  'ctrl-break': 'GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT)',
  'keys': 'WriteConsoleInputW(…)',
}

/** What programs need to run at all, as in the backend (`CONFINED_ENV`). */
export const DEFAULT_SANDBOX_VARIABLES =
  'PATH HOME USERPROFILE LANG TERM SystemRoot SystemDrive windir ComSpec PATHEXT ProgramFiles ProgramData OS LOCALAPPDATA APPDATA'

/** Those of the backend, for a call that does not say. */
export const DEFAULT_SHELL_LIMITS: ShellLimits = {
  mostShells: 10,
  startSeconds: 60,
  waitSeconds: 15,
  terminatorMilliseconds: 200,
  endMilliseconds: 1000,
  outputKilobytes: 64,
  outputLines: 2000,
}

export const isSameTerminal = (a: Terminal, b: Terminal) =>
  a === b ||
  (Object.keys(EMPTY_TERMINAL) as (keyof Terminal)[]).every(
    (field) => a[field] === b[field]
  )
