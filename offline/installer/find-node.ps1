# Looks for the Node.js that Visual Studio 2019 brings (12.20.1 as of 16.9), and
# writes its path to JAN_NODE_PATH, for the app to find it. No file: none found.
$vs = "${env:ProgramFiles(x86)}\Microsoft Visual Studio"
$found = @()
if (Test-Path "$vs\Installer\vswhere.exe") {
  [Console]::OutputEncoding = [Text.Encoding]::UTF8
  $found += & "$vs\Installer\vswhere.exe" -nologo -utf8 -products * -version '[16.0,17.0)' -property installationPath
}
# Without vswhere: the usual directory, whatever the edition.
$found += Get-ChildItem "$vs\2019" -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }

foreach ($dir in $found) {
  foreach ($exe in 'win-x64\node.exe', 'node.exe') {
    $node = "$dir\MSBuild\Microsoft\VisualStudio\NodeJs\$exe"
    if (-not (Test-Path -LiteralPath $node)) { continue }
    $version = & $node -p process.versions.node
    if ("$version" -match '^\d+\.\d+\.\d+$' -and [version]$version -ge [version]'12.20.1') {
      [IO.File]::WriteAllText($env:JAN_NODE_PATH, $node, [Text.Encoding]::Unicode)
      exit 0
    }
  }
}
exit 0
