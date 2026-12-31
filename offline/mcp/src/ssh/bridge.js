// The shell on the other computer, started by a small program there: ssh-bridge, whose source
// says what goes back and forth (offline/bridge/bridge.c), or whatever else the user has that
// does the same. The form says which files it takes, where they go, and how it is started.
import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { expandLocalPath } from "ssh-remote-mcp/dist/config/target.js";
import { pattern } from "./cases.js";
import { identityOf } from "./connection.js";
import { expand, macro } from "./macros.js";
import { exitCodeIn, MISSING, records, shellOf, Talk } from "./messages.js";
import { Channel, missing, Remote, within } from "./remote.js";
import { said } from "./said.js";
import { limits } from "./settings.js";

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

const FILE = "BRIDGEFILE";
const HASH = "BRIDGEHASH";
/** What another version of it had for its name. */
const hashes = "[0-9a-f]{12}";

/** The files and where they go. Another version has another BRIDGEHASH. */
function placeFor(conn) {
  const { bridgeFiles, bridgeFolder } = conn.janForm;
  const files = load(bridgeFiles);
  const all = createHash("sha256");
  for (const { name, bytes } of files) all.update(`${name} ${bytes.length}\n`).update(bytes);
  const own = { HOME: conn.environment.home, [HASH]: all.digest("hex").slice(0, 12), [FILE]: files.length > 0 ? files[0].name : "" };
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

/** Starts it there, over the connection of `client`, and says hello. */
async function open(conn, client) {
  const place = placeFor(conn);
  // Several of them have an empty line between them.
  const commands = expand(conn.janForm.bridgeStart.trim(), { ...place.own, BRIDGEFOLDER: place.folder }).split(/\n\s*\n/).filter(Boolean);
  if (commands.length === 0) throw new Error(said("bridgeFails", { PROBLEM: "the settings do not say how to start it" }));
  const problems = [];
  const start = async () => {
    // The one that has worked will do so again.
    for (const command of [...new Set([conn.janBridge, ...commands])].filter(Boolean)) {
      const channel = new Channel({ client }, command, { isShell: true });
      const talk = new Talk(channel);
      try {
        if (await talk.hello()) {
          conn.janBridge = command;
          return talk;
        }
      } catch ({ message }) {
        problems.push(message);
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

// -------------------------------------------------------- the one that stays --

/** By computer and account, and by what the form says of ssh-bridge. */
const residents = new Map();

/** The connection of `client` no longer needs one that stays. The last one that says so ends it. */
export async function letGo(client) {
  for (const [key, one] of [...residents]) {
    if (!one.users.delete(client)) continue;
    // One that was lost may never say so.
    for (const user of [...one.users]) if (!user.isConnected()) one.users.delete(user);
    if (one.users.size > 0) continue;
    residents.delete(key);
    await one.ready.catch(() => {});
    if (one.talk) {
      one.talk.channel.send();
      await within(limits.leaveMilliseconds, one.talk.channel.closed);
    }
    if (one.client) await one.client.dispose().catch(() => {});
  }
}

/** The ssh-bridge that stays on the computer of `conn`, for all conversations. It is there as long as any of the connections is that has asked for it, and has a connection of its own. */
async function residentOn(conn) {
  const { username, host, port } = identityOf(conn);
  const { bridgeFiles, bridgeFolder, bridgeStart } = conn.janForm;
  const key = JSON.stringify([username, host, port, bridgeFiles, bridgeFolder, bridgeStart]);
  let one = residents.get(key);
  if (!one || (one.talk && one.talk.channel.isClosed)) {
    one = { users: one ? one.users : new Set() };
    residents.set(key, one);
    one.ready = (async () => {
      one.client = await conn.janPool.another(conn);
      one.talk = await open(conn, one.client);
      one.talk.channel.closed.then(() => one.client.dispose()).catch(() => {});
      one.folder = await one.talk.askText("GetTempFolder");
    })();
  }
  const { client } = conn;
  if (!one.users.has(client)) {
    one.users.add(client);
    const dispose = client.dispose.bind(client);
    client.dispose = async (...args) => {
      await letGo(client);
      return dispose(...args);
    };
  }
  try {
    await one.ready;
  } catch (error) {
    if (residents.get(key) === one) residents.delete(key);
    if (one.client) await one.client.dispose().catch(() => {});
    throw error;
  }
  return one;
}

// ------------------------------------------------------------------ a shell --

/** One that is there until its connection is handed over to the shell. From then on, nobody is between that and this, and whatever else there is to be done, the one that stays does. */
export class Bridge extends Remote {
  async open() {
    await this.resident();
    this.talk = await open(this.conn, this.conn.client);
    this.channel = this.talk.channel;
    return this;
  }

  /** The one that stays. If that is another one than before, it does not know of the shell yet. */
  async resident() {
    const { talk, folder } = await residentOn(this.conn);
    this.files = folder;
    if (this.isStarted && this.watcher !== talk) {
      this.watcher = talk;
      await talk.ask("WatchProcess", this.id, 1);
    }
    return talk;
  }
  async renew() {
    await this.resident();
  }
  async ask(...what) {
    return (await this.resident()).ask(...what);
  }

  /** The values of these environment variables there. */
  async environment(names) {
    const values = {};
    const talk = await this.resident();
    for (const name of names) {
      values[name] = await talk.askText("GetEnvironmentVariable", name).catch((error) => {
        if (error.windowsError) return "";
        throw error;
      });
    }
    return values;
  }

  /** A path in ASCII, if there is one for that folder: not every shell can read all characters. */
  async ascii(folder) {
    return /^[\x20-\x7e]*$/.test(folder) ? folder : (await this.resident()).askText("GetShortPathName", folder);
  }

  async start({ program, parameters, folder, breaking }) {
    if (!program) throw missing();
    this.breaking = breaking;
    try {
      const information = await this.talk.ask("StartProcess", ...shellOf(program, parameters.replace(/\s*\r?\n\s*/g, " "), folder));
      this.id = information.readUInt32LE(8);
    } catch (error) {
      if (MISSING.includes(error.windowsError)) throw missing(program);
      if (error.windowsError) throw new Error(`The shell does not start on that computer: ${error.message}`);
      throw error;
    }
    this.isStarted = true;
    const { channel, talk } = this;
    // Not every SSH server passes the exit code on, so whoever waits for the shell says it as well.
    channel.onNoise = (all) => {
      const code = exitCodeIn(all);
      if (code !== undefined) channel.end(code);
    };
    this.use(channel);
    if (talk.held.length > 0) this.onData(talk.held);
    // What goes on there after its end is no longer for anybody here. If only the connection has ended, so is the shell.
    channel.closed.then(() => (channel.code === undefined && !this.isKilled ? this.ask("TerminateProcess", this.id, 1, 1, 0) : this.ask("WatchProcess", this.id, 0))).catch(() => {});
    // It may have ended already.
    await this.resident().catch(() => {});
  }

  /** The files have to be there before the shell reads of them. */
  write({ lines, files }) {
    this.after(async () => {
      for (const { name, text } of files) await this.ask("SaveFile", name, Buffer.from(text));
      this.channel.send(lines);
    });
  }
  remove(files) {
    for (const { name } of files) this.after(() => this.ask("DeleteFile", name).catch(() => {}));
  }
  endInput() {
    this.after(() => this.channel.send());
  }
  /** Presses Ctrl+C, or does what the user has chosen instead, with the answer at hand to what the shell may ask then. */
  async interrupt(answer) {
    const { event, keys } = this.breaking;
    if (answer) await this.ask("SaveFile", answer.name, Buffer.from(answer.text));
    if (event === "keys") await this.ask("WriteConsoleInput", this.id, records(keys));
    else await this.ask("GenerateConsoleCtrlEvent", this.id, event === "ctrl-break" ? 1 : 0);
  }
  leave() {
    this.channel.send();
  }
  /** One that does not end by itself is ended. */
  async close() {
    return (await super.close(true)) || this.kill();
  }
  /** Ends the shell now, with all it has started. Says whether that is certain. */
  async kill() {
    this.isKilled = true;
    const isGone = await this.ask("TerminateProcess", this.id, 1, 1, limits.leaveMilliseconds).then(
      () => true,
      () => false,
    );
    if (isGone) await within(limits.leaveMilliseconds, this.channel.closed);
    this.channel.abort();
    return isGone;
  }
}
