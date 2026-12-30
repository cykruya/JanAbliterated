// The shell on a computer with Windows. PowerShell, which every one of them has, starts it
// there and stays beside it: the SSH server has no way to press Ctrl+C, and the shell gets
// an input that is not the server's, of which more than one process would read. What the
// shell prints does not pass through PowerShell; that is the server's own output. Both are
// at the same console, which has a hidden window.
import { Remote } from "./remote.js";
import { limits } from "./settings.js";
import { FOLDER, PIPE } from "./terminal.js";
import { endTree } from "./windows-processes.js";

const base64 = (text) => Buffer.from(text).toString("base64");
export const powershell = (script) => `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
/** Such a mark as PowerShell has it. */
const marked = (mark) => `(${mark.replace(/\u0001(\w+)\u0001/, "[char]1 + '$1' + [char]1").replace("[char]1 +", "[string][char]1 +")})`;
const quoted = (text) => `'${text.replace(/['\u2018-\u201b]/g, "$&$&")}'`;

/** The path of a folder in ASCII, if Windows has a short name of that kind: not every shell can read all characters. */
export const ASCII = `
function jan_ascii($folder) {
  if ($folder -match '[^\\x00-\\x7f]') {
    try {
      $short = (New-Object -ComObject Scripting.FileSystemObject).GetFolder($folder).ShortPath
      if ($short -and $short -notmatch '[^\\x00-\\x7f]') { return $short }
    } catch { }
  }
  $folder
}
`;

/**
 * Finds the program `$name` where Windows looks for it, first where it comes with Windows,
 * and starts it with the arguments `$line` in the folder `$cwd`, at the console this is at
 * or, unless `$here`, at one of its own. Gives the process and what to write its input to.
 * PSModulePath goes, as another PowerShell has other modules.
 */
const START = `${ASCII}
function jan_start($name, $line, $cwd, $here) {
  $files = if ($name -match '[\\\\/]') { @($name, "$name.exe") } else {
    $exe = ($name -replace '\\.exe$', '') + '.exe'
    @("$([Environment]::SystemDirectory)\\WindowsPowerShell\\v1.0", [Environment]::SystemDirectory) + $env:PATH.Split(';') + "$env:ProgramFiles\\PowerShell\\7" | Where-Object { $_ } | ForEach-Object { $_.Trim('"').TrimEnd('\\') + '\\' + $exe }
  }
  $file = $files | Where-Object { [IO.Path]::IsPathRooted($_) -and [IO.File]::Exists($_) } | Select-Object -First 1
  if (-not $file) { throw "The shell the user has set for SSH, $name, is not on that computer." }
  $pipe = $null
  $mark = ${marked(PIPE)}
  if ($line.Contains($mark)) {
    $pipe = [IO.Pipes.AnonymousPipeServerStream]::new('Out', 'Inheritable')
    $line = $line.Replace($mark, $pipe.GetClientHandleAsString())
  }
  $start = [Diagnostics.ProcessStartInfo]::new($file, $line)
  $start.WorkingDirectory = $cwd
  $start.UseShellExecute = $false
  $start.CreateNoWindow = -not $here
  $start.RedirectStandardInput = $true
  $start.EnvironmentVariables.Remove('PSModulePath')
  # Otherwise, .NET begins the input with a byte order mark if the console has UTF-8.
  try { if ([Console]::InputEncoding.GetPreamble().Length) { [Console]::InputEncoding = [Text.UTF8Encoding]::new($false) } } catch { }
  $shell = [Diagnostics.Process]::Start($start)
  $to = if ($pipe) { $shell.StandardInput.Close(); $pipe.DisposeLocalCopyOfClientHandle(); $pipe }
  else { [IO.FileStream]::new($shell.StandardInput.BaseStream.SafeFileHandle, [IO.FileAccess]::Write, 1) }
  $shell
  $to
}
`;

/**
 * Gives this a console with a hidden window. Git Bash takes only one with a window for a
 * terminal, and does not notice Ctrl+C without that. `jan_press` presses it there. What that
 * does depends on the console, as with a real keyboard: as a rule, Windows tells all programs
 * there. A program that wants to deal with the keys itself, as Git Bash does, turns that off,
 * and gets the key instead.
 */
const CONSOLE = `
$null = $windows::FreeConsole()
$null = $windows::AllocConsole()
$null = $windows::ShowWindow($windows::GetConsoleWindow(), 0)
$keyboard = $windows::CreateFile('CONIN$', 0xC0000000L, 3, [IntPtr]::Zero, 3, 0, [IntPtr]::Zero)
function jan_press {
  $mode = 0
  $null = $windows::GetConsoleMode($keyboard, [ref]$mode)
  if ($mode -band 1) { $null = $windows::GenerateConsoleCtrlEvent(0, 0); return }
  # Down and up: the kind of event, whether it is down, how often, C with its place on the keyboard, the character, and Ctrl.
  $keys = foreach ($down in 1, 0) { 1, 0, 0, 0; $down, 0, 0, 0; 1, 0; 0x43, 0; 0x2E, 0; 3, 0; 8, 0, 0, 0 }
  $written = 0
  $null = $windows::WriteConsoleInput($keyboard, [byte[]]$keys, 2, [ref]$written)
}
`;

