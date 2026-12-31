// The folder of a conversation on the other computer, by the same rule as that on this one:
// each has its own in the data folder of the app there, made when it is first needed and
// deleted together with the conversation. The shell starts in it, relative paths are in it,
// and the files the user attaches go there.
import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { defaultHostsConfigPath } from "ssh-remote-mcp/dist/config/hosts-policy.js";
import { resolveExplicitRemotePath, shellQuote } from "ssh-remote-mcp/dist/config/target.js";
import { here } from "./chats.js";
import { limits } from "./settings.js";

/** The user can go back in a conversation, but there are no snapshots of its folder, and the model does not see that anything was taken back. */
export const GO_BACK = `Going back:
The user can change or take back earlier messages, also yours. That takes this conversation back, but not the files on the remote computer: they stay as you left them in the part you can no longer see. If \`git --version\` works there, take back the folder of this conversation as well:
- Before you first change files in that folder, run \`git init\` there, set \`user.name\` and \`user.email\` for this repository only, and commit what is there (\`git add -A\`, \`git commit --allow-empty\`).
- From then on, commit everything in it at the end of every reply in the same way, and write the name of that computer and the hash that \`git rev-parse HEAD\` prints on a line of its own at the end of the reply.
- Before anything else you do on that computer for a new message, run \`git reset --hard\` in that folder with the last hash of that computer you can see in this conversation, even if it is not the newest commit or not one of yours. Do not add or commit anything before that. If there is a repository but no hash to see, take its first commit (\`git rev-list --max-parents=0 HEAD\`).
- If a file the user has attached is gone after that, \`git checkout ORIG_HEAD -- FILE\` brings it back.
- Do all this only in that folder, never in a repository of the user.
Whatever else you have changed on that computer does not go back. So what you find there and this conversation does not explain may be your own work, and the reason why the user went back. Do not take it for the user's work or decision, and ask before you keep it or build on it.`;

/** The name of the folder. Jan's ids are fine as they are, but another client may have any. */
const nameOf = (id = "default") => (/^(?!(?:con|prn|aux|nul|com\d|lpt\d)$)[\w-]{1,64}$/i.test(id) ? id : createHash("sha256").update(id).digest("hex"));

/** All of them are in there. An app on that computer has its own next to it, and tidies them up. */
const ON_UNIX = 'base="${XDG_DATA_HOME:-$HOME/.local/share}/JanAbliterated/ssh-workspace/threads"';
const onWindows = (conn, name) => `${conn.adapter.dataFolder}\\JanAbliterated\\ssh-workspace\\threads\\${name}`;
const isWindows = (conn) => conn.environment.platform === "windows";

async function run(conn, script) {
  const { exitCode, stdout, stderr } = await conn.client.run(`exec sh -c ${shellQuote(`${ON_UNIX}\n${script}`)}`, { timeoutSeconds: limits.whileConnecting(20) });
  if (exitCode !== 0) throw new Error(stderr.toString().trim() || `exit code ${exitCode}`);
  return stdout.toString();
}

async function make(conn, name) {
  if (!isWindows(conn)) return run(conn, `umask 077; mkdir -p "$base/${name}" && printf %s "$base/${name}"`);
  await conn.adapter.mkdir(onWindows(conn, name), undefined, limits.whileConnecting(20));
  return onWindows(conn, name);
}

/** Where there are such folders: by their names, the computers `on` which, and whether the conversation `isOver`. */
const file = () => path.join(path.dirname(defaultHostsConfigPath()), "chat-folders.json");
function known() {
  try {
    return JSON.parse(fs.readFileSync(file(), "utf8"));
  } catch (error) {
    return {};
  }
}
function note(change) {
  const all = known();
  change(all);
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify(all, null, 2));
  } catch (error) {
    // Then the folder stays there.
  }
}

/** Windows does not delete the folder a program is in, and a shell takes a moment to end. */
async function removeOnWindows(conn, name) {
  const seconds = limits.whileConnecting(20);
  for (const end = Date.now() + seconds * 1000; ; await new Promise((resolve) => setTimeout(resolve, 200))) {
    try {
      return await conn.adapter.remove(onWindows(conn, name), seconds);
    } catch (error) {
      if (error.code === 2) return;
      if (Date.now() > end || !conn.client.isConnected()) throw error;
    }
  }
}

/** Deletes one of them. What a program still uses is left for the next time. */
async function remove(conn, name) {
  if (isWindows(conn)) await removeOnWindows(conn, name);
  else await run(conn, `rm -rf "$base/${name}"`);
  note((all) => {
    if (!all[name]) return;
    all[name].on = all[name].on.filter((key) => key !== conn.key);
    if (all[name].on.length === 0) delete all[name];
  });
}

/** The folder of this conversation on the computer of the connection. */
export function chatFolder(conn) {
  if (!conn.janFolder) {
    const name = nameOf(here().id);
    conn.janFolder = make(conn, name);
    conn.janFolder.then(
      () => {
        note((all) => {
          const { on } = all[name] || (all[name] = { on: [] });
          if (!on.includes(conn.key)) on.push(conn.key);
        });
        // Those that are over since, when there was no connection.
        for (const [other, { on, isOver }] of Object.entries(known())) if (isOver && on.includes(conn.key)) remove(conn, other).catch(() => {});
      },
      () => (conn.janFolder = undefined),
    );
  }
  return conn.janFolder.catch(({ message }) => {
    throw new Error(`The folder for this conversation cannot be made on that computer: ${message}`);
  });
}

/** A path the model has given: as it is, or in the folder of the conversation. */
export async function remotePath(conn, value = ".", label) {
  const { platform, home } = conn.environment;
  const isWhole = platform === "windows" ? /^\s*([a-z]:|[\\/~])/i : /^\s*[/~]/;
  const all = isWhole.test(value) || !value.trim() ? value : `${await chatFolder(conn)}${platform === "windows" ? "\\" : "/"}${value.trim()}`;
  return resolveExplicitRemotePath(platform, all, home, label);
}

/** The conversation is over, and nothing of it runs on the computers of these connections. */
export async function deleteFolders(id, conns) {
  const name = nameOf(id);
  if (!known()[name]) return;
  note((all) => (all[name].isOver = true));
  await Promise.all(conns.map((conn) => remove(conn, name).catch(() => {})));
}
