// A computer with Windows, but without PowerShell, as every one before Windows 7 may be.
// What ssh-remote-mcp has PowerShell do with files goes over SFTP here.
import { createHash, randomBytes } from "crypto";
import path from "path";
import { Bridge } from "./bridge.js";
import { decode } from "./encoding.js";
import { limits } from "./settings.js";

const { win32 } = path;
const remote = (name) => `/${name.replace(/\\/g, "/")}`;
const isFolder = (attributes) => (attributes.mode & 0o170000) === 0o040000;
const isLink = (attributes) => (attributes.mode & 0o170000) === 0o120000;
const PASSED_OVER = [".git", "node_modules"];

/** Whether a name or, if there is a slash in the pattern, a path is one of `glob`. */
function matcher(glob) {
  const text = glob.replace(/\\/g, "/").replace(/^\.?\//, "");
  const source = text.replace(/\*\*\/|\*\*|\*|\?|\[[^\]]*\]|[.+^${}()|[\]\\]/g, (part) => ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" }[part] || (part.length > 1 ? part.replace(/^\[!/, "[^") : `\\${part}`)));
  const is = new RegExp(`^${source}$`, "i");
  return (relative) => is.test(text.includes("/") ? relative : relative.slice(relative.lastIndexOf("/") + 1));
}

export class WindowsBySftp {
  constructor(client) {
    this.client = client;
    this.platform = "windows";
    this.shell = "powershell"; // The name of the kind. Nothing runs in it.
    this.hasPowerShell = false;
  }

  async inspectEnvironment() {
    const { stdout } = await this.client.run("cmd /c ver", { timeoutSeconds: limits.whileConnecting(15) });
    if (!/windows/i.test(stdout.toString())) throw new Error("It does not say that it is Windows");
    // Where the folder of the user is, if that can be told before the bridge does: the characters of cmd are not ours.
    const { stdout: said } = await this.client.run("cmd /c echo %USERPROFILE%", { timeoutSeconds: limits.whileConnecting(15) });
    const [, folder] = /^([a-z]:\\[\x20-\x7e]+?)\s*$/i.exec(said.toString("latin1")) || [];
    const bridge = await new Bridge({ client: this.client, environment: { platform: this.platform, home: folder } }).open();
    const { USERPROFILE: home, APPDATA: data } = await bridge.environment(["USERPROFILE", "APPDATA"]);
    bridge.close();
    if (!win32.isAbsolute(home)) throw new Error("It does not say where the folder of the user is");
    this.dataFolder = data || `${home}\\AppData\\Roaming`;
    return { platform: this.platform, shell: this.shell, home: win32.normalize(home) };
  }

  /** `work` with a function that asks SFTP for one thing. */
  use(work, signal) {
    return this.client.withSftp((sftp) => {
      const ask = (what, ...given) =>
        new Promise((resolve, reject) => {
          const seconds = limits.fileSeconds(60);
          const timer = setTimeout(() => reject(new Error(`No answer within ${seconds}s`)), seconds * 1000);
          if (signal && signal.aborted) return reject(new Error("aborted"));
          return sftp[what](...given, (error, result) => (clearTimeout(timer), error ? reject(error) : resolve(result)));
        });
      return work(ask);
    }, signal);
  }

  async stat(name, signal) {
    const attributes = await this.use((ask) => ask("stat", remote(name)), signal).catch((error) => {
      if (error.code === 2 || /no such file/i.test(error.message)) return undefined;
      throw error;
    });
    if (!attributes) return { exists: false, type: "missing", size: 0 };
    const folder = isFolder(attributes);
    return { exists: true, type: folder ? "directory" : "file", size: folder ? 0 : attributes.size, mtimeMs: attributes.mtime * 1000 };
  }

  async readFileRaw(name, signal) {
    const { exists, type } = await this.stat(name, signal);
    if (!exists) throw new Error(`File not found: ${name}`);
    if (type === "directory") throw new Error(`Path is a directory: ${name}`);
    return this.use((ask) => ask("readFile", remote(name)), signal);
  }

  async sha256(name, signal) {
    return createHash("sha256").update(await this.readFileRaw(name, signal)).digest("hex");
  }

  async readFileLines(name, from, to, signal) {
    const raw = await this.readFileRaw(name, signal);
    const lines = (decode(raw) || { text: raw.toString() }).text.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const first = Math.max(1, Math.floor(from));
    const last = Math.max(first, Math.floor(to));
    const text = lines.slice(first - 1, last).map((line) => `${line}\n`).join("");
    return { text, totalLines: lines.length, startLine: Math.min(first, lines.length), endLine: Math.min(last, lines.length) };
  }

  async writeFileAtomic(name, content, { overwrite, createDirs } = {}, signal) {
    const { exists, type } = await this.stat(name, signal);
    if (type === "directory") throw new Error(`Target path is a directory: ${name}`);
    if (exists && !overwrite) throw new Error(`File already exists: ${name} (pass overwrite=true to replace)`);
    const folder = win32.dirname(name);
    if (!(await this.stat(folder, signal)).exists) {
      if (createDirs === false) throw new Error(`Parent directory does not exist: ${folder}`);
      await this.mkdir(folder, signal);
    }
    const arriving = `${folder}\\.${win32.basename(name)}.${randomBytes(8).toString("hex")}`;
    await this.use(async (ask) => {
      await ask("writeFile", remote(arriving), content);
      // Not every server puts one file in the place of another.
      await ask("rename", remote(arriving), remote(name)).catch(async (error) => {
        if (!exists) throw error;
        await ask("unlink", remote(name));
        await ask("rename", remote(arriving), remote(name));
      });
    }, signal);
    return { created: !exists };
  }

  async mkdir(name, signal) {
    const parts = win32.normalize(name).split("\\").filter(Boolean);
    await this.use(async (ask) => {
      for (let n = 2; n <= parts.length; n++) {
        const folder = remote(parts.slice(0, n).join("\\"));
        await ask("mkdir", folder).catch(async (error) => {
          if (!(await ask("stat", folder).then(isFolder, () => false))) throw error;
        });
      }
    }, signal);
  }

  async listDirectory(name, { showHidden, maxEntries = 500 } = {}, signal) {
    const { exists, type } = await this.stat(name, signal);
    if (!exists) throw new Error(`Path not found: ${name}`);
    if (type !== "directory") throw new Error(`Not a directory: ${name}`);
    const all = (await this.use((ask) => ask("readdir", remote(name)), signal)).filter(({ filename }) => ![".", ".."].includes(filename) && (showHidden !== false || !filename.startsWith(".")));
    const most = Math.max(1, Math.min(5000, maxEntries));
    const entries = all.slice(0, most).map(({ filename, attrs }) => ({
      name: filename,
      type: isLink(attrs) ? "symlink" : isFolder(attrs) ? "directory" : "file",
      size: isFolder(attrs) ? 0 : attrs.size,
      mtime: new Date(attrs.mtime * 1000).toISOString(),
    }));
    const first = ({ type }) => (type === "directory" ? 0 : 1);
    entries.sort((a, b) => first(a) - first(b) || a.name.localeCompare(b.name));
    return { entries, truncated: all.length > most };
  }

  /** Everything in the folder, as `{ relative, folder, name }`, until `look` says that it is enough. */
  async walk(root, look, signal) {
    await this.use(async (ask) => {
      const folders = [""];
      while (folders.length > 0) {
        const within = folders.pop();
        const all = await ask("readdir", remote(within ? `${root}/${within}` : root)).catch(() => []);
        for (const { filename, attrs } of all) {
          const folder = isFolder(attrs);
          if ([".", ".."].includes(filename) || (folder && PASSED_OVER.includes(filename))) continue;
          const relative = within ? `${within}/${filename}` : filename;
          if (await look({ relative, folder, ask })) return;
          if (folder && !isLink(attrs)) folders.push(relative);
        }
      }
    }, signal);
  }

  async findEntries(name, pattern, limit, signal) {
    if ((await this.stat(name, signal)).type !== "directory") throw new Error(`Directory not found: ${name}`);
    const is = matcher(pattern);
    const entries = [];
    await this.walk(name, ({ relative, folder }) => {
      if (is(relative)) entries.push({ path: relative, isDirectory: folder });
      return entries.length >= Math.max(1, Math.min(2000, limit));
    }, signal);
    return entries;
  }

  async grep(name, pattern, { glob, literal, ignoreCase, limit }, signal) {
    const { exists, type } = await this.stat(name, signal);
    if (!exists) throw new Error(`Path not found: ${name}`);
    const is = new RegExp(literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern, ignoreCase ? "i" : "");
    const isOne = glob ? matcher(glob) : () => true;
    const most = Math.max(1, Math.min(2000, limit));
    const matches = [];
    const search = async (relative, whole, ask) => {
      const file = decode(await ask("readFile", remote(whole)).catch(() => Buffer.alloc(1)));
      if (!file) return;
      file.text.split(/\r?\n/).some((line, n) => {
        if (is.test(line)) matches.push({ path: relative, fullPath: whole, lineNumber: n + 1, line });
        return matches.length >= most;
      });
    };
    if (type === "file") await this.use((ask) => search(win32.basename(name), name, ask), signal);
    else {
      await this.walk(name, async ({ relative, folder, ask }) => {
        if (!folder && isOne(relative)) await search(relative, `${name}\\${relative.replace(/\//g, "\\")}`, ask);
        return matches.length >= most;
      }, signal);
    }
    return matches;
  }

  /** The folder and all that is in it. */
  async remove(name) {
    await this.use(async (ask) => {
      const empty = async (folder) => {
        for (const { filename, attrs } of await ask("readdir", folder)) {
          if ([".", ".."].includes(filename)) continue;
          if (isFolder(attrs) && !isLink(attrs)) await empty(`${folder}/${filename}`);
          else await ask("unlink", `${folder}/${filename}`);
        }
        await ask("rmdir", folder);
      };
      await empty(remote(name));
    });
  }
}
