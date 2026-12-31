// The files of the other computer, over SFTP: that is the same everywhere. How a path is
// written there, the form says: see Paths in cases.js.
import { createHash, randomBytes } from "crypto";
import { pattern as wildcards } from "./cases.js";
import { decode } from "./encoding.js";
import { limits } from "./settings.js";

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

export class SftpFiles {
  constructor(client, paths) {
    this.client = client;
    this.paths = paths;
    /** The folders made with mkdir, in this order. */
    this.made = [];
    /** The files sent with put, as SFTP calls them. */
    this.sent = [];
  }

  /** `work` with a function that asks SFTP for one thing, for which it has so many `seconds`. */
  use(work, signal, seconds = limits.fileSeconds(60)) {
    return this.client.withSftp((sftp) => {
      const ask = (what, ...given) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`No answer within ${seconds}s`)), seconds * 1000);
          if (signal && signal.aborted) return reject(new Error("aborted"));
          return sftp[what](...given, (error, result) => (clearTimeout(timer), error ? reject(error) : resolve(result)));
        });
      return work(ask);
    }, signal);
  }

  async stat(name, signal) {
    const attributes = await this.use((ask) => ask("stat", this.paths.toSftp(name)), signal).catch((error) => {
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
    return this.use((ask) => ask("readFile", this.paths.toSftp(name)), signal);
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
    const folder = this.paths.parent(name);
    if (!(await this.stat(folder, signal)).exists) {
      if (createDirs === false) throw new Error(`Parent directory does not exist: ${folder}`);
      await this.mkdir(folder, signal);
    }
    const arriving = this.paths.join(folder, `.${this.paths.name(name)}.${randomBytes(8).toString("hex")}`);
    await this.use(async (ask) => {
      await ask("writeFile", this.paths.toSftp(arriving), content);
      // Not every server puts one file in the place of another.
      await ask("rename", this.paths.toSftp(arriving), this.paths.toSftp(name)).catch(async (error) => {
        if (!exists) throw error;
        await ask("unlink", this.paths.toSftp(name));
        await ask("rename", this.paths.toSftp(arriving), this.paths.toSftp(name));
      });
    }, signal);
    return { created: !exists };
  }

  /** Makes the folder, and those it is in, for the user alone. */
  async mkdir(name, signal, seconds) {
    const make = async (ask, folder) => {
      const isThere = () => ask("stat", this.paths.toSftp(folder)).then(isFolder, () => false);
      if (await isThere()) return;
      const parent = this.paths.parent(folder);
      if (parent !== folder) await make(ask, parent);
      await ask("mkdir", this.paths.toSftp(folder), { mode: 0o700 }).then(
        () => this.made.push(folder),
        async (error) => {
          // Somebody else may have been quicker.
          if (!(await isThere())) throw new Error(`The folder ${folder} cannot be made: ${error.message}`);
        },
      );
    };
    await this.use((ask) => make(ask, name), signal, seconds);
  }

  async listDirectory(name, { showHidden, maxEntries = 500 } = {}, signal) {
    const { exists, type } = await this.stat(name, signal);
    if (!exists) throw new Error(`Path not found: ${name}`);
    if (type !== "directory") throw new Error(`Not a directory: ${name}`);
    const all = (await this.use((ask) => ask("readdir", this.paths.toSftp(name)), signal)).filter(({ filename }) => ![".", ".."].includes(filename) && (showHidden !== false || !filename.startsWith(".")));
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
        const all = await ask("readdir", this.paths.toSftp(within ? this.paths.join(root, ...within.split("/")) : root)).catch(() => []);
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
      const file = decode(await ask("readFile", this.paths.toSftp(whole)).catch(() => Buffer.alloc(1)));
      if (!file) return;
      file.text.split(/\r?\n/).some((line, n) => {
        if (is.test(line)) matches.push({ path: relative, fullPath: whole, lineNumber: n + 1, line });
        return matches.length >= most;
      });
    };
    if (type === "file") await this.use((ask) => search(this.paths.name(name), name, ask), signal);
    else {
      await this.walk(name, async ({ relative, folder, ask }) => {
        if (!folder && isOne(relative)) await search(relative, this.paths.join(name, ...relative.split("/")), ask);
        return matches.length >= most;
      }, signal);
    }
    return matches;
  }

  /** The folder and all that is in it. */
  async remove(name, seconds) {
    await this.use(async (ask) => {
      const empty = async (folder) => {
        for (const { filename, attrs } of await ask("readdir", this.paths.toSftp(folder))) {
          if ([".", ".."].includes(filename)) continue;
          const inside = this.paths.join(folder, filename);
          if (isFolder(attrs) && !isLink(attrs)) await empty(inside);
          else {
            const file = this.paths.toSftp(inside);
            // One that is read-only is not deleted everywhere until it can be written to.
            await ask("unlink", file).catch(() => ask("chmod", file, 0o666).then(() => ask("unlink", file)));
          }
        }
        await ask("rmdir", this.paths.toSftp(folder));
      };
      await empty(name);
    }, undefined, seconds);
  }

  /** Sends a file of this computer into a folder there, as a program. Not if it is there already. */
  async put({ name, bytes }, folder, seconds) {
    await this.use(async (ask) => {
      const place = this.paths.toSftp(this.paths.join(folder, name));
      const sizeNow = () => ask("stat", place).then((found) => found.size, () => undefined);
      const isThere = async (size) => size === bytes.length && bytes.equals(await ask("readFile", place).catch(() => Buffer.alloc(0)));
      const size = await sizeNow();
      if (await isThere(size)) return;
      const arriving = this.paths.toSftp(this.paths.join(folder, `${Date.now()}-${name}`));
      await ask("writeFile", arriving, bytes);
      await ask("chmod", arriving, 0o700).catch(() => {});
      // One that runs can be called something else, but not everywhere deleted.
      if (size !== undefined) await ask("unlink", place).catch(() => ask("rename", place, `${arriving}-old`));
      try {
        await ask("rename", arriving, place);
        this.sent.push(place);
      } catch (error) {
        await ask("unlink", arriving).catch(() => {});
        // Another conversation may have been quicker.
        if (!(await isThere(await sizeNow()))) throw error;
      }
    }, undefined, seconds);
  }

  /** Deletes what `put` and `mkdir` have made, unless there is something else in it. */
  async takeBack() {
    await this.use(async (ask) => {
      for (const file of this.sent.splice(0)) await ask("unlink", file).catch(() => {});
      for (const folder of this.made.splice(0).reverse()) await ask("rmdir", this.paths.toSftp(folder)).catch(() => {});
    });
  }
}