/** Reads the rest from the input of the SSH server. That hangs after some kilobytes unless it is read the way it was made for, overlapped. */
const LOADER = `$ProgressPreference = 'SilentlyContinue'
$raw = $in = [Console]::OpenStandardInput()
try { $in = [IO.Pipes.NamedPipeClientStream]::new([IO.Pipes.PipeDirection]::In, $true, $true, [Microsoft.Win32.SafeHandles.SafePipeHandle]::new($raw.GetType().GetField('_handle', 'NonPublic,Instance').GetValue($raw).DangerousGetHandle(), $false)) } catch { }
$in = [IO.StreamReader]::new($in)
. ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($in.ReadLine()))))`;

/**
 * Takes a line for everything it is to do: \`s\` starts the shell, \`i\` is input for it and
 * \`e\` the end of that, \`f\` writes a file and \`d\` deletes one, \`c\` presses Ctrl+C after
 * writing to a file, \`k\` kills all of it. When there are no more lines, the connection is gone.
 */
const bridge = (token) => `$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
$module = [AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('JanSsh'), 'Run').DefineDynamicModule('JanSsh').DefineType('JanSsh', 'Public')
$number = [int].MakeByRefType()
foreach ($function in @('GetStdHandle', [IntPtr], @([int])), @('SetStdHandle', [bool], @([int], [IntPtr])), @('SetHandleInformation', [bool], @([IntPtr], [int], [int])),
  @('SetConsoleCtrlHandler', [bool], @([IntPtr], [bool])), @('GenerateConsoleCtrlEvent', [bool], @([int], [int])), @('FreeConsole', [bool], @()), @('AllocConsole', [bool], @()),
  @('GetConsoleWindow', [IntPtr], @()), @('ShowWindow', [bool], @([IntPtr], [int]), 'user32.dll'), @('CreateFile', [IntPtr], @([string], [uint32], [int], [IntPtr], [int], [int], [IntPtr])),
  @('GetConsoleMode', [bool], @([IntPtr], $number)), @('WriteConsoleInput', [bool], @([IntPtr], [byte[]], [int], $number))) {
  $module.DefinePInvokeMethod($function[0], "$(if ($function[3]) { $function[3] } else { 'kernel32.dll' })", 'Public,Static,PinvokeImpl', 'Standard', $function[1], [Type[]]$function[2], 'Winapi', 'Unicode').SetImplementationFlags('PreserveSig')
}
$windows = $module.CreateType()
$tell = [IO.StreamWriter]::new([Console]::OpenStandardError(), $utf8)
$tell.AutoFlush = $true
function say($text) { $tell.Write("${token} $text\`n") }
# The shell prints errors to its output, and gets nothing of what this reads and says.
$null = foreach ($which in -10, -12) { $windows::SetHandleInformation($windows::GetStdHandle($which), 1, 0) }
$output = $windows::GetStdHandle(-11)
${CONSOLE}
$null = foreach ($which in -11, -12) { $windows::SetStdHandle($which, $output) }
# Whatever starts this may ignore Ctrl+C, and that is inherited.
$null = $windows::SetConsoleCtrlHandler([IntPtr]::Zero, $false)
${START}
function text($part) { $utf8.GetString([Convert]::FromBase64String($part)) }
function handle($task) { [IAsyncResult].GetProperty('AsyncWaitHandle').GetValue($task, $null) }
$folder = [IO.Path]::Combine([IO.Path]::GetTempPath(), 'jan-ssh-${token}')
$null = [IO.Directory]::CreateDirectory($folder)
$shell = $to = $writing = $null
$exited = [Threading.ManualResetEvent]::new($false)
$input_left = [Collections.Generic.Queue[byte[]]]::new()
$ends = $kill = $false
say "hello $([Convert]::ToBase64String($utf8.GetBytes((jan_ascii $folder))))"
$reading = $in.ReadLineAsync()
while ($true) {
  if ($writing -and $writing.IsCompleted) { $writing = $null }
  if ($to -and -not $writing) {
    if ($input_left.Count) { $bytes = $input_left.Dequeue(); $writing = $to.WriteAsync($bytes, 0, $bytes.Length) }
    elseif ($ends) { $to.Dispose(); $to = $null }
  }
  $waits = @($exited, (handle $reading))
  if ($writing) { $waits += handle $writing }
  $null = [Threading.WaitHandle]::WaitAny([Threading.WaitHandle[]]$waits)
  if ($shell -and $shell.HasExited) { break }
  if (-not $reading.IsCompleted) { continue }
  $line = if (-not $reading.IsFaulted) { $reading.Result }
  if ($null -eq $line) { break }
  $reading = $in.ReadLineAsync()
  $what, $first, $second, $third = $line.Split(' ')
  try {
    switch -CaseSensitive ($what) {
      's' {
        try {
          $shell, $to = jan_start (text $first) (text $second) (text $third) $true
          # Ctrl+C is not for this. What has been started meanwhile does not inherit that.
          $null = $windows::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
          $exited.SafeWaitHandle = [Microsoft.Win32.SafeHandles.SafeWaitHandle]::new($shell.Handle, $false)
          say 'ready'
        } catch { say "ready $($_.Exception.GetBaseException().Message -replace '\\s+', ' ')" }
      }
      'i' { $input_left.Enqueue([Convert]::FromBase64String($first)) }
      'e' { $ends = $true }
      'f' { [IO.File]::WriteAllText("$folder\\$first", (text $second), $utf8) }
      'd' { [IO.File]::Delete("$folder\\$first") }
      'c' {
        if ($first) {
          $file = [IO.FileStream]::new("$folder\\$first", 'Open', 'Write', 'ReadWrite, Delete')
          $bytes = [Convert]::FromBase64String($second)
          $file.Write($bytes, 0, $bytes.Length)
          $file.Dispose()
        }
        jan_press
      }
      'k' { $kill = $true }
    }
  } catch { }
  if ($kill) { break }
}
if ($shell) {
  if (-not $shell.HasExited) {
    try { if ($to) { $to.Dispose() } } catch { }
    if ($kill -or -not $shell.WaitForExit(1500)) {
      $id = $shell.Id
      ${endTree("$id")}
      $null = $shell.WaitForExit(1500)
    }
  }
  say $(if ($shell.HasExited) { "exit $($shell.ExitCode)" } else { 'exit' })
}
try { [IO.Directory]::Delete($folder, $true) } catch { }
[Environment]::Exit(0)
`;

