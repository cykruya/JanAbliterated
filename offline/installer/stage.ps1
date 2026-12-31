# Puts together the directory jan.nsi packs, and makes sure it is complete: every
# file the app looks for is there, and every program finds its libraries on a
# computer that has nothing but Windows 10 1809.
#
#   -App        Jan-Desktop.exe and icon.ico
#   -Worker     jan-llama-worker.exe and ggml's DLLs
#   -Cuda       ggml-cuda.dll
#   -CudaLibs   NVIDIA's CUDA 12 runtime
#   -Resources  jan-help.chm, mcp\ and ssh-bridge\
param(
  [Parameter(Mandatory)][string]$App,
  [Parameter(Mandatory)][string]$Worker,
  [Parameter(Mandatory)][string]$Cuda,
  [Parameter(Mandatory)][string]$CudaLibs,
  [Parameter(Mandatory)][string]$Resources,
  [Parameter(Mandatory)][string]$Out
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path "$PSScriptRoot\..\..").Path
$downloads = Import-PowerShellDataFile "$PSScriptRoot\downloads.psd1"

# Downloads an entry of downloads.psd1 to $To: the file, or one member of it.
function Get-Pinned([string]$Name, [string]$To, [string]$Member = $downloads[$Name].Member) {
  $d = $downloads[$Name]
  $tmp = Join-Path ([IO.Path]::GetTempPath()) "jan-$Name"
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force $tmp, (Split-Path $To) | Out-Null
  curl.exe -fsSL --retry 5 --retry-all-errors -o "$tmp\file" $d.Url
  if ($LASTEXITCODE -ne 0) { throw "download failed: $($d.Url)" }
  $sum = (Get-FileHash "$tmp\file" -Algorithm SHA256).Hash
  if ($sum -ne $d.Sha256) { throw "$Name has checksum $sum instead of $($d.Sha256)" }
  $from = "$tmp\file"
  if ($Member) {
    # Windows' own tar, which also reads zip files.
    & "$env:SystemRoot\System32\tar.exe" -xf $from -C $tmp $Member
    if ($LASTEXITCODE -ne 0) { throw "$Name has no $Member" }
    $from = Join-Path $tmp $Member
  }
  Move-Item -Force $from $To
  Remove-Item -Recurse -Force $tmp
}

if (Test-Path $Out) { throw "$Out exists already" }
$Out = (New-Item -ItemType Directory $Out).FullName
$dir = "$Out\app"
$res = "$dir\resources"
'bin', 'models', 'help', 'mcp', 'ssh-bridge' | ForEach-Object { New-Item -ItemType Directory -Force "$res\$_" | Out-Null }
Copy-Item "$App\Jan-Desktop.exe" "$dir\JanAbliterated.exe"
Copy-Item "$repo\LICENSE" $res
Copy-Item "$Worker\jan-llama-worker.exe", "$Worker\ggml*.dll", "$Cuda\ggml-cuda.dll", "$CudaLibs\*.dll" "$res\bin"
Copy-Item "$Resources\jan-help.chm" "$res\help"
Copy-Item "$Resources\mcp\*" "$res\mcp"
# Its source, for whoever wants it for another system.
Copy-Item "$Resources\ssh-bridge\*" "$res\ssh-bridge"
Copy-Item "$App\icon.ico" "$Out\installer.ico"

Get-Pinned Model "$res\models\all-MiniLM-L6-v2-ggml-model-f16.gguf"
Get-Pinned WebView2 "$Out\webview2.exe"
Get-Pinned Node "$Out\node\node.exe"
Get-Pinned NodeLicense "$Out\node\LICENSE"
Get-Pinned Vulkan "$res\bin\vulkan-1.dll"
Get-Pinned SqliteVec "$res\bin\sqlite-vec.dll"
Get-Pinned NSudo "$res\nsudo\NSudoLG.exe"
Get-Pinned NSudo "$res\nsudo\License.txt" License.txt
Get-Pinned Bun "$dir\bun.exe"
Get-Pinned Uv "$dir\uv.exe"

