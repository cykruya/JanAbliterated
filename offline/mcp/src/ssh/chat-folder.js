// The folder of a conversation on the other computer, which the form gives a place. It is
// made when it is first needed and deleted together with the conversation. The shell starts in
// it, relative paths are in it, and the files the user attaches go there.
import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { defaultHostsConfigPath } from "ssh-remote-mcp/dist/config/hosts-policy.js";
import { ownPart } from "./cases.js";
import { here } from "./chats.js";
import { expand, macro, macros } from "./macros.js";
import { environmentOf } from "./remote-shell.js";
import { said } from "./said.js";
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

/** Where there are such folders: by their names, the computers with the path `on` each, and whether the conversation `isOver`. */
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

/** Makes the folder the form has for the conversation, and gives its path: none if there is to be none. */
async function make(conn, name) {
  const template = conn.janForm.chatFolder.trim();
  if (!template) return "";
  const { platform: paths, home } = conn.environment;
  if (macro(template, "HOME") && !home) throw new Error(said("noHome", { PROBLEM: conn.janProblem }));
  const names = macros(template).filter((one) => !["HOME", "CHATID"].includes(one));
  const environment = names.length > 0 ? await environmentOf(conn, names) : {};
  const fill = (id) => paths.tidy(expand(template, { HOME: home, CHATID: id }, environment));
  const folder = fill(name);
  await conn.adapter.mkdir(folder, undefined, limits.whileConnecting(20));
  const own = ownPart(fill, name, paths);
  // Without that, other conversations have the same one, and it stays.
  conn.janKeep = () => own && note((all) => ((all[name] || (all[name] = { on: {} })).on[conn.key] = own));
  // While a form is only tried, the folder may be another one next time: see settle in connection.js.
  if (!conn.janIsTried) conn.janKeep();
  return folder;
}

/** Deletes one of them. What a program still uses is left for the next time. */
async function remove(conn, name) {
  const { on = {} } = known()[name] || {};
  if (!on[conn.key]) return;
  await conn.adapter.remove(on[conn.key], limits.whileConnecting(20)).catch((error) => (error.code === 2 ? undefined : Promise.reject(error)));
  note((all) => {
    if (!all[name]) return;
    delete all[name].on[conn.key];
    if (Object.keys(all[name].on).length === 0) delete all[name];
  });
}

/** The folder of this conversation on the computer of the connection. */
export function chatFolder(conn) {
  if (!conn.janFolder) {
    conn.janFolder = make(conn, nameOf(here().id));
    conn.janFolder.then(
      () => {
        // Those that are over since, when there was no connection.
        for (const [other, { isOver }] of Object.entries(known())) if (isOver) remove(conn, other).catch(() => {});
      },
      () => (conn.janFolder = undefined),
    );
  }
  return conn.janFolder.catch(({ message }) => {
    throw new Error(`The folder for this conversation cannot be made on that computer: ${message}`);
  });
}

/** A path the model has given: as it is, or in the folder of the conversation. */
export async function remotePath(conn, value = ".") {
  const { platform: paths, home } = conn.environment;
  const isWhole = paths.isWhole(value.trim()) || /^\s*~/.test(value);
  return paths.resolve(value, isWhole ? "" : (await chatFolder(conn)) || home);
}

/** The conversation is over, and nothing of it runs on the computers of these connections. */
export async function deleteFolders(id, conns) {
  const name = nameOf(id);
  if (!known()[name]) return;
  note((all) => (all[name].isOver = true));
  await Promise.all(conns.filter(({ janForm }) => janForm).map((conn) => remove(conn, name).catch(() => {})));
}
