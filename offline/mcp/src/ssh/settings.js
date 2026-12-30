// What the user sets for the server in Jan, where there are environment
// variables, but no hosts.json next to them: which computer it connects to, as
// whom, or that the model decides that. Unless it does, it is neither asked for
// the computer nor told which one it is.
import { AsyncLocalStorage } from "async_hooks";
import fs from "fs";
import os from "os";
import path from "path";
import { expandLocalPath, parseSshTarget } from "ssh-remote-mcp/dist/config/target.js";
import page from "./settings-page/page.html";
import texts from "./settings-page/texts.json";
import { presets } from "./terminal.js";
import { here } from "./chats.js";
import { asShown } from "./text.js";

const setting = (name) => (process.env[`SSH_REMOTE_MCP_${name}`] || "").trim();

/** SSH_REMOTE_MCP_MODEL_DECIDES: whether the model says where to connect. */
export const modelDecides = () => /^(true|1|yes|on)$/i.test(setting("MODEL_DECIDES"));

/** What a command has printed, for the model. SSH_REMOTE_MCP_OMIT_CR: whether a carriage return does there what it does in a terminal. */
export const output = (text) => (/^(false|0|no|off)$/i.test(setting("OMIT_CR")) ? text : asShown(text));

// ----------------------------------------------------------------- limits --

/** 23 days, in seconds. A timer of Node.js can take little more, and then fires at once. */
const FOREVER = 2000000;

/** A number of the settings: `usual` if there is none, and `without` for 0, which means no limit. (0 may be usual.) */
function limit(name, usual, without) {
  const value = Number(setting(name) || usual);
  return value > 0 ? Math.min(value, without) : value === 0 ? without : usual || without;
}

