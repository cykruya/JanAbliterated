# Configures the CUDA-only ggml build tree. Shared by the shard and link jobs.
#
# Fatbinary compression: ggml defaults to `size`, which is Zstandard and needs a
# driver from CUDA 12.4 (551.61) or newer. `speed` is the LZ4 format every
# CUDA 12 driver reads. It leaves native code uncompressed unless fatbinary is
# also given -compress-all.
param([Parameter(Mandatory)][string]$Build)
$ErrorActionPreference = 'Stop'
$cfg = Import-PowerShellDataFile "$PSScriptRoot\versions.psd1"
$repo = (Resolve-Path "$PSScriptRoot\..\..\..").Path
$ggml = "$repo\src-tauri\plugins\tauri-plugin-llamacpp\vendor\llama.cpp\ggml" -replace '\\', '/'
cmake -G Ninja -S $PSScriptRoot -B $Build `
  "-DJAN_GGML_SRC=$ggml" `
  -DCMAKE_BUILD_TYPE=Release `
  -DCMAKE_C_COMPILER=cl -DCMAKE_CXX_COMPILER=cl `
  -DBUILD_SHARED_LIBS=ON -DGGML_BACKEND_DL=ON -DGGML_NATIVE=OFF `
  -DGGML_OPENMP=OFF -DGGML_CPU=OFF -DGGML_CCACHE=OFF `
  -DGGML_CUDA=ON -DGGML_CUDA_GRAPHS=ON -DGGML_CUDA_NCCL=OFF `
  -DGGML_CUDA_COMPRESSION_MODE=speed `
  "-DCMAKE_CUDA_FLAGS=-Xfatbin=-compress-all -Wno-deprecated-gpu-targets" `
  "-DCMAKE_CUDA_ARCHITECTURES=$($cfg.Archs)"
if ($LASTEXITCODE -ne 0) { throw 'cmake configure failed' }
