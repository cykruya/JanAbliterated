# Compiles every Nth CUDA translation unit. ggml-cuda is ~145 .cu files times
# eleven GPU architectures, hours of work for one 2-core runner, so the objects
# are compiled in parallel jobs and linked in another.
param(
  [Parameter(Mandatory)][int]$Shard,
  [Parameter(Mandatory)][int]$Shards,
  [Parameter(Mandatory)][string]$Build,
  [Parameter(Mandatory)][string]$Out
)
$ErrorActionPreference = 'Stop'
$objs = @(ninja -C $Build -t targets all | ForEach-Object {
    if ($_ -match '^(\S+\.cu\.obj):') { $Matches[1] }
  } | Sort-Object -Unique)
if ($objs.Count -lt 100) { throw "only $($objs.Count) CUDA objects in the build graph" }
$mine = @(for ($i = $Shard; $i -lt $objs.Count; $i += $Shards) { $objs[$i] })
Write-Host "shard $Shard of ${Shards}: $($mine.Count) of $($objs.Count) objects"
# One at a time on the command line would lose ninja's parallelism; all of them
# still fit the 32k command line limit.
ninja -C $Build $mine
if ($LASTEXITCODE -ne 0) { throw 'ninja failed' }
New-Item -ItemType Directory -Force $Out | Out-Null
foreach ($o in $mine) { Copy-Item (Join-Path $Build $o) $Out }
$got = @(Get-ChildItem $Out -Filter *.obj)
if ($got.Count -ne $mine.Count) { throw "object names collide: $($got.Count) files for $($mine.Count) objects" }
