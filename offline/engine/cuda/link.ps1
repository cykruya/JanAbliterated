# Links the objects of all shards into ggml-cuda.dll.
param(
  [Parameter(Mandatory)][string]$Build,
  [Parameter(Mandatory)][string]$Objects,
  [Parameter(Mandatory)][string]$Out
)
$ErrorActionPreference = 'Stop'
$want = @(ninja -C $Build -t targets all | ForEach-Object {
    if ($_ -match '([^/\\]+\.cu\.obj):') { $Matches[1] }
  } | Sort-Object -Unique)
$have = @(Get-ChildItem $Objects -Recurse -Filter *.obj)
$missing = @($want | Where-Object { $have.Name -notcontains $_ })
if ($missing) { throw "missing CUDA objects: $($missing -join ', ')" }
if ($have.Count -ne $want.Count) { throw "$($have.Count) objects for $($want.Count) translation units" }

ninja -C $Build ggml-base
if ($LASTEXITCODE -ne 0) { throw 'ggml-base failed' }
$ggmlBase = (Get-ChildItem $Build -Recurse -Filter ggml-base.lib | Select-Object -First 1).FullName
$lib = "$env:CUDA_PATH\lib\x64"
New-Item -ItemType Directory -Force $Out | Out-Null
$dll = Join-Path (Resolve-Path $Out) 'ggml-cuda.dll'
$rsp = Join-Path $env:RUNNER_TEMP 'ggml-cuda.rsp'
@('/NOLOGO', '/DLL', '/MACHINE:X64', '/INCREMENTAL:NO', '/OPT:REF', '/OPT:ICF', "/OUT:`"$dll`"") +
  ($have | ForEach-Object { "`"$($_.FullName)`"" }) +
  @("`"$ggmlBase`"", "`"$lib\cudart.lib`"", "`"$lib\cublas.lib`"", "`"$lib\cuda.lib`"",
    'kernel32.lib', 'user32.lib', 'advapi32.lib') | Set-Content $rsp -Encoding ascii
link "@$rsp"
if ($LASTEXITCODE -ne 0) { throw 'link failed' }

dumpbin /nologo /dependents $dll
$exports = dumpbin /nologo /exports $dll | Out-String
foreach ($sym in 'ggml_backend_init', 'ggml_backend_cuda_reg') {
  if ($exports -notmatch "\b$sym\b") { throw "ggml-cuda.dll does not export $sym" }
}
# Every architecture asked for must really be in there as native code.
$cfg = Import-PowerShellDataFile "$PSScriptRoot\versions.psd1"
$elf = cuobjdump --list-elf $dll | Out-String
foreach ($a in $cfg.Archs -split ';') {
  $sm = 'sm_' + ($a -replace '-real$', '' -replace 'a$', '')
  if ($elf -notmatch "\b$sm") { throw "no native code for $sm in ggml-cuda.dll" }
}
Write-Host "ggml-cuda.dll: $([math]::Round((Get-Item $dll).Length / 1MB)) MB, native code for $($cfg.Archs)"
