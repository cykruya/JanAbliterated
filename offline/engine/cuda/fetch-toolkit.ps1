# Assembles a CUDA toolkit from NVIDIA's redistributable archives.
#   -Purpose build    nvcc, headers and import libraries
#   -Purpose runtime  only the DLLs the installer ships
param(
  [Parameter(Mandatory)][string]$Root,
  [ValidateSet('build', 'runtime')][string]$Purpose = 'build'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$cfg = Import-PowerShellDataFile "$PSScriptRoot\versions.psd1"
$base = 'https://developer.download.nvidia.com/compute/cuda/redist'
$manifest = Invoke-RestMethod "$base/redistrib_$($cfg.Release).json"

$packages = if ($Purpose -eq 'build') {
  'cuda_nvcc', 'cuda_cudart', 'cuda_cccl', 'cuda_nvtx', 'cuda_profiler_api', 'cuda_cuobjdump', 'libcublas'
} else {
  'cuda_cudart', 'libcublas'
}
New-Item -ItemType Directory -Force $Root | Out-Null
$tmp = Join-Path $env:RUNNER_TEMP 'cuda-redist'
foreach ($name in $packages) {
  $e = $manifest.$name.'windows-x86_64'
  if (-not $e) { throw "$name has no windows-x86_64 archive in $($cfg.Release)" }
  if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
  New-Item -ItemType Directory $tmp | Out-Null
  $zip = Join-Path $tmp 'a.zip'
  curl.exe -fsSL --retry 5 --retry-all-errors -o $zip "$base/$($e.relative_path)"
  if ($LASTEXITCODE -ne 0) { throw "download failed: $($e.relative_path)" }
  $sum = (Get-FileHash $zip -Algorithm SHA256).Hash
  if ($sum -ne $e.sha256) { throw "$name checksum mismatch: $sum" }
  if ($Purpose -eq 'runtime') {
    7z e -y "-o$Root" $zip '*\bin\cudart64_12.dll' '*\bin\cublas64_12.dll' '*\bin\cublasLt64_12.dll' `
      '*\bin\x64\cudart64_12.dll' '*\bin\x64\cublas64_12.dll' '*\bin\x64\cublasLt64_12.dll' | Out-Null
  } else {
    7z x -y "-o$tmp" $zip | Out-Null
    $dir = Get-ChildItem $tmp -Directory | Select-Object -First 1
    Copy-Item "$($dir.FullName)\*" $Root -Recurse -Force
  }
  if ($LASTEXITCODE -ne 0) { throw "could not unpack $name" }
  Remove-Item -Recurse -Force $tmp
  Write-Host "$name $($manifest.$name.version)"
}

if ($Purpose -eq 'runtime') {
  foreach ($d in 'cudart64_12.dll', 'cublas64_12.dll', 'cublasLt64_12.dll') {
    if (-not (Test-Path "$Root\$d")) { throw "$d missing from the CUDA $($cfg.Release) archives" }
  }
  return
}
$nvcc = Get-ChildItem "$Root\bin" -Recurse -Filter nvcc.exe | Select-Object -First 1
if (-not $nvcc) { throw "no nvcc under $Root\bin" }
Add-Content $env:GITHUB_ENV "CUDA_PATH=$Root"
Add-Content $env:GITHUB_PATH $nvcc.DirectoryName
& $nvcc.FullName --version
