// What the other computer is. No program there is asked, as nobody knows which one takes
// commands: SFTP says where the user's folder is, and only on Windows is that on a drive.
import { UnixAdapter } from "ssh-remote-mcp/dist/adapters/unix.js";
import { WindowsFiles } from "./windows-files.js";
import { limits } from "./settings.js";

const isOnDrive = (folder) => /^\/[a-z]:/i.test(folder);

/** The folder SFTP begins in, or a drive if the server does not say where that is. */
const beginning = (client) =>
  client.withSftp(async (sftp) => {
    const ask = (what, ...given) =>
      new Promise((resolve, reject) => {
        const seconds = limits.whileConnecting(20);
        const timer = setTimeout(() => reject(new Error(`SFTP does not answer within ${seconds}s`)), seconds * 1000);
        sftp[what](...given, (error, result) => (clearTimeout(timer), error ? reject(error) : resolve(result)));
      });
    const folder = await ask("realpath", ".");
    if (folder !== "/") return folder;
    // Some servers begin above the drives. What is on them has other names in Windows 2000 and ReactOS.
    if (await ask("stat", "/C:/").then(() => true, () => false)) return "/C:/";
    const names = await ask("readdir", "/").then((all) => all.map(({ filename }) => filename), () => []);
    const drive = names.find((name) => /^[a-z]:[\\/]?$/i.test(name));
    return drive ? `/${drive[0]}:/` : folder;
  });

/** Instead of that of the library, which tries one shell after the other. */
export async function selectRemoteAdapter(client) {
  let problem;
  const folder = await beginning(client).catch((error) => {
    problem = error;
    return "";
  });
  const adapter = isOnDrive(folder) ? new WindowsFiles(client, folder) : new UnixAdapter(client, "sh");
  try {
    return { adapter, environment: await adapter.inspectEnvironment(), warnings: [] };
  } catch (error) {
    // What ssh itself says: it is the other computer that answers with other numbers.
    if (/^SSH command failed \(255\)/.test(error.message)) throw new Error(`SSH ${/permission denied|authentication/i.test(error.message) ? "authentication" : "connection"} failed: ${error.message}`);
    if (!client.isConnected() || adapter.platform === "windows") throw error;
    const why = [error, problem].filter(Boolean).map(({ message }) => message.replace(/\s+/g, " ").trim().slice(0, 300));
    throw new Error(`Could not detect a supported remote shell: ${why.join(" | ")}. A computer with Windows needs SFTP, any other needs sh`);
  }
}
