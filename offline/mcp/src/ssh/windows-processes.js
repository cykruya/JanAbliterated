// PowerShell for what ssh-remote-mcp does with processes on a Windows computer,
// which has to work for an ordinary user who comes by network, with Windows
// PowerShell 5.1 and with PowerShell 7.

/** Leaves out the comments: a command line has room for 8191 characters. */
const short = (script) => script.replace(/^ *(#|\/\/|\/\*\*).*\n/gm, "");

/**
 * Starts `program` with `args` for a background job, and sets $proc. In place of
 * Start-Process: Windows' OpenSSH server puts what a command starts into a job
 * object and ends all of it with the command, so such a job lived for a moment.
 */
export const startDetached = (program, args) => short(`
$line = '"' + (Get-Command '${program}' -CommandType Application | Select-Object -First 1).Path + '" ${args.replace(/'/g, "''")}'
$id = 0
$reasons = @()
try {
  Add-Type -Namespace SshRemoteMcp -Name Detached -IgnoreWarnings -MemberDefinition @'
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
struct Startup { public int size; public string reserved, desktop, title; public int x, y, width, height, columns, rows, fill, flags; public short show, reservedSize; public IntPtr reservedBytes, input, output, error; }
[StructLayout(LayoutKind.Sequential)]
struct Created { public IntPtr process, thread; public int processId, threadId; }
[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
static extern bool CreateProcessW(string program, System.Text.StringBuilder line, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory, ref Startup startup, out Created created);
[DllImport("kernel32.dll")]
static extern bool CloseHandle(IntPtr handle);
public static int Start(string line, string directory) {
  Startup startup = new Startup();
  startup.size = Marshal.SizeOf(startup);
  Created created;
  // CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW
  if (!CreateProcessW(null, new System.Text.StringBuilder(line), IntPtr.Zero, IntPtr.Zero, false, 0x09000000, IntPtr.Zero, directory, ref startup, out created)) throw new System.ComponentModel.Win32Exception();
  CloseHandle(created.thread);
  CloseHandle(created.process);
  return created.processId;
}
'@
  $id = [SshRemoteMcp.Detached]::Start($line, $cwd)
} catch { $reasons += $_.Exception.GetBaseException().Message }
if (-not $id) {
  # The server does not let it out. Windows' management service can start it
  # elsewhere, for an administrator.
  try {
    $environment = [string[]]@(Get-ChildItem Env: | ForEach-Object { "$($_.Name)=$($_.Value)" })
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; EnvironmentVariables = $environment }
    $made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $line; CurrentDirectory = $cwd; ProcessStartupInformation = $startup }
    if ($made.ReturnValue) { throw "Win32_Process.Create returned $($made.ReturnValue)" }
    $id = [int]$made.ProcessId
  } catch { $reasons += $_.Exception.GetBaseException().Message }
}
if (-not $id) {
  throw "Not started: this SSH server ends a background job with the command that starts it, and does not let this user start one elsewhere ($($reasons -join '; ')). Use ssh_exec with a longer timeout_seconds."
}
$proc = Get-Process -Id $id`);

/**
 * Ends the process whose id is in `variable` and all it has started, and sets
 * $LASTEXITCODE. In place of taskkill /T, which asks Windows' management service
 * what belongs to it; that answers administrators only, and the rest went on.
 */
export const endTree = (variable) => short(`
try {
  Add-Type -Namespace SshRemoteMcp -Name Processes -IgnoreWarnings -MemberDefinition @'
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
struct Entry { public int size, usage, id; public IntPtr heap; public int module, threads, parent, priority, flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string name; }
[DllImport("kernel32.dll", SetLastError = true)]
static extern IntPtr CreateToolhelp32Snapshot(int what, int process);
[DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
static extern bool Process32FirstW(IntPtr snapshot, ref Entry entry);
[DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
static extern bool Process32NextW(IntPtr snapshot, ref Entry entry);
[DllImport("kernel32.dll")]
static extern bool CloseHandle(IntPtr handle);
/** The ids of all processes, each followed by that of its parent. */
public static int[] List() {
  IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
  if (snapshot == new IntPtr(-1)) throw new System.ComponentModel.Win32Exception();
  System.Collections.Generic.List<int> ids = new System.Collections.Generic.List<int>();
  Entry entry = new Entry();
  entry.size = Marshal.SizeOf(entry);
  for (bool more = Process32FirstW(snapshot, ref entry); more; more = Process32NextW(snapshot, ref entry)) { ids.Add(entry.id); ids.Add(entry.parent); }
  CloseHandle(snapshot);
  return ids.ToArray();
}
'@
  # When each started: a process is no child of one that came later and got the
  # id of its parent.
  # Any of them may end at any moment, and then has no such time any more.
  function started_at($id) { try { [Diagnostics.Process]::GetProcessById($id).StartTime } catch { $null } }
  $since = started_at ${variable}
  $started = @{}
  if ($since) { $started[[int]${variable}] = $since }
  do {
    $before = $started.Count
    $ids = [SshRemoteMcp.Processes]::List()
    for ($i = 0; $i -lt $ids.Length; $i += 2) {
      $id = $ids[$i]; $parent = $ids[$i + 1]
      if ($id -eq $PID -or $started.ContainsKey($id) -or -not $started.ContainsKey($parent)) { continue }
      $since = started_at $id
      if ($since -and $since -ge $started[$parent]) { $started[$id] = $since }
    }
    # Those that are already gone keep their place: they may have started more.
    foreach ($id in @($started.Keys)) {
      $process = Get-Process -Id $id -ErrorAction SilentlyContinue
      if ($process -and (started_at $id) -eq $started[$id]) { Stop-Process -InputObject $process -Force -ErrorAction SilentlyContinue }
    }
  } while ($started.Count -gt $before)
  $left = @($started.Keys | Where-Object { $process = Get-Process -Id $_ -ErrorAction SilentlyContinue; $process -and -not $process.WaitForExit(2000) })
  $global:LASTEXITCODE = [int]($left.Count -gt 0)
} catch {
  & { $ErrorActionPreference = 'SilentlyContinue'; & taskkill.exe /PID ${variable} /T /F 2>&1 | Out-Null }
}`);

/** Reads the runner of a job from its `folder` in the folder for temporary files. */
export const runnerArguments = (folder) =>
  `-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command ". ([ScriptBlock]::Create([IO.File]::ReadAllText((Join-Path ([IO.Path]::GetTempPath()) '${folder}\\runner.ps1'))))"`;

/**
 * What a background job runs: `run`, which starts a program in the folder $cwd
 * and sets $code, with output.log in the job's `folder` as its output. What it
 * starts writes there by itself, so the output is as it would be anywhere else.
 */
export const runner = (folder, cwd, run) => `${short(`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
try { [Console]::InputEncoding = $utf8; [Console]::OutputEncoding = $utf8 } catch {}
$folder = Join-Path ([IO.Path]::GetTempPath()) '${folder}'
$log = Join-Path $folder 'output.log'
$code = 1
try {
  Add-Type -Namespace SshRemoteMcp -Name Log -IgnoreWarnings -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)]
struct Security { public int size; public IntPtr descriptor; public int inherit; }
[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
static extern IntPtr CreateFileW(string name, uint access, uint share, ref Security security, uint how, uint flags, IntPtr template);
[DllImport("kernel32.dll", SetLastError = true)]
static extern bool SetStdHandle(int which, IntPtr handle);
public static void Open(string name) {
  Security security = new Security();
  security.size = Marshal.SizeOf(security);
  security.inherit = 1;
  // FILE_GENERIC_WRITE and FILE_READ_ATTRIBUTES. To append only would do, but
  // Git's bash takes that for a file it may not write to. For all to share, OPEN_ALWAYS.
  IntPtr log = CreateFileW(name, 0x120196, 7, ref security, 4, 128, IntPtr.Zero);
  if (log == new IntPtr(-1) || !SetStdHandle(-11, log) || !SetStdHandle(-12, log)) throw new System.ComponentModel.Win32Exception();
}
'@
  [SshRemoteMcp.Log]::Open($log)
  $cwd = ${cwd}`)}
${run}
} catch {
  $code = 1
  $line = $utf8.GetBytes($_.Exception.GetBaseException().Message + [Environment]::NewLine)
  $stream = New-Object IO.FileStream $log, 'Append', 'Write', 'ReadWrite'
  $stream.Write($line, 0, $line.Length)
  $stream.Dispose()
}
$exit = Join-Path $folder 'exit_code'
if (-not [IO.File]::Exists($exit)) { [IO.File]::WriteAllText($exit, [string]$code, $utf8) }
exit $code
`;
