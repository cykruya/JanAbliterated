# Enters the Visual Studio 2019 (v142, 14.29) x64 developer environment and
# exports it to the following workflow steps.
#
# A real Visual Studio 2019 installation is preferred. The windows-2022 image
# does not carry one, but its Visual Studio 2022 ships the unmodified 16.11
# toolset side by side (component VC.Tools.142.x86.x64), which vcvarsall
# selects with -vcvars_ver. Both give the same cl 19.29 and v142 CRT.
param([string]$WindowsSdk = '10.0.19041.0')
$ErrorActionPreference = 'Stop'

$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -products * -version '[16.0,17.0)' -latest -property installationPath
if (-not $vs) { $vs = & $vswhere -products * -latest -property installationPath }
if (-not $vs) { throw 'no Visual Studio installation found' }
$vcvars = Join-Path $vs 'VC\Auxiliary\Build\vcvarsall.bat'

$before = @{}
Get-ChildItem env: | ForEach-Object { $before[$_.Name] = $_.Value }
$dump = cmd /c "`"$vcvars`" x64 $WindowsSdk -vcvars_ver=14.29 >nul 2>&1 && set"
if ($LASTEXITCODE -ne 0) { throw "vcvarsall failed for toolset 14.29 / SDK $WindowsSdk in $vs" }

$after = @{}
foreach ($line in $dump) {
  $i = $line.IndexOf('=')
  if ($i -gt 0) { $after[$line.Substring(0, $i)] = $line.Substring($i + 1) }
}
if ($after['VCToolsVersion'] -notlike '14.2*') {
  throw "expected the 14.2x toolset, got '$($after['VCToolsVersion'])'"
}
foreach ($k in $after.Keys) {
  if ($k -eq 'Path') { continue }
  if ($before[$k] -ne $after[$k]) { Add-Content $env:GITHUB_ENV "$k=$($after[$k])" }
}
# Only the directories vcvarsall added, so the job's own PATH entries keep
# their order. GITHUB_PATH prepends, last line first.
$old = $env:Path -split ';'
$new = @($after['Path'] -split ';' | Where-Object { $_ -and ($old -notcontains $_) })
[array]::Reverse($new)
foreach ($d in $new) { Add-Content $env:GITHUB_PATH $d }

# rustc would otherwise be able to pick GNU link.exe out of Git's usr\bin.
$link = Join-Path $after['VCToolsInstallDir'] 'bin\Hostx64\x64\link.exe'
if (-not (Test-Path $link)) { throw "link.exe not found at $link" }
Add-Content $env:GITHUB_ENV "CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER=$link"

Write-Host "Visual Studio: $vs"
Write-Host "Toolset:       $($after['VCToolsVersion'])  (Visual Studio 2019 v142)"
Write-Host "Windows SDK:   $($after['WindowsSDKVersion'])"