# The C++ runtime of Visual Studio 2019, next to the programs that use it.
$crt = Get-ChildItem "$env:VCINSTALLDIR\Redist\MSVC\*\x64\Microsoft.VC142.CRT" -Directory | Select-Object -Last 1
if (-not $crt) { throw 'no Microsoft.VC142.CRT in this Visual Studio' }
foreach ($d in $dir, "$res\bin") {
  foreach ($f in 'msvcp140', 'vcruntime140', 'vcruntime140_1') { Copy-Item "$crt\$f.dll" $d }
}

$want = @('JanAbliterated.exe', 'bun.exe', 'uv.exe', 'resources\LICENSE', 'resources\help\jan-help.chm',
  'resources\nsudo\NSudoLG.exe', 'resources\nsudo\License.txt',
  'resources\models\all-MiniLM-L6-v2-ggml-model-f16.gguf') +
  ('filesystem', 'sequential-thinking', 'serper', 'fetch', 'ssh' | ForEach-Object { "resources\mcp\$_.js" }) +
  ('windows.exe', 'linux', 'macos' | ForEach-Object { "resources\mcp\ssh-bridge-$_" }) +
  ('protocol.h', 'bridge.c', 'windows.c', 'unix.c', 'linux.c', 'macos.c' | ForEach-Object { "resources\ssh-bridge\$_" }) +
  ('jan-llama-worker.exe', 'ggml.dll', 'ggml-base.dll', 'ggml-vulkan.dll', 'ggml-cuda.dll', 'cudart64_12.dll',
    'cublas64_12.dll', 'cublasLt64_12.dll', 'vulkan-1.dll', 'sqlite-vec.dll' | ForEach-Object { "resources\bin\$_" }) +
  ('x64', 'sse42', 'sandybridge', 'haswell', 'skylakex', 'cannonlake', 'cascadelake', 'icelake', 'alderlake' |
    ForEach-Object { "resources\bin\ggml-cpu-$_.dll" })
$missing = @($want | Where-Object { -not (Test-Path "$dir\$_") })
if ($missing) { throw "missing: $($missing -join ', ')" }

# In every Windows 10 since 1809.
$windows = 'advapi32 avrt bcrypt bcryptprimitives cfgmgr32 combase comctl32 comdlg32 crypt32 cryptbase d3d11 d3d12 dbghelp ' +
  'dnsapi dwmapi dwrite dxgi gdi32 imm32 iphlpapi kernel32 kernelbase mpr msimg32 msvcrt mswsock ncrypt netapi32 ntdll ole32 ' +
  'oleacc oleaut32 opengl32 pdh powrprof propsys psapi rpcrt4 secur32 setupapi shell32 shcore shlwapi synchronization ' +
  'ucrtbase user32 userenv usp10 uxtheme version winhttp wininet winmm winspool.drv wintrust ws2_32 wsock32 wtsapi32 dxcore'
$windows = $windows -split ' ' | ForEach-Object { if ($_ -like '*.*') { $_ } else { "$_.dll" } }
$bad = @()
foreach ($f in Get-ChildItem $Out -Recurse -Include *.exe, *.dll | Where-Object { $_.Name -ne 'webview2.exe' }) {
  $needs = dumpbin /nologo /dependents $f.FullName | ForEach-Object { if ($_ -match '^\s+(\S+\.(dll|drv))\s*$') { $Matches[1] } }
  if (-not $needs) { throw "cannot tell what $($f.Name) needs" }
  $lost = @($needs | Sort-Object -Unique | Where-Object {
      $_ -notlike 'api-ms-win-*' -and $_ -notlike 'ext-ms-*' -and $windows -notcontains $_ -and
      -not (Test-Path (Join-Path $f.DirectoryName $_)) -and
      # Comes with the NVIDIA driver; ggml goes without the module otherwise.
      -not ($_ -eq 'nvcuda.dll' -and $f.Name -eq 'ggml-cuda.dll')
    })
  foreach ($l in $lost) { $bad += "$($f.Name) needs $l" }
}
if ($bad) { throw "libraries left out: $($bad -join '; ')" }

$files = Get-ChildItem $Out -Recurse -File
$files | Sort-Object Length -Descending | Select-Object -First 25 |
  ForEach-Object { '{0,10:n1} MB  {1}' -f ($_.Length / 1MB), $_.FullName.Substring($Out.Length + 1) }
'{0,10:n1} MB  in {1} files' -f (($files | Measure-Object Length -Sum).Sum / 1MB), $files.Count
