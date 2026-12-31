import { invoke } from '@tauri-apps/api/core'
import { MemoryCatalogEntry, ShellMode, ToolResult, ToolSchema } from './types'

export {
  MemoryCatalogEntry,
  ShellMode,
  ToolImage,
  ToolResult,
  ToolSchema,
} from './types'

/**
 * Every call takes the Jan data folder, because the plugin derives its
 * directories from it (`<dataFolder>/agent-workspace`) while the app remains the
 * owner of where the data folder actually is.
 *
 * Two roots, with different lifetimes:
 *
 * - the **permanent store** (`memory/`) survives every conversation
 * - a **thread sandbox** (`threads/<threadId>/`) is where the shell works and is
 *   deleted with its thread
 */

/** Ensure the permanent store exists and return its path. */
export async function workspacePath(dataFolder: string): Promise<string> {
  return await invoke('plugin:agent-tools|workspace_path', { dataFolder })
}

/**
 * Delete a thread's sandbox. Memories are untouched. Idempotent: a
 * thread that never ran a tool resolves successfully.
 */
export async function threadWorkspaceDelete(
  dataFolder: string,
  threadId: string
): Promise<void> {
  return await invoke('plugin:agent-tools|thread_workspace_delete', {
    dataFolder,
    threadId,
  })
}

/**
 * Delete every sandbox not belonging to a surviving thread, returning how many
 * were removed. For startup: a crash, or a thread deleted while the app was
 * closed, would otherwise leave one behind.
 */
export async function threadWorkspaceSweep(
  dataFolder: string,
  keep: string[]
): Promise<number> {
  return await invoke('plugin:agent-tools|thread_workspace_sweep', {
    dataFolder,
    keep,
  })
}

/** Memory note names (stems), sorted. */
export async function memoryList(dataFolder: string): Promise<string[]> {
  return await invoke('plugin:agent-tools|memory_list', { dataFolder })
}

export async function memoryRead(
  dataFolder: string,
  name: string
): Promise<string> {
  return await invoke('plugin:agent-tools|memory_read', {
    dataFolder,
    name,
  })
}

export async function memoryWrite(
  dataFolder: string,
  name: string,
  content: string
): Promise<void> {
  return await invoke('plugin:agent-tools|memory_write', {
    dataFolder,
    name,
    content,
  })
}

/**
 * Name + summary + mtime for every memory note, name-sorted. The recall
 * surface: prompt injections list notes from this without reading each body.
 */
export async function memoryCatalog(
  dataFolder: string
): Promise<MemoryCatalogEntry[]> {
  return await invoke('plugin:agent-tools|memory_catalog', {
    dataFolder,
  })
}

/** Delete a memory note. Idempotent: a missing note resolves successfully. */
export async function memoryDelete(
  dataFolder: string,
  name: string
): Promise<void> {
  return await invoke('plugin:agent-tools|memory_delete', {
    dataFolder,
    name,
  })
}

/**
 * Copy a file the user attached to a chat into the folder its shell works in,
 * and return the path of the copy.
 */
export async function copyToWorkspace(
  dataFolder: string,
  threadId: string,
  source: string
): Promise<string> {
  return await invoke('plugin:agent-tools|copy_to_workspace', {
    dataFolder,
    threadId,
    source,
  })
}

/**
 * How a chat's shell is started and talked to: the form in Settings > Shell. Every
 * field may contain macros such as `$(RNG)`, see `terminal.rs`.
 */
export type Terminal = {
  /** A program: its name, if Windows finds it by that, or its full path. */
  shell: string
  /** The rest of its command line. */
  parameters: string
  /** What it reads once, when it has started. */
  initialize: string
  /**
   * Whether a command is written to the file `$(COMMANDFILE)$(COMMANDEXT)`, instead of
   * being sent between the next two.
   */
  writeToFile: boolean
  /** `$(COMMANDEXT)`: what the name of that file ends with. */
  commandExt: string
  /** How the lines end in all that the shell reads. */
  lineEnd: LineEnd
  /** What it reads before each command. */
  prefix: string
  /** And after it. */
  postfix: string
  /** Where the output ends. Without one, a shell takes one command and ends with it. */
  terminator: string
  /** What is done to stop a command. */
  breakEvent: BreakEvent
  /** For `keys`: one `KEY_EVENT_RECORD` a line, such as `bKeyDown=1 UnicodeChar=0x03`. */
  breakKeys: string
  /** What `$(TERMINATERESPONSE)` contains once a command was stopped with Ctrl+C. */
  interrupt: string
  /** What the model is told about writing commands for this shell. */
  instructions: string
}

export type LineEnd = 'lf' | 'crlf' | 'cr'

/** Windows tells the programs, of Ctrl+C or of Ctrl+Break, or they get some keys. */
export type BreakEvent = 'ctrl-c' | 'ctrl-break' | 'keys'

/** What the user allows the shells of a chat. With 0, there is no limit. */
export type ShellLimits = {
  /** How many a conversation may have open at the same time. */
  mostShells: number
  /** For a shell that stays: until it is ready for the first command. */
  startSeconds: number
  /** For what the shell prints after the Terminator, such as a prompt. Without a wait if 0. */
  terminatorMilliseconds: number
  /** For the rest of the output, once the shell itself has ended. Without a wait if 0. */
  endMilliseconds: number
  /** For a command, unless the model asks for another time. It goes on after that. */
  waitSeconds: number
  /** Of longer output, the model gets the end, and the path of a file with all of it. */
  outputKilobytes: number
  outputLines: number
}

