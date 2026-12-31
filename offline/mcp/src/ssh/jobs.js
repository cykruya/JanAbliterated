// The commands of background jobs: in the same shell as any other, set in the same form, but
// each in one of its own, which has everything to read in a file and ends with that.
import { shellQuote } from "ssh-remote-mcp/dist/config/target.js";
import { environmentOf } from "./remote-shell.js";
import { ofJob } from "./session.js";
import { FOLDER, formFor, PIPE, Terminal, variables } from "./terminal.js";
import { runOnWindows } from "./windows-shell.js";

/** What the shell of a job reads, by its record: once to begin with, and once for the command. */
const texts = new WeakMap();

/** How to run `command` in the folder `cwd` of the computer of the connection. */
export async function jobFor(conn, command, cwd) {
  const { platform } = conn.environment;
  if (conn.adapter.hasPowerShell === false) throw new Error("Not started: a background job needs PowerShell on a computer with Windows, and that one has none. Use ssh_exec. It does not have to be waited for, either.");
  const form = formFor(platform);
  const terminal = new Terminal(form, platform, { environment: await environmentOf(conn, variables(form)), folder: cwd });
  // First without the command, so that the greeting of the shell can be told from what the command prints.
  const read = terminal.stays ? [terminal.text(true), terminal.text(false, command)] : [terminal.text(true, command)];
  const lines = read.map((text) => text.lines).join("");
  const files = [].concat(...read.map((text) => text.files));
  const { program, parameters } = terminal.program();
  const missing = `The shell the user has set for SSH, ${program}, is not on that computer.`;
  const from = parameters.includes(PIPE) ? '3<"$dir/input" </dev/null' : '<"$dir/input"';
  return {
    remember: (record) => {
      if (terminal.stays) texts.set(record, read);
    },
    filesOnUnix: [`printf %s ${shellQuote(lines)} | sed "s|${FOLDER}|$dir|g" > "$dir/input"`, ...files.map(({ name, text }) => `printf %s ${shellQuote(text)} > "$dir/"${shellQuote(name)}`)].join("\n"),
    onUnix: `command -v ${shellQuote(program)} >/dev/null || { printf '%s\\n' ${shellQuote(missing)}; exit 127; }; ${shellQuote(program)} ${parameters.split(PIPE).join("3").replace(/\s*\r?\n\s*/g, " ")} ${from}`,
    onWindows: (expression) => runOnWindows({ program, parameters, lines, files }, expression),
  };
}

/**
 * The state of a job, with what its command has printed as `shown`. The exit code is that of
 * the shell, which is none of the command's if the shell has come to the end of that; the
 * output says then what there is to say.
 */
export function logOf(record, state, shown) {
  const read = texts.get(record);
  if (!read) return { ...state, output: shown(state.output) };
  const { text, isOver } = ofJob(state.output, read);
  if (isOver) read.isOver = true;
  const { exitCode, ...rest } = state;
  return { ...(read.isOver ? rest : state), output: shown(text) };
}
