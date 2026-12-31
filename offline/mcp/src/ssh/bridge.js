// The shell on the other computer, kept by a small program there: ssh-bridge, whose source
// says what goes back and forth (offline/bridge/bridge.c), or whatever else the user has that
// does the same. The form says which files it takes, where they go, and how it is started.
import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { expandLocalPath } from "ssh-remote-mcp/dist/config/target.js";
import { pattern } from "./cases.js";
import { expand, macro } from "./macros.js";
import { Channel, missing, Remote } from "./remote.js";
import { said } from "./said.js";
import { limits } from "./settings.js";

/** A message: a letter, the length of each part, and the parts as they are, each with a 0 after it. */
function message(what, ...parts) {
  const all = parts.map((part) => Buffer.from(part));
  const end = Buffer.alloc(1);
  return Buffer.concat([Buffer.from(`${[what, ...all.map(({ length }) => length)].join(" ")}\n`), ...[].concat(...all.map((part) => [part, end]))]);
}

/** The files on this computer, one name a line, in which * stands for anything: `[{ name, bytes }]`. Those without a folder have come with this server. */
function load(names) {
  const found = [];
  for (const line of names.split("\n").map((text) => text.trim()).filter(Boolean)) {
    const file = path.resolve(process.env.SSH_REMOTE_MCP_BRIDGES || __dirname, line[0] === "~" ? expandLocalPath(line) : line);
    const is = pattern(path.basename(file));
    let all = [];
    try {
      all = fs.readdirSync(path.dirname(file)).filter((name) => is.test(name)).sort();
    } catch (error) {
      // There is no such folder.
    }
    if (all.length === 0) throw new Error(`there is no ${line} on this computer`);
    for (const name of all) found.push({ name, bytes: fs.readFileSync(path.join(path.dirname(file), name)) });
  }
  return found;
}

const HASH = "BRIDGEHASH";
/** What another version of it had for its name. */
const hashes = "[0-9a-f]{12}";

/** The files and where they go. Another version has another BRIDGEHASH. */
function placeFor(conn) {
  const { bridgeFiles, bridgeFolder } = conn.janForm;
  const files = load(bridgeFiles);
  const all = createHash("sha256");
  for (const { name, bytes } of files) all.update(`${name} ${bytes.length}\n`).update(bytes);
  const own = { HOME: conn.environment.home, [HASH]: all.digest("hex").slice(0, 12) };
  if (files.length > 0 && macro(bridgeFolder, "HOME") && !own.HOME) throw new Error(said("noHome", { PROBLEM: conn.janProblem }));
  return { files, own, folder: conn.environment.platform.tidy(expand(bridgeFolder.trim(), own)) };
}

/** Puts the files there, and takes away what an earlier version has left. */
async function put(conn, { files, own, folder }) {
  const { platform: paths } = conn.environment;
  const seconds = limits.whileConnecting(20);
  await conn.adapter.mkdir(folder, undefined, seconds);
  for (const file of files) await conn.adapter.put(file, folder, seconds);
  const name = paths.name(conn.janForm.bridgeFolder.trim());
  if (!macro(name, HASH)) return;
  const [before, after] = expand(name, { ...own, [HASH]: "\u0001" }).split("\u0001").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const isOne = new RegExp(`^${before}${hashes}${after}$`);
  const parent = paths.parent(folder);
  const { entries } = await conn.adapter.listDirectory(parent);
  // One that still runs may stay.
  for (const entry of entries) if (isOne.test(entry.name) && entry.name !== paths.name(folder)) await conn.adapter.remove(paths.join(parent, entry.name)).catch(() => {});
}

/** Starts it there, and gives its channel. */
async function open(conn) {
  const place = placeFor(conn);
  // Several of them have an empty line between them.
  const commands = expand(conn.janForm.bridgeStart.trim(), { ...place.own, BRIDGEFOLDER: place.folder }).split(/\n\s*\n/).filter(Boolean);
  if (commands.length === 0) throw new Error(said("bridgeFails", { PROBLEM: "the settings do not say how to start it" }));
  const problems = [];
  const start = async () => {
    // The one that has worked will do so again.
    for (const command of [...new Set([conn.janBridge, ...commands])].filter(Boolean)) {
      const channel = new Channel(conn, command);
      const said = await channel.next("hello");
      if (said) {
        conn.janBridge = command;
        return { channel, files: said[1] };
      }
      channel.abort();
      if (channel.error) throw channel.error;
      problems.push(channel.noise.trim());
    }
    return undefined;
  };
  // As a rule, it is there from the last time. Another version may be in the same place, unless its name says so.
  const isCertain = place.files.length === 0 || macro(conn.janForm.bridgeFolder, HASH);
  const before = isCertain && (await start());
  if (before) return before;
  if (place.files.length > 0) {
    problems.length = 0;
    await put(conn, place).catch(({ message }) => problems.push(`it could not be put there: ${message}`));
    const now = await start();
    if (now) return now;
  }
  throw new Error(said("bridgeFails", { PROBLEM: problems.filter(Boolean).join("; ") || "it does not start" }));
}

export class Bridge extends Remote {
  async open() {
    const { channel, files } = await open(this.conn);
    this.use(channel);
    this.files = files;
    return this;
  }

  tell(...what) {
    this.channel.send(message(...what));
  }

  /** The values of these environment variables there. */
  async environment(names) {
    if (!this.channel) {
      await this.open();
      return this.environment(names).finally(() => this.close());
    }
    for (const name of names) this.tell("Q", name);
    const values = [];
    for (const name of names) values.push([name, (await this.channel.heard("value"))[1]]);
    return Object.fromEntries(values);
  }

  /** A path in ASCII, if there is one for that folder: not every shell can read all characters. */
  async ascii(folder) {
    if (/^[\x20-\x7e]*$/.test(folder)) return folder;
    this.tell("A", folder);
    return (await this.channel.heard("value"))[1];
  }

  async start({ program, parameters, folder, breaking }) {
    if (!program) throw missing();
    this.breaking = breaking;
    this.tell("S", program, parameters.replace(/\s*\r?\n\s*/g, " "), folder || ".");
    const [word, why] = await this.channel.heard("ready", "missing", "failed");
    if (word === "missing") throw missing(program);
    if (word === "failed") throw new Error(`The shell does not start on that computer: ${why}`);
  }

  write({ lines, files }) {
    for (const { name, text } of files) this.tell("F", name, text);
    this.tell("I", lines);
  }
  remove(files) {
    for (const { name } of files) this.tell("D", name);
  }
  endInput() {
    this.tell("E");
  }
  /** Presses Ctrl+C, or does what the user has chosen instead, with the answer at hand to what the shell may ask then. */
  interrupt(answer) {
    const { event, keys } = this.breaking;
    if (answer) this.tell("F", answer.name, answer.text);
    if (event === "keys") this.tell("T", keys.map((key) => key.join(" ")).join("\n"));
    else this.tell(event === "ctrl-break" ? "B" : "C");
  }
  leave() {
    this.channel.send();
  }
  /** Ends the shell now, with all it has started. Says whether that is certain: ssh-bridge ends once it has done so. */
  async kill() {
    this.tell("K");
    return this.close();
  }
}