/** SSH_REMOTE_MCP_COMMAND_TIMEOUT: the seconds a command may take, and the most the model may ask for. The client need not wait for it: see progress.js. */
const commandSeconds = limit("COMMAND_TIMEOUT", 0, FOREVER);
const mostCommandSeconds = Math.max(commandSeconds, 600);
const inWords = (seconds) => (seconds === FOREVER ? "no limit" : seconds);
/** SSH_REMOTE_MCP_CONNECT_TIMEOUT. OpenSSH takes whole seconds. */
const connectSeconds = Math.ceil(limit("CONNECT_TIMEOUT", 10, FOREVER));
/** SSH_REMOTE_MCP_OUTPUT_KILOBYTES: what is kept of its output, and the most the model may ask for. */
const outputBytes = Math.ceil(limit("OUTPUT_KILOBYTES", 256, Number.MAX_SAFE_INTEGER / 1024) * 1024);
export const limits = {
  commandSeconds,
  mostCommandSeconds,
  commandText: `Stop the command after this many seconds (default: ${inWords(commandSeconds)}, max: ${inWords(mostCommandSeconds)})`,
  outputBytes,
  mostOutputBytes: Math.max(outputBytes, 4 * 1024 * 1024),
  /** SSH_REMOTE_MCP_FILE_TIMEOUT: for what is done with files, instead of the `usual` seconds. */
  fileSeconds: (usual) => limit("FILE_TIMEOUT", usual, FOREVER),
  connectSeconds,
  /** For what belongs to connecting and is quick otherwise. */
  whileConnecting: (usual) => Math.max(usual, connectSeconds),
  /** SSH_REMOTE_MCP_IDLE_TIMEOUT: when a connection nobody uses is closed, together with its shell. */
  idleSeconds: limit("IDLE_TIMEOUT", 0, FOREVER),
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

/** To be called with what every connection resolves to. */
export function noteIdentity({ alias, username, host }) {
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
  const { target, poolKey, ...rest } = result;
  if (rest.connected) delete rest.home; // C:\Users\<name>
  if (rest.jobs) rest.jobs = rest.jobs.map(visible);
  if (rest.warnings) rest.warnings = rest.warnings.map(hide);
  if (rest.fallbackReason) rest.fallbackReason = hide(rest.fallbackReason);
  return rest;
}

/** An error's message for the model, with what can be done about it. */
export function explained(category, message) {
  const text = hide(message);
  if (category !== "AUTH_OR_HOSTKEY_ERROR") return text;
  if (/does not match OpenSSH known_hosts|@revoked/.test(text)) {
    return `${text}. This is not the computer it was before, or it was set up anew. Only the user can tell: if it is all right, they have to remove the old key from the file known_hosts in the folder .ssh of their profile.`;
  }
  if (!/authentication/i.test(text)) return text;
  return modelDecides()
    ? `${text}. If the account has a password, give it to ssh_connect along with the target.`
    : `${text}. Ask the user to check the address, user name and password under Settings > MCP Servers > ssh.`;
}

// ------------------------------------------------------------------ tools --

/** What is said of those that would otherwise ask for the target. */
const DESCRIPTIONS = {
  ssh_connect: "Connect to the other computer, or check the connection to it. The user has set which computer that is. Returns its platform (windows or unix) and the shell. The other tools connect by themselves.",
  ssh_disconnect: "Close the connection to the other computer, together with the shell there and what runs in it.",
  ssh_bg_status: "Check live running status, exit code, and tail/incremental logs of a background job by job_id. Omit job_id to list all tracked background jobs.",
};

const NO_TARGET_YET = "There is no computer yet to send it to: ssh_connect has not been used. Call ssh_upload with the target.";
const NO_TARGET = "The user has not set which computer to connect to. Ask them to enter its address, user name and password under Settings > MCP Servers > ssh.";

/** Jan's mark for a tool that takes the files the user attaches to a message. */
const UPLOADS = "jan/fileUpload";

const PAGE = { mimeType: "text/html;profile=mcp-app", _meta: { "jan/settings": true } };
// A text must not end the script it is in.
const inPage = (value) => JSON.stringify(value).replace(/</g, "\\u003c");
const html = page.replace("/*texts*/{}", () => inPage(texts)).replace("/*presets*/[]", () => inPage(presets));

/** Lets `server` offer its tools as the settings want them, and the page for those. `z` is its zod. */
export function adapt(server, z) {
  server.registerResource("settings", "ui://ssh/settings", { title: "Settings", ...PAGE }, ({ href }) => ({ contents: [{ uri: href, text: html, ...PAGE }] }));
  const add = server.registerTool.bind(server);
  // Where the files of the conversation are, each call says.
  const register = (name, config, handle) =>
    add(name, config, async (args, extra) => {
      const result = await folders.run((extra._meta || {})[UPLOADS] || {}, () => handle(args, extra));
      if (args.target && !result.isError) here().last = args.target;
      return result;
    });
  server.registerTool = (name, { inputSchema, ...config }, handle) => {
    // Which shell there is on the other computer, the settings say.
    const { shell, ...asked } = inputSchema;
    // The shell stays, and so does the folder it is in.
    if (name === "ssh_exec") delete asked.cwd;
    if (name === "ssh_bg_start") asked.cwd = asked.cwd.optional().describe(asked.cwd.description);
    if (name === "ssh_upload") {
      asked.remote_path = asked.remote_path.optional().describe(`${asked.remote_path.description} Default: the name of the file, in the folder of this conversation`);
      config._meta = { [UPLOADS]: { accept: ["*.*"], pathArgument: "local_path" } };
      handle = upload(handle);
    }
    if (modelDecides()) {
      if (name === "ssh_upload") {
        // Jan does not know which computer the model is on.
        asked.target = asked.target.optional().describe(`${asked.target.description} Default: the target used last`);
        return register(name, { ...config, inputSchema: asked }, (args, extra) => {
          const target = args.target || here().last;
          return target ? handle({ ...args, target }, extra) : { isError: true, content: [{ type: "text", text: NO_TARGET_YET }] };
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
    if (name === "ssh_hosts") return undefined;
    const { target, transport, ...rest } = asked;
    return register(name, { ...config, description: DESCRIPTIONS[name] || config.description, inputSchema: rest }, async (args, extra) => {
      const mine = own();
      if (!mine) return { isError: true, content: [{ type: "text", text: NO_TARGET }] };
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
    throw new Error("Files on this computer are out of reach: the user has not set a folder in SSH_REMOTE_MCP_LOCAL_FOLDERS.");
  }
  const isRelative = workFolder && !/^~(?=[\\/]|$)/.test(value) && !path.isAbsolute(value);
  const file = isRelative ? path.resolve(workFolder, value) : expandLocalPath(value);
  if (allowed.some((folder) => isIn(folder, file))) return file;
  throw new Error(`${file} is neither in the work folder of this conversation nor in a folder the user has set in SSH_REMOTE_MCP_LOCAL_FOLDERS. Within reach: ${allowed.join("; ")}`);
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
