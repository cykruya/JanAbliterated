// What the user sets for the server in Jan, where there are environment
// variables, but no hosts.json next to them: which computer it connects to, as
// whom, or that the model decides that. Unless it does, it is neither asked for
// the computer nor told which one it is.
import { AsyncLocalStorage } from "async_hooks";
import fs from "fs";
import os from "os";
import path from "path";
import { expandLocalPath, parseSshTarget } from "ssh-remote-mcp/dist/config/target.js";
import { withNote } from "../lib/said.js";
import { otherwise } from "./cases.js";
import { here } from "./chats.js";
import { admit, choose, settingsFor } from "./connection.js";
import { said } from "./said.js";
import { address } from "./settings-page.js";
import texts from "./settings-page/texts.json";
import { note } from "./terminal.js";
import { asShown } from "./text.js";

// They can change at any time: see main.js.
export const setting = (name) => (process.env[`SSH_REMOTE_MCP_${name}`] || "").trim();

/** SSH_REMOTE_MCP_MODEL_DECIDES: whether the model says where to connect. */
export const modelDecides = () => /^(true|1|yes|on)$/i.test(setting("MODEL_DECIDES"));

/** What a command has printed, for the model. SSH_REMOTE_MCP_OMIT_CR: whether a carriage return does there what it does in a terminal. */
export const output = (text) => (/^(false|0|no|off)$/i.test(setting("OMIT_CR")) ? text : asShown(text));

/** SSH_REMOTE_MCP_NEW_COMPUTERS: "refuse" for those whose key is not known yet. Otherwise .ssh/config says, whose StrictHostKeyChecking is `configured`. */
export const strictness = (configured) => (setting("NEW_COMPUTERS").toLowerCase() === "refuse" ? "yes" : configured);

/** SSH_REMOTE_MCP_SEARCH_SKIPS: the names of folders that are not searched. */
export const isSkipped = (name) => (process.env.SSH_REMOTE_MCP_SEARCH_SKIPS === undefined ? ".git node_modules" : setting("SEARCH_SKIPS")).split(/[\s,;]+/).includes(name);

// ----------------------------------------------------------------- limits --

/** 23 days, in seconds. A timer of Node.js can take little more, and then fires at once. */
const FOREVER = 2000000;

/** A number of the settings: `usual` if there is none, and `without` for 0, which means no limit. (0 may be usual.) */
function limit(name, usual, without) {
  const value = Number(setting(name) || usual);
  return value > 0 ? Math.min(value, without) : value === 0 ? without : usual || without;
}

/** A pause, in milliseconds. Here, 0 is one without a wait. */
function pause(name, usual) {
  const value = Number(setting(name) || usual);
  return value >= 0 ? Math.min(value, FOREVER * 1000) : usual;
}

