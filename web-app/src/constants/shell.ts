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
    lineEnd: preset.lineEnd as Terminal['lineEnd'],
    initialize: preset.initialize.join('\n'),
    prefix: preset.prefix.join('\n'),
    postfix: preset.postfix.join('\n'),
    interrupt: preset.interrupt.join('\n'),
  } satisfies Terminal,
}))

/**
 * Windows PowerShell 5.1, which every Windows has. With the command in a file: all of it
 * arrives as it was written, and Ctrl+C stops all of it.
 */
export const DEFAULT_TERMINAL: Terminal = SHELL_PRESETS.find(
  ({ id }) => id === 'powershell-file'
)!.terminal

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
  interrupt: '',
  instructions: '',
}

/** The line ends there are, as the settings call them. */
export const LINE_ENDS: Record<Terminal['lineEnd'], string> = {
  lf: 'LF (Linux)',
  crlf: 'CRLF (Windows)',
  cr: 'CR (Mac OS)',
}

/** Those of the backend, for a call that does not say. */
export const DEFAULT_SHELL_LIMITS: ShellLimits = {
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

/** The name of a program without its folder and `.exe`. */
const nameOf = (program: string) =>
  program
    .trim()
    .replace(/^"|"$/g, '')
    .split(/[\\/]/)
    .pop()!
    .toLowerCase()
    .replace(/\.exe$/, '')

/** What runs the commands: some shells are started with the help of cmd. */
const programOf = ({ shell, parameters }: Terminal) =>
  (nameOf(shell) === 'cmd' &&
    /(?:"([^"]+\.exe)"|([^\s"]+\.exe))/i
      .exec(parameters)
      ?.slice(1)
      .find(Boolean)) ||
  shell

/** A form with a macro as it was called before. */
export const renamedMacros = (old: Terminal): Terminal =>
  Object.fromEntries(
    Object.entries(old).map(([field, value]) => [
      field,
      typeof value === 'string'
        ? value.replace(/\$\(EMPTYFILE\)/gi, () => '$(TERMINATERESPONSE)')
        : value,
    ])
  ) as Terminal

/**
 * A form that an earlier version has saved, when a command in a file was up to
 * `$(BATCHFILE)` and nobody could say what the model is told. That is now in the preset
 * that starts the same program, if there is one.
 */
export function upgradedTerminal(old: Partial<Terminal>): Terminal {
  const shell = old.shell ?? ''
  const preset = SHELL_PRESETS.find(
    ({ terminal }) =>
      terminal.writeToFile && nameOf(programOf(terminal)) === nameOf(shell)
  )
  if (!preset) return { ...EMPTY_TERMINAL, ...old }
  const { terminal } = preset
  const program = programOf(terminal)
  if (program === terminal.shell) return { ...terminal, shell }
  const own = shell.trim().replace(/^"|"$/g, '')
  return {
    ...terminal,
    parameters: terminal.parameters.replace(program, () => own),
  }
}
