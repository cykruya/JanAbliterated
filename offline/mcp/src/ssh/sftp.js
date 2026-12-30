// SFTP with the OpenSSH servers of Windows that cannot start it: it is a
// command there, sftp-server.exe, which is given to the server's default shell.
// That of Windows 10 1809 does so without the folder, and only cmd.exe finds it
// then. Without SFTP, files would go through the standard input of a command,
// where such a server hangs after a few kilobytes.

/** Starts the one next to the server, whatever the default shell. */
const script = `$ProgressPreference = 'SilentlyContinue'
$service = (Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\sshd').ImagePath.Trim('"')
& (Join-Path (Split-Path $service) 'sftp-server.exe')`;
const command = `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;

/** ssh2's client.sftp(), whose channel request build.mjs has look for `sftpCommand`. */
export function openSftp(client, done) {
  client.sftp((error, sftp) => {
    const isRefused = error && /exit code|unable to start subsystem/i.test(error.message);
    if (!isRefused || client.sftpCommand || !/windows/i.test(client._remoteVer)) return done(error, sftp);
    client.sftpCommand = command;
    try {
      return client.sftp(done);
    } catch (closed) {
      return done(closed);
    }
  });
}