const inWords = (seconds) => (seconds === FOREVER ? "no limit" : seconds);
export const limits = {
  /** SSH_REMOTE_MCP_MOST_SHELLS: how many a conversation may have open at the same time. */
  get mostShells() {
    return limit("MOST_SHELLS", 10, Infinity);
  },
  /** SSH_REMOTE_MCP_COMMAND_TIMEOUT: the seconds a command may take, and the most the model may ask for. The client need not wait for it: see progress.js. */
  get commandSeconds() {
    return limit("COMMAND_TIMEOUT", 0, FOREVER);
  },
  get mostCommandSeconds() {
    return limits.commandSeconds;
  },
  get commandText() {
    return `Stop the command after this many seconds (default: ${inWords(limits.commandSeconds)}, max: ${inWords(limits.mostCommandSeconds)})`;
  },
  /** SSH_REMOTE_MCP_OUTPUT_KILOBYTES: what is kept of its output, and the most the model may ask for. */
  get outputBytes() {
    return Math.ceil(limit("OUTPUT_KILOBYTES", 256, Number.MAX_SAFE_INTEGER / 1024) * 1024);
  },
  get mostOutputBytes() {
    return limits.outputBytes;
  },
  /** SSH_REMOTE_MCP_FILE_TIMEOUT: for what is done with files, instead of the `usual` seconds. */
  fileSeconds: (usual) => limit("FILE_TIMEOUT", usual, FOREVER),
  /** SSH_REMOTE_MCP_CONNECT_TIMEOUT. OpenSSH takes whole seconds. */
  get connectSeconds() {
    return Math.ceil(limit("CONNECT_TIMEOUT", 10, FOREVER));
  },
  /** For what belongs to connecting and is quick otherwise. */
  whileConnecting: (usual) => Math.max(usual, limits.connectSeconds),
  /** SSH_REMOTE_MCP_SILENCE_TIMEOUT: how long the other computer may not answer at all before the connection counts as lost. Without it, .ssh/config says so, or it is 45 seconds. */
  get silenceSeconds() {
    return setting("SILENCE_TIMEOUT") ? limit("SILENCE_TIMEOUT", 45, FOREVER) : undefined;
  },
  /** SSH_REMOTE_MCP_INTERRUPT_TIMEOUT: how long a command may take to end after Ctrl+C when its time is up. Its shell ends with it then. */
  get interruptSeconds() {
    return limit("INTERRUPT_TIMEOUT", 5, FOREVER);
  },
  /** SSH_REMOTE_MCP_TERMINATOR_MILLISECONDS: how long to wait for what may come after the terminator, such as a prompt, so that it is not taken for output of the next command. */
  get terminatorMilliseconds() {
    return pause("TERMINATOR_MILLISECONDS", 200);
  },
  /** SSH_REMOTE_MCP_END_MILLISECONDS: how long the rest of the output may take after the shell itself has ended. */
  get endMilliseconds() {
    return pause("END_MILLISECONDS", 1000);
  },
  /** SSH_REMOTE_MCP_LEAVE_MILLISECONDS: how long a shell has for ending by itself when it is no longer needed, and one that is ended by force for being gone. */
  get leaveMilliseconds() {
    return pause("LEAVE_MILLISECONDS", 3000);
  },
  /** SSH_REMOTE_MCP_IDLE_TIMEOUT: when the connections to a computer nobody uses are closed, together with the shells there. */
  get idleSeconds() {
    return limit("IDLE_TIMEOUT", 0, FOREVER);
  },
};

