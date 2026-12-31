// SFTP with the OpenSSH servers of Windows that cannot start it: it is a command there,
// sftp-server.exe, which they give to the server's default shell without its folder. That of
// Windows 10 1809 does so. Without SFTP, files would go through the standard input of a
// command, where such a server hangs after a few kilobytes.

/** Where that program is, as its authors have it. */
const PLACES = ["C:/Windows/System32/OpenSSH", "C:/Progra~1/OpenSSH", "C:/Progra~1/OpenSSH-Win64", "C:/Progra~1/OpenSSH-Win32"];
/** There are no spaces in there, so it is a command in every shell, with the one kind of slash or the other. */
const COMMANDS = ["\\", "/"].reduce((all, slash) => [...all, ...PLACES.map((folder) => `${folder}/sftp-server.exe`.replace(/\//g, slash))], []);

const isRefused = (error) => error && /exit code|unable to start subsystem|unexpected sftp session termination/i.test(error.message);

/** ssh2's client.sftp(), whose channel request build.mjs has look for `sftpCommand`. */
export function openSftp(client, done) {
  const attempt = (commands) =>
    client.sftp((error, sftp) => {
      if (!isRefused(error) || commands.length === 0 || !/windows/i.test(client._remoteVer)) return done(error, sftp);
      // The one that works is there for the next time.
      [client.sftpCommand] = commands;
      try {
        return attempt(commands.slice(1));
      } catch (closed) {
        return done(closed);
      }
    });
  attempt(client.sftpCommand ? [] : COMMANDS);
}