/**
 * Function schemas for every built-in tool, which state the `limits`. Callers pick
 * which subset to advertise; the schemas are never re-typed in TypeScript.
 */
export async function toolSchemas(
  terminal?: Terminal,
  limits?: ShellLimits
): Promise<ToolSchema[]> {
  return await invoke('plugin:agent-tools|tool_schemas', { terminal, limits })
}

/** What comes out of the settings of the shell. */
export type ShellCheck = {
  /** Where the program is, if it was found. */
  path: string | null
  /** Whether it can start inside the AppContainer. */
  runsInContainer: boolean
  /** What is wrong with `breakKeys`, if they are used. */
  breakProblem: string | null
  /** The settings with all macros replaced. */
  evaluated: Terminal
  /** The macros that are Jan's own, with an example of what they stand for. */
  macros: [name: string, value: string][]
}

export async function checkShell(
  dataFolder: string,
  terminal: Terminal
): Promise<ShellCheck> {
  return await invoke('plugin:agent-tools|check_shell', { dataFolder, terminal })
}

/** Which OS sandbox, if any, can confine a shell on this machine. */
export type SandboxStatus = {
  /** `bubblewrap`, `seatbelt`, `appcontainer`, or `none`. */
  backend: string
  enforces: boolean
}

/**
 * Report the sandbox backend. Callers should advertise the shell to a model only
 * when this reports `enforces`: without a backend every call is refused, and
 * offering a tool that cannot run wastes a turn and reads as a bug.
 */
export async function sandboxStatus(): Promise<SandboxStatus> {
  return await invoke('plugin:agent-tools|sandbox_status')
}

/**
 * Execute one of the tools chats have in `threadId`'s
 * sandbox, which is created on demand.
 *
 * In the mode `appcontainer`, a command runs only under an enforcing OS sandbox; see
 * `sandboxStatus`. `allowNetwork` lets it reach the internet from in there, and
 * `allowLocalNetwork` the user's own network and servers on this computer.
 * `allowGit` lets Git work there. They default to off, so omitting them is the safe
 * choice.
 *
 * `omitCr: false` leaves the carriage returns in the output. Otherwise they overwrite
 * the line, as in a terminal, and are gone.
 */
export async function executeTool(
  dataFolder: string,
  threadId: string,
  name: string,
  args: Record<string, unknown>,
  settings: {
    shellMode?: ShellMode
    allowNetwork?: boolean
    allowLocalNetwork?: boolean
    allowGit?: boolean
    /** The environment variables of the app it gets, `*` for all; the usual ones if omitted. */
    variables?: string[]
    terminal?: Terminal
    omitCr?: boolean
    limits?: ShellLimits
  } = {}
): Promise<ToolResult> {
  return await invoke('plugin:agent-tools|execute_tool', {
    dataFolder,
    threadId,
    name,
    args,
    ...settings,
  })
}

/**
 * Whether Windows lets commands with `allowLocalNetwork` connect to servers on this
 * computer.
 */
export async function isLocalhostAllowed(): Promise<boolean> {
  return await invoke('plugin:agent-tools|is_localhost_allowed')
}

/**
 * Have Windows allow it, for good, which brings up a UAC prompt unless it already does.
 * Returns whether it does now.
 */
export async function allowLocalhost(): Promise<boolean> {
  return await invoke('plugin:agent-tools|allow_localhost')
}

/** Whether Windows lets commands with `allowGit` use what Git needs. */
export async function isGitAllowed(): Promise<boolean> {
  return await invoke('plugin:agent-tools|is_git_allowed')
}

/** Have Windows allow it, now and at every start. As `allowLocalhost`. */
export async function allowGit(): Promise<boolean> {
  return await invoke('plugin:agent-tools|allow_git')
}

/**
 * Kill every shell this session started, running or backgrounded, and stop the
 * tools of MCP servers that run for it. The model hears of neither. Driven
 * by the Stop button: aborting the JS run only discards a tool result, so a
 * long or backgrounded shell would otherwise keep executing on the host.
 */
export async function cancelThreadShell(threadId: string): Promise<void> {
  await invoke('plugin:agent-tools|cancel_thread_shell', { threadId })
}

/**
 * End the shells of a chat, or those of all chats without an id, with the commands
 * they are at. The next shell brings up the UAC prompt again if it is to have more
 * rights than Jan.
 */
export async function closeShell(threadId?: string): Promise<void> {
  await invoke('plugin:agent-tools|close_shell', { threadId })
}

/** A call that goes on although the model no longer waits for it. */
export interface RunningCall {
  id: number
  /** The command, or the name of the tool. */
  what: string
  seconds: number
}

/** Those of a chat. */
export async function runningCalls(threadId: string): Promise<RunningCall[]> {
  return await invoke('plugin:agent-tools|running_calls', { threadId })
}

/** Stop one, a command as with Ctrl+C. The model is told of its end as of any other. */
export async function stopCall(threadId: string, id: number): Promise<void> {
  await invoke('plugin:agent-tools|stop_call', { threadId, id })
}

/** A call that has ended without the model waiting for it, for which this is news. */
export interface CallReport extends RunningCall {
  failed: boolean
  /** What the model has yet to be told of it. */
  text: string
}

/** Comes with the id of the chat whenever {@link takeCallReports} has something new. */
export const CALL_ENDED_EVENT = 'agent-call-ended'

/** What is new for the model of a chat. Each is returned only once. */
export async function takeCallReports(threadId: string): Promise<CallReport[]> {
  return await invoke('plugin:agent-tools|take_call_reports', { threadId })
}
