# Installs JanAbliterated on this computer the way a user would, uses it, and removes it.
# For the CI runner only: it uninstalls the WebView2 Runtime there is.
param(
  [Parameter(Mandatory)][string]$Installer,
  [Parameter(Mandatory)][string]$Out
)
$ErrorActionPreference = 'Stop'
if (-not $env:CI) { throw 'only for the CI runner' }
$here = $PSScriptRoot
$dir = "$env:ProgramFiles\JanAbliterated"
$node = 'resources\node\node.exe'
$nodePath = 'resources\node\node-path.txt'
$uninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\JanAbliterated'
$Out = (New-Item -ItemType Directory -Force $Out).FullName

function Assert([bool]$ok, [string]$what) {
  if (-not $ok) { throw "FAIL  $what" }
  Write-Host "ok    $what"
}
function Invoke-Setup([string]$Exe, [string[]]$Arguments) {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $p = Start-Process $Exe -ArgumentList $Arguments -PassThru
  $null = $p.Handle # keeps the exit code readable
  if (-not $p.WaitForExit(900000)) { throw "$Exe $Arguments hangs" }
  Assert ($p.ExitCode -eq 0) "$(Split-Path -Leaf $Exe) $Arguments ($([int]$watch.Elapsed.TotalSeconds) s, exit code $($p.ExitCode))"
}
function Get-WebView2 {
  (Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' -ErrorAction SilentlyContinue).pv
}

try { Set-DisplayResolution -Width 1920 -Height 1080 -Force } catch { Write-Host "resolution: $_" }

Write-Host "WebView2 Runtime of the runner: $(Get-WebView2)"
Get-Process msedgewebview2 -ErrorAction SilentlyContinue | Stop-Process -Force
foreach ($setup in Get-ChildItem "${env:ProgramFiles(x86)}\Microsoft\EdgeWebView\Application\*\Installer\setup.exe") {
  Start-Process -Wait $setup.FullName -ArgumentList '--uninstall --msedgewebview --system-level --verbose-logging --force-uninstall'
}
Assert (-not (Get-WebView2)) 'the runner has no WebView2 Runtime any more'

# --- For all users ---
Invoke-Setup $Installer '/S'
Assert (Test-Path "$dir\JanAbliterated.exe") "installed to $dir"
Assert ((Get-ItemProperty "HKLM:\$uninstallKey").DisplayVersion -eq '0.8.8') 'listed among the installed programs'
Assert ((Get-WebView2) -like '96.*') "WebView2 Runtime $(Get-WebView2)"
Assert (Test-Path "$dir\$node") 'Node.js installed, as there is no Visual Studio 2019'
Assert ((& "$dir\$node" --version) -eq 'v12.20.1') 'it is 12.20.1'

# What lets Git work in the app container, also after a restart.
$task = 'JanAbliterated Sandbox Devices'
$capability = 'S-1-15-3-1024-80283204-3346201061-216644240-1076885087-2604837438-2274645579-2394827406-1945964077'
$users = { (Get-Acl C:\Users).Sddl -match $capability }
Assert ((Get-ScheduledTaskInfo -TaskName $task).LastTaskResult -eq 0) 'the task for the devices of the sandbox has run'
Assert ((Get-ScheduledTask -TaskName $task).Triggers[0].CimClass.CimClassName -eq 'MSFT_TaskBootTrigger') 'and does whenever Windows starts'
Assert (& $users) 'Git may see the folder with the profiles'

# Whom the app and its web view talk to, all along.
$sampler = Start-Job -ArgumentList $dir -ScriptBlock {
  param($dir)
  for (;;) {
    $mine = @{}
    Get-Process | Where-Object { $_.Name -eq 'msedgewebview2' -or ($_.Path -and $_.Path.StartsWith("$dir\")) } |
      ForEach-Object { $mine[[int]$_.Id] = $_.Name }
    Get-NetTCPConnection -ErrorAction SilentlyContinue | Where-Object {
      $mine[[int]$_.OwningProcess] -and $_.RemoteAddress -notin '127.0.0.1', '::1', '0.0.0.0', '::'
    } | ForEach-Object { "$($mine[[int]$_.OwningProcess]) -> $($_.RemoteAddress):$($_.RemotePort)" }
    Start-Sleep -Milliseconds 200
  }
}

$model = "$env:RUNNER_TEMP\smollm2-135m-instruct.gguf"
curl.exe -fsSL --retry 5 -o $model https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/main/SmolLM2-135M-Instruct-Q8_0.gguf
if ($LASTEXITCODE) { throw 'model download failed' }
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9222'
Start-Process "$dir\JanAbliterated.exe"
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $null
Push-Location $here
try {
  npm ci --no-audit --no-fund --loglevel=error
  node app.mjs --model $model --out $Out
  $failed = $LASTEXITCODE
} finally {
  Pop-Location
  Copy-Item -Recurse -Force "$env:APPDATA\JanAbliterated\data\logs" "$Out\logs" -ErrorAction SilentlyContinue
}
if ($failed) { throw 'the app failed' }
Receive-Job $sampler | Sort-Object -Unique | Tee-Object -Variable talked
Stop-Job $sampler
Assert (-not $talked) 'no connection to another computer'

# --- Again, over the running app, now next to a Visual Studio 2019 ---
$vs = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\2019\Smoke\MSBuild\Microsoft\VisualStudio\NodeJs"
New-Item -ItemType Directory -Force $vs | Out-Null
Copy-Item "$dir\$node" $vs
Invoke-Setup $Installer '/S'
Assert (-not (Get-Process JanAbliterated, jan-llama-worker -ErrorAction SilentlyContinue)) 'the running app was closed'
Assert (-not (Test-Path "$dir\$node")) 'no Node.js of its own next to Visual Studio 2019'
Assert ((Get-Content "$dir\$nodePath") -eq "$vs\node.exe") 'uses that of Visual Studio 2019'

# As the switch for the local network does it.
$container = 'S-1-15-2-2221632750-3267513223-766076291-283103708-3899932937-762568719-1329120827'
CheckNetIsolation.exe LoopbackExempt -a "-p=$container" | Out-Null
Assert ((CheckNetIsolation.exe LoopbackExempt -s | Out-String) -match $container) 'localhost is allowed'
Invoke-Setup "$dir\uninstall.exe" '/AllUsers', '/S', "_?=$dir"
Assert ((CheckNetIsolation.exe LoopbackExempt -s | Out-String) -notmatch $container) 'and no longer'
Assert (-not (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue)) 'the task is gone'
Assert (-not (& $users)) 'and what Git may see'
Assert (-not (Get-ChildItem $dir -Recurse -File | Where-Object Name -ne 'uninstall.exe')) 'removed'
Assert (-not (Test-Path "HKLM:\$uninstallKey")) 'no longer listed'
Assert (Test-Path "$env:APPDATA\JanAbliterated") 'chats and settings are kept'
Remove-Item -Recurse -Force $dir

# --- For one user ---
Invoke-Setup $Installer '/S', '/CurrentUser'
$dir = "$env:LOCALAPPDATA\Programs\JanAbliterated"
Assert (Test-Path "$dir\JanAbliterated.exe") "installed to $dir"
Assert (Test-Path "HKCU:\$uninstallKey") 'listed for this user'
Assert (-not (Test-Path "HKLM:\$uninstallKey")) 'and for nobody else'
Assert (-not (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue)) 'without a task for the whole computer'
Invoke-Setup "$dir\uninstall.exe" '/CurrentUser', '/S', "_?=$dir"
Remove-Item -Recurse -Force $dir, (Split-Path (Split-Path (Split-Path (Split-Path $vs))))