/** The one computer and account of the settings, or undefined. */
function own() {
  const address = setting("HOST").replace(/^ssh:\/\//i, "").replace(/\/+$/, "");
  const at = address.lastIndexOf("@");
  const user = setting("USER") || address.slice(0, Math.max(at, 0));
  let host = address.slice(at + 1);
  if (!host) return undefined;
  if (host.split(":").length > 2 && !host.startsWith("[")) host = `[${host}]`; // IPv6
  return { user, host: host.replace(/^\[(.*)\].*|:\d*$/, "$1"), target: user ? `${user}@${host}` : host };
}

/** Where all tools connect to, unless the model says so each time. */
export const onlyTarget = () => (modelDecides() ? undefined : (own() || {}).target);

// -------------------------------------------------------------- passwords --

/** The passwords the model has given, by target. In memory only. */
const given = new Map();

/** The password for an endpoint as in hosts-policy.js, and that of its key. */
export function secretsFor({ alias, username, host, port }) {
  if (!modelDecides()) {
    // Not for the computers on the way there.
    const mine = own();
    return mine && alias === mine.target ? { password: process.env.SSH_REMOTE_MCP_PASSWORD, passphrase: process.env.SSH_REMOTE_MCP_PASSPHRASE } : {};
  }
  for (const [target, password] of given) {
    const asked = parseSshTarget(target);
    const isSame = asked.host.toLowerCase() === host.toLowerCase() && (asked.port || 22) === port && (!asked.username || asked.username === username);
    if (target === alias || isSame) return { password };
  }
  return {};
}

// -------------------------------------------- what the model does not see --

/** The names of the computers there have been, and the accounts on them. */
const names = new Set();
const users = new Set();

/** To be called with what every connection resolves to, before it is made. */
export function noteIdentity(identity) {
  const { alias, username, host } = identity;
  admit(identity);
  for (const name of [host, parseSshTarget(alias).host]) names.add(name);
  users.add(username);
}

const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const oneOf = (texts) => [...texts].filter(Boolean).sort((a, b) => b.length - a.length).map(literal).join("|");

/** `text` without the address of the computer and the name of the account. */
function hide(text) {
  if (modelDecides() || typeof text !== "string") return text;
  const mine = own();
  if (mine) {
    names.add(mine.host);
    users.add(mine.user);
  }
  let result = text.split(os.homedir()).join("~");
  if (names.size > 0) {
    const user = `(?:(?:${[oneOf(users), `[^\\s"'@]+`].filter(Boolean).join("|")})@)?`;
    result = result.replace(new RegExp(`(?<![\\w.-])${user}\\[?(?:${oneOf(names)})\\]?(?::\\d+)?(?![\\w-]|\\.\\w)`, "gi"), "the computer");
  }
  // connect ECONNREFUSED 192.0.2.1:22
  return result.replace(/\b(E(?:CONN|TIMEDOUT|HOST|NET|ADDR)[A-Z]*) \S+/g, "$1");
}

/** What a tool returns as JSON, without the same. */
export function visible(result) {
  if (modelDecides()) return result;
  const { target, poolKey, folder, sftpBeginsIn, ...rest } = result; // C:\Users\<name>
  if (rest.warnings) rest.warnings = rest.warnings.map(hide);
  if (rest.fallbackReason) rest.fallbackReason = hide(rest.fallbackReason);
  return rest;
}

/** An error's message for the model, with what can be done about it. */
export function explained(category, message) {
  const text = hide(message);
  if (category !== "AUTH_OR_HOSTKEY_ERROR") return text;
  if (/does not match OpenSSH known_hosts|@revoked/.test(text)) {
    return withNote(`${text}.`, said("otherComputer"));
  }
  if (!/authentication/i.test(text)) return text;
  return withNote(`${text}.`, said(modelDecides() ? "wrongLoginOfModel" : "wrongLogin"));
}

// ------------------------------------------------------------------ tools --

/** What is said of those that would otherwise ask for the target. */
const DESCRIPTIONS = {
  ssh_connect: "Connect to the other computer, or check the connection to it. The user has set which computer that is. Returns what is known of the shell there. The other tools connect by themselves.",
  ssh_probe: "Run a command on the other computer as the SSH server does it, without a shell that stays, to find out what kind of computer it is. For one the user has no settings for yet: then ssh_connect needs them from you.",
  ssh_disconnect: "Close the connections to the other computer, together with the shells there and what runs in them.",
};


/** Jan's mark for a tool that takes the files the user attaches to a message. */
const UPLOADS = "jan/fileUpload";
/** The part of the description that comes from the settings: Jan lets the user edit the rest. */
const NOTE = "jan/note";

/** Lets `server` offer its tools as the settings want them, and the page for those. `z` is its zod. */
export function adapt(server, z) {
  if (address) server.server.registerCapabilities({ experimental: { "jan/settings": { url: address } } });
  const add = server.registerTool.bind(server);
  // Where the files of the conversation are, each call says.
  const register = (name, config, handle) =>
    add(name, config, async (args, extra) => {
      const result = await folders.run((extra._meta || {})[UPLOADS] || {}, () => handle(args, extra));
      if (args.target && !result.isError) here().last = args.target;
      return result;
    });
  server.registerTool = (name, { inputSchema, ...config }, handle) => {
    const asked = { ...inputSchema };
    if (name === "ssh_hosts" && !modelDecides()) return undefined;
    const instructions = name === "ssh_RunCommand" && note(onlyTarget());
    if (instructions) config._meta = { [NOTE]: instructions };
    if (name === "ssh_upload") {
      asked.remote_path = asked.remote_path.optional().describe(`${asked.remote_path.description} Default: the name of the file, in the folder of this conversation`);
      config._meta = { [UPLOADS]: { accept: ["*.*"], pathArgument: "local_path" } };
      handle = upload(handle);
    }
    if (name === "ssh_connect" && otherwise() === "model") {
      asked.settings = settingsFor(z, texts.en);
      const connect = handle;
      handle = ({ settings, ...args }, extra) => {
        if (settings) choose(args.target, settings);
        return connect({ ...args, reconnect: args.reconnect || Boolean(settings) }, extra);
      };
    }
    if (!asked.target) return register(name, { ...config, inputSchema: asked }, handle);
    if (modelDecides()) {
      if (name === "ssh_upload") {
        // Jan does not know which computer the model is on.
        asked.target = asked.target.optional().describe(`${asked.target.description} Default: the target used last`);
        return register(name, { ...config, inputSchema: asked }, (args, extra) => {
          const target = args.target || here().last;
          return target ? handle({ ...args, target }, extra) : { isError: true, content: [{ type: "text", text: said("noComputerYet") }] };
        });
      }
      if (name !== "ssh_connect") return register(name, { ...config, inputSchema: asked }, handle);
      asked.password = z.string().optional().describe("Password of the account. Needed once for each target, unless an SSH key logs in there");
      return register(name, { ...config, inputSchema: asked }, ({ password, ...args }, extra) => {
        const isNew = password !== undefined && given.get(args.target) !== password;
        if (isNew) given.set(args.target, password);
        return handle({ ...args, reconnect: args.reconnect || isNew }, extra);
      });
    }
    const { target, transport, ...rest } = asked;
    return register(name, { ...config, description: DESCRIPTIONS[name] || config.description, inputSchema: rest }, async (args, extra) => {
      const mine = own();
      if (!mine) return { isError: true, content: [{ type: "text", text: said("noComputer") }] };
      return handle({ ...args, target: mine.target }, extra);
    });
  };
  return server;
}

// ------------------------------------------------ files on this computer --

/** What Jan says of the conversation a call is from: its workFolder and its uploadFolder. */
const folders = new AsyncLocalStorage();

/** Where a path really leads, whether or not it exists already. */
function real(file) {
  try {
    return fs.realpathSync.native(file);
  } catch (error) {
    const parent = path.dirname(file);
    if (error.code !== "ENOENT" || parent === file) throw error;
    return path.join(real(parent), path.basename(file));
  }
}

/** Whether `file` is `folder` or in it, wherever links lead. */
function isIn(folder, file) {
  const within = path.relative(real(folder), real(file));
  return within !== ".." && !within.startsWith(`..${path.sep}`) && !path.isAbsolute(within);
}

/**
 * The path of a file on this computer to send or to save. It is in the work
 * folder of the conversation or in one of SSH_REMOTE_MCP_LOCAL_FOLDERS: with
 * all of the user's files in reach, a model that may only use SSH could read
 * their keys, or write to the Startup folder.
 */
export function localPath(value) {
  const { workFolder } = folders.getStore() || {};
  const allowed = setting("LOCAL_FOLDERS").split(";").map((folder) => folder.trim()).filter(Boolean).map(expandLocalPath);
  if (workFolder) allowed.unshift(workFolder);
  if (allowed.length === 0) {
    throw new Error(said("noFolders"));
  }
  const isRelative = workFolder && !/^~(?=[\\/]|$)/.test(value) && !path.isAbsolute(value);
  const file = isRelative ? path.resolve(workFolder, value) : expandLocalPath(value);
  if (allowed.some((folder) => isIn(folder, file))) return file;
  throw new Error(said("otherFolder", { PATH: file, FOLDERS: allowed.join("; ") }));
}

/**
 * ssh_upload, for files the user attaches as well: without a `remote_path`,
 * they go to the folder of the conversation under a name that is free there. The copy Jan made
 * for that is gone once the file has arrived, whoever sent it on its way.
 */
const upload = (handle) => async ({ remote_path, ...args }, extra) => {
  const { uploadFolder } = folders.getStore() || {};
  let file;
  try {
    file = localPath(args.local_path);
  } catch (error) {
    // The tool says so itself.
  }
  const isCopy = Boolean(file && uploadFolder && fs.existsSync(uploadFolder) && isIn(uploadFolder, file) && fs.statSync(file).isFile());
  if (isCopy) args.verify_checksum = true;
  const { name, ext } = path.parse(args.local_path);
  for (let n = 1; ; n++) {
    const destination = remote_path || `${name}${n > 1 ? ` (${n})` : ""}${ext}`;
    const result = await handle({ ...args, remote_path: destination }, extra);
    const [{ text }] = result.content;
    if (result.isError) {
      if (!remote_path && n < 100 && /\bfile already exists\b/i.test(text)) continue;
      return result;
    }
    const { localPath: sent, ...answer } = JSON.parse(text);
    if (!path.win32.isAbsolute(destination)) answer.remotePath = destination; // C:\Users\<name>
    if (isCopy) fs.unlinkSync(file);
    else answer.localPath = sent;
    return { ...result, content: [{ type: "text", text: JSON.stringify(answer, null, 2) }] };
  }
};
