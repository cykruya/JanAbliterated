# Turns this machine into an SSH server with Windows' own OpenSSH, for
# windows-host.mjs. For a throwaway machine: it replaces the sshd service.
#
#   windows-host.ps1 -OpenSsh <folder with sshd.exe> [-Port 2222]
#
# Prints NAME=value lines, SSH_TEST_BIN, _PORT, _PASSWORD and _KEY,
# for the users "ssh admin" and "ssh-user", of whom only the first is an
# administrator.
param([Parameter(Mandatory)][string]$OpenSsh, [int]$Port = 2222)
$ErrorActionPreference = 'Stop'

# Where its authors say that it goes.
$place = "$env:ProgramFiles\OpenSSH-Win64"
Copy-Item $OpenSsh $place -Recurse
$OpenSsh = $place

$data = "$env:ProgramData\ssh"
if (Test-Path $data) { Remove-Item $data -Recurse -Force }
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$OpenSsh\install-sshd.ps1" | Out-Host

$password = 'Aa1!' + [guid]::NewGuid().ToString('N')
$users = 'ssh admin', 'ssh-user'
foreach ($name in $users) {
  Get-LocalUser $name -ErrorAction SilentlyContinue | Remove-LocalUser
  New-LocalUser $name -Password (ConvertTo-SecureString $password -AsPlainText -Force) | Out-Null
  Add-LocalGroupMember Users $name -ErrorAction SilentlyContinue
}
Add-LocalGroupMember Administrators $users[0]

# One key for both users, made by this version's ssh-keygen.
$key = Join-Path ([IO.Path]::GetTempPath()) "ssh-test-$([guid]::NewGuid().ToString('N'))"
& cmd.exe /d /c "`"$OpenSsh\ssh-keygen.exe`" -q -t ed25519 -N `"`" -f `"$key`"" | Out-Host
New-Item -ItemType Directory -Force $data | Out-Null
Copy-Item "$key.pub" "$data\test_keys"
@"
Port $Port
StrictModes no
AuthorizedKeysFile __PROGRAMDATA__/ssh/test_keys
PasswordAuthentication yes
Subsystem sftp sftp-server.exe
"@ | Set-Content -Encoding ascii "$data\sshd_config"

# It makes its host keys when it starts.
Start-Service sshd
for ($i = 0; $i -lt 60; $i++) {
  try { [Net.Sockets.TcpClient]::new('127.0.0.1', $Port).Dispose(); break } catch { Start-Sleep -Milliseconds 500 }
}
if ($i -eq 60) { throw "sshd does not answer on port $Port" }

"SSH_TEST_BIN=$OpenSsh"
"SSH_TEST_PORT=$Port"
"SSH_TEST_PASSWORD=$password"
"SSH_TEST_KEY=$key"
