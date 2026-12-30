# Lets the shell in the app container use the two devices Git cannot do without: NUL, and the
# mount point manager, which knows the drive letters. Windows keeps both from app containers.
# Only containers with Jan's own capability get them, see GIT_CAPABILITY in appcontainer.rs.
#
# Windows makes its devices anew at every start, and with them the lists of who may use them.
# So there is a task that adds the capability to these lists whenever Windows starts. It
# contains all it does, as a file of Jan could be in a folder anybody can write to.
#
# Takes an administrator. The installer runs this, and so does the switch in Settings > Shell.
# With JAN_REMOVE in the environment, it undoes everything.
$ErrorActionPreference = 'Stop'
$capability = 'S-1-15-3-1024-80283204-3346201061-216644240-1076885087-2604837438-2274645579-2394827406-1945964077'
$name = 'JanAbliterated Sandbox Devices'
$icacls = "$env:SystemRoot\System32\icacls.exe"

# 0x12019F is reading and writing, 0x1200A9 is reading.
$script = @'
$ErrorActionPreference = 'Stop'
$windows = Add-Type -Namespace Jan -Name Devices -PassThru -MemberDefinition '
  [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr CreateFile(string name, int access, int share, IntPtr security, int how, int flags, IntPtr template);
  [DllImport("advapi32", SetLastError = true)] public static extern bool GetKernelObjectSecurity(IntPtr device, int what, byte[] security, int size, out int needed);
  [DllImport("advapi32", SetLastError = true)] public static extern bool SetKernelObjectSecurity(IntPtr device, int what, byte[] security);'
foreach ($one in @('NUL', 0x12019F), @('MountPointManager', 0x1200A9)) {
  $device = $windows::CreateFile('\\.\' + $one[0], 0x60000, 7, 0, 3, 0, 0)
  $size = 0
  $null = $windows::GetKernelObjectSecurity($device, 4, $null, 0, [ref]$size)
  $bytes = [byte[]]::new($size)
  if (-not $windows::GetKernelObjectSecurity($device, 4, $bytes, $size, [ref]$size)) { throw 'cannot read who may use ' + $one[0] }
  $security = [Security.AccessControl.CommonSecurityDescriptor]::new($false, $false, $bytes, 0)
  $security.DiscretionaryAcl.CHANGE
  $bytes = [byte[]]::new($security.BinaryLength)
  $security.GetBinaryForm($bytes, 0)
  if (-not $windows::SetKernelObjectSecurity($device, 4, $bytes)) { throw 'cannot change who may use ' + $one[0] }
}
'@

# Git also looks at every folder above its own. This is only for what the folder with the
# profiles is itself, not for what is in it. Those below belong to the user: Jan does them.
$profiles = Split-Path $env:PUBLIC

if ($env:JAN_REMOVE) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
  & $icacls $profiles /remove "*$capability" | Out-Null
  & ([ScriptBlock]::Create($script.Replace('CHANGE', "Purge('$capability')")))
  exit 0
}

& $icacls $profiles /grant "*${capability}:(RA,S)" | Out-Null
$script = $script.Replace('CHANGE', "SetAccess('Allow', '$capability', `$one[1], 'None', 'None')")
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument "-NoProfile -NonInteractive -Command `"$($script.Replace('"', '\"'))`""
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
$null = Register-ScheduledTask -TaskName $name -Description 'Lets Git work in the app container of JanAbliterated. Windows forgets this whenever it is shut down.' `
  -Action $action -Trigger (New-ScheduledTaskTrigger -AtStartup) -Settings $settings -User 'S-1-5-18' -RunLevel Highest -Force
Start-ScheduledTask -TaskName $name
# 267009: it runs. 267011: it has not run yet.
for ($i = 0; $i -lt 240; $i++) {
  Start-Sleep -Milliseconds 250
  $result = (Get-ScheduledTaskInfo -TaskName $name).LastTaskResult
  if ($result -notin 267009, 267011) { break }
}
exit [int]($result -ne 0)
