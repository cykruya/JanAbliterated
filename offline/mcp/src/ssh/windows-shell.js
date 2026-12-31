// PowerShell for the shell of a background job, and for what has no program of ours there.
import { FOLDER, PIPE } from "./terminal.js";

export const powershell = (script) => `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
/** Such a mark as PowerShell has it. */
const marked = (mark) => `(${mark.replace(/\u0001(\w+)\u0001/, "[char]1 + '$1' + [char]1").replace("[char]1 +", "[string][char]1 +")})`;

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
export const START = `${ASCII}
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

/** Has $windows call the one function of Windows that .NET does not have. */
export const REFLECTION = `$module = [AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('JanSsh'), 'Run').DefineDynamicModule('JanSsh').DefineType('JanSsh', 'Public')
$module.DefinePInvokeMethod('SetConsoleCtrlHandler', 'kernel32.dll', 'Public,Static,PinvokeImpl', 'Standard', [bool], [Type[]]@([IntPtr], [bool]), 'Winapi', 'Unicode').SetImplementationFlags('PreserveSig')
$windows = $module.CreateType()`;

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
