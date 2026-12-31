// SFTP, also with a server that cannot start it. It is a program there, and the user can say
// how to start it: the OpenSSH of Windows 10 1809, for one, gives its name to a shell that
// does not know where it is.
const isRefused = (error) => error && /exit code|unable to start subsystem|unexpected sftp session termination/i.test(error.message);

/** ssh2's client.sftp(), whose channel request build.mjs has look for `sftpCommand`. `form` is that of the computer, if it is known. */
export function openSftp(client, form, done) {
  const attempt = (commands) =>
    client.sftp((error, sftp) => {
      if (!isRefused(error) || commands.length === 0) return done(error, sftp);
      // The one that works is there for the next time.
      [client.sftpCommand] = commands;
      try {
        attempt(commands.slice(1));
      } catch (lost) {
        done(lost);
      }
    });
  const all = form ? form.sftpStart.split("\n").map((line) => line.trim()).filter(Boolean) : [];
  attempt(client.sftpCommand ? [] : all);
}
