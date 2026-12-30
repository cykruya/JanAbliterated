# Builds jan-llama-worker.exe with every CPU variant and the Vulkan backend,
# and collects what the installer ships into -Out.
param([Parameter(Mandatory)][string]$Out)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path "$PSScriptRoot\..\..").Path
$plugin = "$repo\src-tauri\plugins\tauri-plugin-llamacpp"
$cuda = Import-PowerShellDataFile "$PSScriptRoot\cuda\versions.psd1"

# Shown next to the NVIDIA driver version in the app's diagnostics.
$env:JAN_ENGINE_CUDA_TOOLKIT = $cuda.Toolkit
# The cargo OUT_DIR is too long for cl; keep the cmake trees near the root.
$env:JAN_ENGINE_BUILD_DIR = Join-Path (Split-Path $repo -Qualifier) '\e'

Push-Location $plugin
try {
  cargo build --release --locked --features engine-vulkan --bin jan-llama-worker
  if ($LASTEXITCODE -ne 0) { throw 'cargo build failed' }
} finally { Pop-Location }

$prefix = Get-ChildItem $env:JAN_ENGINE_BUILD_DIR -Recurse -Directory -Filter ggml-prefix | Select-Object -First 1
if (-not $prefix) { throw "no ggml-prefix under $env:JAN_ENGINE_BUILD_DIR" }
New-Item -ItemType Directory -Force $Out | Out-Null
Copy-Item "$plugin\target\release\jan-llama-worker.exe" $Out
Copy-Item "$($prefix.FullName)\bin\*.dll" $Out

$want = @('ggml', 'ggml-base', 'ggml-vulkan') +
  ('x64', 'sse42', 'sandybridge', 'haswell', 'skylakex', 'cannonlake', 'cascadelake', 'icelake', 'alderlake' |
    ForEach-Object { "ggml-cpu-$_" })
foreach ($d in $want) {
  if (-not (Test-Path "$Out\$d.dll")) { throw "$d.dll was not built" }
}
foreach ($f in Get-ChildItem $Out -File) {
  '{0,-28} {1,8:n0} KB' -f $f.Name, ($f.Length / 1KB)
  dumpbin /nologo /dependents $f.FullName | Select-String '^\s+\S+\.dll\s*$' | ForEach-Object { '    ' + $_.Line.Trim() }
}
