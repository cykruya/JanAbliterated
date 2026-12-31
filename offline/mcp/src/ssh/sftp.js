// SFTP, also with a server that cannot start it. It is a program there, and the user can say
// how to start it: the OpenSSH of Windows 10 1809, for one, gives its name to a shell that
// does not know where it is.
import { SftpUnavailableError } from "ssh-remote-mcp/dist/transport/types.js";
import { SFTP } from "ssh2/lib/protocol/SFTP.js";

const commandsOf = (form) => form.sftpStart.split("\n").map((line) => line.trim()).filter(Boolean);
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
  attempt(client.sftpCommand || !form ? [] : commandsOf(form));
}

/**
 * `work` with SFTP by way of the program ssh, which logs in where ssh2 cannot: with a
 * certificate, or a key that is in a device. `client` is that of ssh-remote-mcp for it.
 */
export async function withSftpOver(client, work, signal) {
  const own = client.options.janForm;
  // The server starts it, or one of the commands does.
  const ways = [{ command: "sftp", isSubsystem: true }, ...(own ? commandsOf(own) : []).map((command) => ({ command }))];
  let problem;
  for (const { command, isSubsystem } of client.janSftp ? [client.janSftp] : ways) {
    const stopping = new AbortController();
    const stop = () => stopping.abort();
    if (signal) signal.addEventListener("abort", stop);
    let noise = "";
    let input;
    // What SFTP uses of a connection.
    const connection = { _protocol: { channelData: (id, data) => input.write(data), channelClose: () => input.end() } };
    const side = () => ({ id: 0, window: Infinity, packetSize: Infinity, state: "open" });
    const sftp = new SFTP(connection, { type: "sftp", incoming: side(), outgoing: side() });
    sftp.on("error", () => {});
    const isReady = new Promise((resolve) => sftp.once("ready", () => resolve(true)));
    let ended;
    const hasAttached = new Promise((resolve) => {
      ended = client
        .run(command, { isSubsystem, captureOutput: false, signal: stopping.signal, attach: resolve, onStdout: (data) => sftp.push(data), onStderr: (data) => (noise = `${noise}${data}`.slice(-4000)) })
        .then(({ exitCode }) => exitCode, (error) => (noise = noise || error.message) && 255)
        .then((code) => {
          sftp.push(null);
          resolve();
          return { code };
        });
    });
    try {
      input = await hasAttached;
      if (input) {
        input.on("error", () => {});
        sftp._init();
      }
      const begun = await Promise.race([isReady, ended]);
      if (begun === true) {
        client.janSftp = { command, isSubsystem };
        return await work(sftp);
      }
      problem = noise.replace(/\s+/g, " ").trim() || `exit code ${begun.code}`;
      if (begun.code === 255 && !/subsystem request failed/i.test(problem)) {
        const what = /permission denied|authentication/i.test(problem) ? "authentication" : "connection";
        throw Object.assign(new Error(`SSH ${what} failed: ${problem}`), { isLost: true });
      }
    } finally {
      if (signal) signal.removeEventListener("abort", stop);
      sftp.end();
      // It has nothing more to do.
      const timer = setTimeout(stop, 1000);
      ended.then(() => clearTimeout(timer));
    }
  }
  throw new SftpUnavailableError(`SFTP subsystem unavailable: ${problem}`);
}
