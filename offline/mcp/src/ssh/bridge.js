// The shell on the other computer, started by a small program there: ssh-bridge, whose source
// says what goes back and forth (offline/bridge/bridge.c), or whatever else the user has that
// does the same. The form says which files it takes, where they go, and how it is started.
import { createHash, randomBytes } from "crypto";
import fs from "fs";
import path from "path";
import { expandLocalPath } from "ssh-remote-mcp/dist/config/target.js";
import { pattern } from "./cases.js";
import { identityOf } from "./connection.js";
import { expand, macro } from "./macros.js";
import { KEYBOARD, limitsOf, MISSING, NOTHING, processOf, records, shellOf, Talk, temporary } from "./messages.js";
import { Channel, missing, Remote, within } from "./remote.js";
import { said } from "./said.js";
import { limits } from "./settings.js";
import { PIPE } from "./terminal.js";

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

/** A path in ASCII, if there is one: not every shell can read all characters. */
async function inAscii(talk, path) {
  const isAscii = (text) => /^[\x20-\x7e]*$/.test(text);
  if (isAscii(path) || !talk.knows("GetShortPathNameW")) return path;
  const short = await talk.askText("GetShortPathNameW", path).catch(() => path);
  return isAscii(short) ? short : path;
}

/** Where a file with that name goes. The folder has come and goes with the ssh-bridge that stays. */
async function makeFolder(talk) {
  const all = await talk.askText("GetTempPathW");
  const folder = `${all}jan-ssh-${randomBytes(6).toString("hex")}`;
  await talk.ask("CreateDirectoryW", folder, null);
  // Whatever is between a folder and a name there, Windows puts at the end of this one.
  return { folder: await inAscii(talk, folder), between: all.slice(-1) };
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
      Object.assign(one, await makeFolder(one.talk));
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
    const { talk, folder, between } = await residentOn(this.conn);
    Object.assign(this, { files: folder, between });
    if (this.isStarted && this.held.talk !== talk) await this.hold(talk).catch(() => {});
    return talk;
  }
  async renew() {
    await this.resident();
  }

  /** Puts whoever has this connection into a job, and with that all it starts. It all ends with the one that stays. */
  async hold(talk) {
    const held = { talk };
    this.held = held;
    const [process, job] = await Promise.all([talk.ask("OpenProcess", ...processOf(this.talk.id)), talk.ask("CreateJobObjectW", null, null)]);
    Object.assign(held, { process: process.value, job: job.value });
    const all = [talk.ask("SetInformationJobObject", held.job, ...limitsOf(true)), talk.ask("AssignProcessToJobObject", held.job, held.process)];
    if (talk.knows("RegisterWaitForSingleObject")) {
      // Not every SSH server says that a shell has ended as long as something it has started prints.
      talk.waits.set(held.process, () => this.channel.exited());
      const [INFINITE, WT_EXECUTEONLYONCE] = [-1, 8];
      all.push(talk.ask("RegisterWaitForSingleObject", held.process, 0, held.process, INFINITE, WT_EXECUTEONLYONCE).then(({ output }) => (held.wait = output.readUInt32LE(0))));
    }
    await Promise.all(all);
  }

  /** Lets go of it. What is still there may stay, unless `isOver`. */
  async letGo(isOver) {
    const { talk, process, job, wait } = this.held || {};
    if (!job) return;
    this.held = { talk };
    talk.waits.delete(process);
    const all = [talk.ask(...(isOver ? ["TerminateJobObject", job, 1] : ["SetInformationJobObject", job, ...limitsOf(false)]))];
    if (wait) all.push(talk.ask("UnregisterWait", wait));
    all.push(talk.ask("CloseHandle", job), talk.ask("CloseHandle", process));
    await Promise.all(all.map((one) => one.catch(() => {})));
  }

  /** The values of these environment variables there. */
  async environment(names) {
    const values = {};
    const talk = await this.resident();
    for (const name of names) {
      values[name] = await talk.askText("GetEnvironmentVariableW", name).catch((error) => {
        if (error.windowsError) return "";
        throw error;
      });
    }
    return values;
  }

  async ascii(folder) {
    return inAscii(await this.resident(), folder);
  }

  async start({ program, parameters, folder, breaking }) {
    if (!program) throw missing();
    this.breaking = breaking;
    const { channel, talk } = this;
    channel.exact = (code) => this.exitCode(code);
    try {
      await this.hold(await this.resident());
      // STD_INPUT_HANDLE and STD_OUTPUT_HANDLE: the connection itself.
      const [input, output] = await Promise.all([-10, -11].map(async (which) => (await talk.ask("GetStdHandle", which)).value));
      const shell = { program, parameters: parameters.replace(/\s*\r?\n\s*/g, " "), folder, input, output };
      if (parameters.includes(PIPE)) {
        shell.parameters = shell.parameters.split(PIPE).join(input);
        shell.input = (await talk.ask("CreateFileW", ...NOTHING)).value;
      }
      const HANDLE_FLAG_INHERIT = 1;
      const all = [input, output].map((handle) => talk.ask("SetHandleInformation", handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT));
      const started = await Promise.all([talk.ask("CreateProcessW", ...shellOf(shell)), ...all]);
      this.id = started[0].output.readUInt32LE(8);
    } catch (error) {
      await this.letGo();
      if (MISSING.includes(error.windowsError)) throw missing(program);
      if (error.windowsError) throw new Error(`The shell does not start on that computer: ${error.message}`);
      throw error;
    }
    this.isStarted = true;
    this.use(channel);
    if (talk.held.length > 0) this.onData(talk.held);
    // What goes on there after its end is no longer for anybody here. If only the connection has ended, so is the shell.
    channel.closed.then(() => this.letGo(channel.code === undefined)).catch(() => {});
  }

  /** On Windows, the one that waits for the shell ends with the same exit code, which not every SSH server passes on as it is. */
  async exitCode(said) {
    const { talk, process } = this.held || {};
    if (!process || !talk.knows("GetExitCodeProcess")) return said;
    const STILL_ACTIVE = 259;
    let exact = STILL_ACTIVE;
    await within(limits.leaveMilliseconds, talk.ask("GetExitCodeProcess", process).then(({ output }) => (exact = output.readInt32LE(0)), () => {}));
    return exact === STILL_ACTIVE ? said : exact;
  }

  async save(name, text) {
    const talk = await this.resident();
    const file = (await talk.ask("CreateFileW", ...temporary(`${this.files}${this.between}${name}`))).value;
    const bytes = Buffer.from(text);
    await Promise.all([talk.ask("WriteFile", file, bytes, bytes.length, null), talk.ask("CloseHandle", file)]);
  }
  /** The files have to be there before the shell reads of them. */
  write({ lines, files }) {
    this.after(async () => {
      for (const { name, text } of files) await this.save(name, text);
      this.channel.send(lines);
    });
  }
  remove(files) {
    for (const { name } of files) this.after(async () => (await this.resident()).ask("DeleteFileW", `${this.files}${this.between}${name}`).catch(() => {}));
  }
  endInput() {
    this.after(() => this.channel.send());
  }
  /** Presses Ctrl+C, or does what the user has chosen instead, with the answer at hand to what the shell may ask then. */
  async interrupt(answer) {
    const { event, keys } = this.breaking;
    if (answer) await this.save(answer.name, answer.text);
    const talk = await this.resident();
    await talk.alone(async () => {
      // It may have come with one of its own.
      talk.ask("FreeConsole").catch(() => {});
      const isThere = talk.ask("AttachConsole", this.id);
      if (event !== "keys") return Promise.all([isThere, talk.ask("GenerateConsoleCtrlEvent", event === "ctrl-break" ? 1 : 0, 0), talk.ask("FreeConsole")]);
      await isThere;
      try {
        const { value: keyboard } = await talk.ask("CreateFileW", ...KEYBOARD);
        return await Promise.all([talk.ask("WriteConsoleInputW", keyboard, records(keys), keys.length), talk.ask("CloseHandle", keyboard)]);
      } finally {
        await talk.ask("FreeConsole").catch(() => {});
      }
    });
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
    await this.resident().catch(() => {});
    const { talk, process, job } = this.held;
    let isGone = !job;
    if (job) {
      const WAIT_OBJECT_0 = 0;
      const all = [talk.ask("TerminateJobObject", job, 1), talk.ask("WaitForSingleObject", process, limits.leaveMilliseconds)];
      isGone = await Promise.all(all).then(
        ([, { value }]) => value === WAIT_OBJECT_0,
        () => false,
      );
    }
    if (isGone) await within(limits.leaveMilliseconds, this.channel.closed);
    this.channel.abort();
    return isGone;
  }
}
