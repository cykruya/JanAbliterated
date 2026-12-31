# Builds ssh-bridge for Windows into dist\, with Visual Studio 2019 like everything else.
#
# One of 32 bits, as that runs on every Windows with an x86, x64 or ARM processor. It uses no
# C library, and the linker of today does not know Windows 2000 any more, so what the program
# says it needs is put right afterwards.
#
# With -AsBeforeXp, it does without what came with Windows XP even where that is there, for a test, and
# is called ssh-bridge-before-xp.exe.
param([switch]$AsBeforeXp)
$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -products * -version '[16.0,17.0)' -latest -property installationPath
if (-not $vs) { $vs = & $vswhere -products * -latest -property installationPath }
$null = New-Item -ItemType Directory -Force dist
$name = if ($AsBeforeXp) { 'ssh-bridge-before-xp.exe' } else { 'ssh-bridge-windows.exe' }
$exe = "$PWD\dist\$name"
$define = if ($AsBeforeXp) { '/DAS_BEFORE_XP ' }
$compile = 'cl ' + $define + '/nologo /O1 /GS- /arch:IA32 /Zl /W4 /WX /wd4702 /D_WIN32_WINNT=0x0500 /Fo:dist\bridge.obj bridge.c /link /NODEFAULTLIB /ENTRY:start /SUBSYSTEM:CONSOLE,5.01 /OPT:REF /OPT:ICF /MANIFEST:NO /DYNAMICBASE:NO /OUT:dist\' + $name + ' kernel32.lib user32.lib'
# In an environment of its own: that of the caller may be for 64 bits.
$script = "@set VSCMD_ARG_TGT_ARCH=`r`n@set __VSCMD_PREINIT_PATH=`r`n@call `"$vs\VC\Auxiliary\Build\vcvarsall.bat`" x86 10.0.19041.0 -vcvars_ver=14.29 >nul`r`n@$compile`r`n@exit /b %errorlevel%`r`n"
Set-Content -Encoding ascii dist\build.cmd $script
cmd /d /c dist\build.cmd
if ($LASTEXITCODE) { throw 'ssh-bridge does not compile' }
Remove-Item dist\build.cmd, dist\bridge.obj

$bytes = [IO.File]::ReadAllBytes($exe)
$header = [BitConverter]::ToInt32($bytes, 0x3c)
# The versions of Windows, and of what it runs programs with, in the optional header.
foreach ($at in 40, 48) { $bytes[$header + 24 + $at] = 5; $bytes[$header + 24 + $at + 2] = 0 }
[IO.File]::WriteAllBytes($exe, $bytes)

# All of this was in Windows 2000.
$known = 'AllocConsole AssignProcessToJobObject CloseHandle ConnectNamedPipe CreateDirectoryW CreateEventW CreateFileW CreateJobObjectW CreateNamedPipeW CreateProcessW CreateThread CreateToolhelp32Snapshot DeleteFileW DisconnectNamedPipe DuplicateHandle EnterCriticalSection ExitProcess FlushFileBuffers FormatMessageW FreeConsole GenerateConsoleCtrlEvent GetCommandLineW GetConsoleWindow GetCurrentProcess GetCurrentProcessId GetEnvironmentVariableW GetExitCodeProcess GetFileAttributesW GetLastError GetModuleHandleW GetOverlappedResult GetProcAddress GetProcessHeap GetShortPathNameW GetStdHandle GetTempPathW GetTickCount HeapAlloc HeapFree InitializeCriticalSection LeaveCriticalSection MultiByteToWideChar OpenJobObjectW OpenProcess Process32FirstW Process32NextW ReadFile RemoveDirectoryW ResetEvent ResumeThread SearchPathW SetConsoleCtrlHandler SetEnvironmentVariableW SetEvent SetHandleInformation SetInformationJobObject ShowWindow TerminateJobObject TerminateProcess WaitForSingleObject WaitNamedPipeW WideCharToMultiByte WriteConsoleInputW WriteFile lstrcpyW lstrlenW'.Split(' ')
$dumpbin = (Get-ChildItem "$vs\VC\Tools\MSVC\14.29*\bin\Hostx64\x86\dumpbin.exe" | Select-Object -Last 1).FullName
$used = & $dumpbin /nologo /imports $exe | ForEach-Object { if ($_ -match '^\s+[0-9A-F]+ (\w+)$') { $Matches[1] } }
if (-not $used) { throw 'nothing is known of what it uses' }
$new = $used | Where-Object { $known -notcontains $_ }
if ($new) { throw "Windows 2000 does not have $($new -join ', ')" }
'{0}: {1:n0} bytes' -f $exe, $bytes.Length
} finally { Pop-Location }
