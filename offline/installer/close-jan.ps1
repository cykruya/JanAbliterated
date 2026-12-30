# Counts the programs running from the installation directory: the app, the
# engine, and the MCP servers on Node.js, one of which outlives the app by
# minutes. With JAN_CLOSE set, closes them first. Exits with 10 if any is left.
#
# The arguments come in the environment, where nothing in them needs quoting.
$dir = $env:JAN_DIR.TrimEnd('\') + '\'
function Get-Running {
  @(Get-Process | Where-Object {
      $_.Path -and $_.Path.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase) -and $_.Name -ne 'uninstall'
    })
}
if ($env:JAN_CLOSE) {
  # Asked nicely first, for the app to shut down the engine and its servers.
  Get-Running | ForEach-Object { [void]$_.CloseMainWindow() }
  for ($i = 0; $i -lt 20 -and (Get-Running); $i++) { Start-Sleep -Milliseconds 500 }
  Get-Running | Stop-Process -Force -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 10 -and (Get-Running); $i++) { Start-Sleep -Milliseconds 500 }
}
if (Get-Running) { exit 10 }
exit 0