class OnWindows extends Remote {
  async open() {
    super.open(powershell(LOADER));
    this.say(base64(bridge(this.token)));
    this.files = Buffer.from(await this.heard("hello"), "base64").toString();
    return this;
  }

  say(...words) {
    this.channel.send((to) => (to.write(`${words.join(" ")}\n`), to));
  }

  async start({ program, parameters, folder }) {
    if (!program) throw new Error("No shell is set under Settings > MCP Servers > ssh.");
    this.say("s", base64(program), base64(parameters), base64(folder));
    const failed = await this.heard("ready");
    if (failed) throw new Error(failed);
  }

  write({ lines, files }) {
    for (const { name, text } of files) this.say("f", name, base64(text));
    this.say("i", base64(lines));
  }

  remove(files) {
    for (const { name } of files) this.say("d", name);
  }

  endInput() {
    this.say("e");
  }

  interrupt(answer) {
    this.say(...(answer ? ["c", answer.name, base64(answer.text)] : ["c"]));
  }

  leave() {
    this.channel.send((to) => (to.end(), to));
  }

  async kill() {
    this.say("k");
    await this.close();
  }
}

export const openOnWindows = (conn) => new OnWindows(conn).open();

/** PowerShell that runs the shell of a job with all it is to read, in the folder $cwd, with $folder for its files, and sets $code. */
export const runOnWindows = ({ program, parameters, lines, files }, expression) => `
${START}
${files.map(({ name, text }) => `[IO.File]::WriteAllText("$folder\\${name}", ${expression(text)}, $utf8)`).join("\n")}
$__jan_input = $utf8.GetBytes((${expression(lines)}).Replace(${marked(FOLDER)}, (jan_ascii $folder)))
$__jan_shell, $__jan_to = jan_start (${expression(program)}) (${expression(parameters)}) $cwd
# It may end without having read all of it.
try { $__jan_to.Write($__jan_input, 0, $__jan_input.Length) } catch {}
try { $__jan_to.Dispose() } catch {}
$__jan_shell.WaitForExit()
$code = $__jan_shell.ExitCode
`;

export async function environmentOnWindows(conn, names) {
  const script = `$ProgressPreference = 'SilentlyContinue'; [Console]::Out.Write((@(${names.map(quoted).join(", ")}) | ForEach-Object { [BitConverter]::ToString([Text.Encoding]::UTF8.GetBytes([string][Environment]::GetEnvironmentVariable($_))) }) -join ',')`;
  const { stdout } = await conn.client.run(powershell(script), { timeoutSeconds: limits.whileConnecting(20) });
  const values = stdout.toString().trim().split(",");
  return Object.fromEntries(names.map((name, n) => [name, Buffer.from((values[n] || "").replace(/-/g, ""), "hex").toString()]));
}
