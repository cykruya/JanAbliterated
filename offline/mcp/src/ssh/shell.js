// The shell the user has set for the other computer, SSH_REMOTE_MCP_SHELL. It
// is started with nothing of the command and reads it from its standard input,
// so any program will do that runs what it reads there, and nothing is escaped.
// As in Jan's own shell: src-tauri/plugins/tauri-plugin-agent-tools/src/tools/
// proc.rs says why each is started as it is.
//
// The command does not come from the SSH server's standard input: that of
// Windows hangs once a few kilobytes have gone through it. PowerShell, which
// ssh-remote-mcp runs there for everything, hands it on.
import { shellQuote } from "ssh-remote-mcp/dist/config/target.js";

const name = () => (process.env.SSH_REMOTE_MCP_SHELL || "").trim().replace(/^"(.*)"$/, "$1").trim() || "powershell.exe";
const stem = (program) => program.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, "");

const KINDS = { powershell: "powershell", pwsh: "powershell", cmd: "cmd", bash: "posix", sh: "posix", zsh: "posix", dash: "posix", ash: "posix", ksh: "posix", mksh: "posix" };
const kindOf = (program) => (Object.prototype.hasOwnProperty.call(KINDS, stem(program)) ? KINDS[stem(program)] : "other");

const POWERSHELL_READER = ". ([ScriptBlock]::Create([IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false)).ReadToEnd()))";
const CMD_READER =
  'set "JAN_SCRIPT=!TEMP!\\jan-!RANDOM!!RANDOM!.cmd" & "!SystemRoot!\\System32\\chcp.com" 65001 >"!JAN_SCRIPT!" & "!SystemRoot!\\System32\\findstr.exe" "^" >"!JAN_SCRIPT!" & "!ComSpec!" /D /Q /S /C ""!JAN_SCRIPT!"" & set JAN_EXIT=!ERRORLEVEL!& del "!JAN_SCRIPT!" & exit !JAN_EXIT!';

const powerShellInput = (command) => `$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$global:LASTEXITCODE = $null
$JanExit = $null
function jan_cmd {
${command}
$script:JanExit = if ($?) { 0 } elseif ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }
}
jan_cmd
if ($null -eq $JanExit) { $JanExit = if ($LASTEXITCODE) { $LASTEXITCODE } else { 0 } }
$host.SetShouldExit($JanExit)
`;

/** What the shell reads to run `command`. */
function input(program, command) {
  switch (kindOf(program)) {
    case "powershell":
      return powerShellInput(command);
    case "cmd":
      return command.replace(/\r?\n/g, "\n").replace(/\n?$/, "\n").replace(/\n/g, "\r\n");
    case "posix":
      return `{ :; ${command}\n\n} </dev/null\n`;
    default:
      return `${command}\n`;
  }
}

/** The arguments the shell is started with, as Windows has them. */
const windowsArguments = (program) =>
  ({
    powershell: `-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -InputFormat None -Command "${POWERSHELL_READER}"`,
    cmd: `/D /Q /V:ON /S /C "${CMD_READER}"`,
  })[kindOf(program)] || "";

const quoted = (text) => `'${text.replace(/['\u2018-\u201b]/g, "$&$&")}'`;

/**
 * PowerShell that runs `command` in the user's shell, in the folder $cwd, with
 * its own standard output and error, and sets $code. `expression` gives a text
 * as PowerShell source. PSModulePath goes, as another PowerShell has other
 * modules, and the shell may end without having read its input.
 */
export function onWindows(command, expression, { cwd, code }) {
  const program = name();
  return `
$__jan_name = [Environment]::ExpandEnvironmentVariables(${expression(program)})
$__jan_files = if ($__jan_name -match '[\\\\/]') { @($__jan_name, "$__jan_name.exe") } else {
  $__jan_exe = ($__jan_name -replace '\\.exe$', '') + '.exe'
  @("$([Environment]::SystemDirectory)\\WindowsPowerShell\\v1.0", [Environment]::SystemDirectory) + $env:PATH.Split(';') + "$env:ProgramFiles\\PowerShell\\7" | Where-Object { $_ } | ForEach-Object { $_.Trim('"').TrimEnd('\\') + '\\' + $__jan_exe }
}
$__jan_file = $__jan_files | Where-Object { [IO.Path]::IsPathRooted($_) -and [IO.File]::Exists($_) } | Select-Object -First 1
if (-not $__jan_file) { throw "The shell the user has set for SSH, $__jan_name, is not on that computer." }
$__jan_start = New-Object Diagnostics.ProcessStartInfo $__jan_file, ${quoted(windowsArguments(program))}
$__jan_start.WorkingDirectory = ${cwd}
$__jan_start.UseShellExecute = $false
$__jan_start.RedirectStandardInput = $true
$__jan_start.EnvironmentVariables.Remove('PSModulePath')
$__jan_input = [Text.Encoding]::UTF8.GetBytes(${expression(input(program, command))})
$__jan_shell = [Diagnostics.Process]::Start($__jan_start)
try { $__jan_shell.StandardInput.BaseStream.Write($__jan_input, 0, $__jan_input.Length) } catch {}
try { $__jan_shell.StandardInput.Close() } catch {}
$__jan_shell.WaitForExit()
${code} = $__jan_shell.ExitCode
`;
}

/**
 * The shell on a computer without Windows. What only Windows has is not looked
 * for there: such a computer has `login`, the login shell of the account.
 */
const unixProgram = (login) => (/\\|\.exe$|^(powershell|cmd)$/i.test(name()) ? login : name());

/** The same for a Unix shell: a command that runs `command` in the user's. */
export function onUnix(command, login) {
  const program = unixProgram(login);
  const start = kindOf(program) === "powershell" ? `-NoLogo -NoProfile -NonInteractive -Command ${shellQuote(POWERSHELL_READER)}` : "";
  const missing = shellQuote(`The shell the user has set for SSH, ${program}, is not on that computer.`);
  return `command -v ${shellQuote(program)} >/dev/null || { printf '%s\\n' ${missing} >&2; exit 127; }; printf %s ${shellQuote(input(program, command))} | ${shellQuote(program)} ${start}`;
}

/** What to call the shell where the model reads of it. */
export const shellOn = (platform, login) => (platform === "windows" ? name() : unixProgram(login));

/** What the model is told of it before it writes a command. */
export function syntax() {
  const program = name();
  const windows = {
    powershell:
      stem(program) === "powershell"
        ? "runs in Windows PowerShell 5.1: write PowerShell syntax. It has no `&&`, `||`, `??` or `? :`; to go on only after success, use `if ($?) { ... }`"
        : "runs in PowerShell 7: write PowerShell syntax",
    cmd: "runs in cmd.exe, as a batch file: write batch syntax, with `%%i` in `for`",
    posix: `runs in \`${program}\`: write the syntax of that shell, with forward slashes in paths`,
    other: `goes to the standard input of \`${program}\`: write what that program reads there`,
  }[kindOf(program)];
  const others = /\\|\.exe$|^(powershell|cmd)$/i.test(program) ? "On any other computer, it runs in the login shell" : `On any other computer, it runs in \`${program}\``;
  return `On a Windows computer the command ${windows}. ${others}.`;
}
