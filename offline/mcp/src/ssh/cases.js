// Which computer is talked to in which way. This server knows no system and no shell: the
// user has cases for it, each with the addresses it is for and a form that says all there is
// to know. The first case with the address of the computer counts. If there is none, the
// user has chosen what happens: the connection is refused, some of the cases are tried one
// after the other, or the model fills in the form.
import { FIRST, presets as suggested } from "./presets.js";

const PREFIX = "SSH_REMOTE_MCP_";

/** The fields of the form, each with the end of the variable that holds it: SSH_REMOTE_MCP_CASE_1_SHELL. */
export const FIELDS = {
  shell: "SHELL",
  parameters: "PARAMETERS",
  initialize: "INITIALIZE",
  writeToFile: "WRITE_TO_FILE",
  commandExt: "COMMANDEXT",
  lineEnd: "LINE_END",
  prefix: "PREFIX",
  postfix: "POSTFIX",
  terminator: "TERMINATOR",
  breakEvent: "BREAK_EVENT",
  breakKeys: "BREAK_KEYS",
  interrupt: "INTERRUPT",
  instructions: "INSTRUCTIONS",
  connection: "CONNECTION",
  bridgeFiles: "BRIDGE_FILES",
  bridgeFolder: "BRIDGE_FOLDER",
  bridgeStart: "BRIDGE_START",
  terminalStart: "TERMINAL_START",
  relayStart: "RELAY_START",
  channelStart: "CHANNEL_START",
  environmentStart: "ENVIRONMENT_START",
  separator: "SEPARATOR",
  wholePaths: "WHOLE_PATHS",
  sftpPath: "SFTP_PATH",
  sftpStart: "SFTP_START",
  chatFolder: "CHAT_FOLDER",
};

const joined = (preset) => Object.fromEntries(Object.keys(FIELDS).map((field) => [field, [].concat(preset[field] === undefined ? "" : preset[field]).join("\n")]));

/** What the settings page suggests: `[{ id, name, form }]`. */
export const presets = suggested.map((preset) => ({ id: preset.id, name: preset.name, form: joined(preset) }));
const presetFor = (id) => presets.find((preset) => preset.id === id).form;

const value = (name) => process.env[`${PREFIX}${name}`];
const isOn = (text) => /^\s*(true|1|yes|on)\s*$/i.test(text || "");

/** `[{ name, address, isTried, form }]`. SSH_REMOTE_MCP_CASES is how many the user has. */
export function allCases() {
  if (value("CASES") === undefined) return FIRST.map(([name, preset]) => ({ name, address: "", isTried: true, form: presetFor(preset) }));
  return Array.from({ length: Math.min(Number(value("CASES")) || 0, 1000) }, (none, at) => {
    const of = (name) => value(`CASE_${at + 1}_${name}`) || "";
    return { name: of("NAME") || String(at + 1), address: of("ADDRESS"), isTried: isOn(of("TRY")), form: Object.fromEntries(Object.entries(FIELDS).map(([field, name]) => [field, of(name)])) };
  });
}

/** SSH_REMOTE_MCP_OTHERWISE: what to do with a computer that no case is for: "try", "refuse" or "model". */
export const otherwise = () => {
  const how = (value("OTHERWISE") || "").trim().toLowerCase();
  return ["refuse", "model"].includes(how) ? how : "try";
};

// -------------------------------------------------------------- addresses --

const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A pattern as a regular expression: * stands for any characters, and ? for one. */
export const pattern = (text) => new RegExp(`^${text.split("*").map((part) => part.split("?").map(literal).join("[^]")).join("[^]*")}$`, "i");

const split = (text) => {
  const at = text.lastIndexOf("@");
  const [, bracketed, plain, port] = /^(?:\[([^\]]*)\]|(.*?))(?::([\d*?]+))?$/.exec(text.slice(at + 1)) || [];
  // An IPv6 address has colons of its own.
  const isLong = !bracketed && text.slice(at + 1).split(":").length > 2;
  return { user: text.slice(0, Math.max(at, 0)), host: isLong ? text.slice(at + 1) : bracketed || plain || "", port: isLong ? "" : port || "" };
};

/** Whether one of the addresses, `[user@]host[:port]` with patterns in it, is that of this computer. */
function isFor({ address }, { alias, username, host, port }) {
  const called = split(alias);
  return address.split(/[\s,;]+/).filter(Boolean).some((text) => {
    const wanted = split(text);
    const fits = (part, ...names) => !part || names.some((name) => name && pattern(part).test(name));
    return wanted.host && fits(wanted.host, host, called.host) && fits(wanted.user, username, called.user) && fits(wanted.port, String(port || 22));
  });
}

/** The case for a computer, by `{ alias, username, host, port }`: how it was called, and what that has come to. */
export const caseFor = (identity) => allCases().find((one) => isFor(one, identity));

/** Those it could be before anybody has asked what the address comes to, or for any computer if there is no `target`. */
export function likely(target) {
  const own = target && caseFor({ alias: target, username: split(target).user, ...split(target) });
  if (own) return [own];
  return allCases().filter(({ address, isTried }) => (!target && address.trim()) || (isTried && otherwise() === "try"));
}

// ------------------------------------------------------------------ paths --

/** How the paths of a computer are written, as its form says. */
export class Paths {
  constructor({ separator, wholePaths, sftpPath }) {
    this.separator = separator.trim() || "/";
    this.whole = wholePaths.split(/\s+/).filter(Boolean).map(pattern);
    /** What is before and after a path where SFTP is asked for it. */
    [this.before, this.after = ""] = (sftpPath.trim() || "$(PATH)").split(/\$\(PATH\)/i);
    /** The folder SFTP begins in, by its name on that computer. */
    this.home = "";
  }

  isWhole(name) {
    return this.whole.some((is) => is.test(name));
  }

  /** The name SFTP knows it by, which has slashes only. */
  toSftp(name) {
    return `${this.before}${name.split(this.separator).join("/")}${this.after}`;
  }
  fromSftp(name) {
    const from = name.startsWith(this.before) ? this.before.length : 0;
    const to = this.after && name.endsWith(this.after) ? name.length - this.after.length : name.length;
    return name.slice(from, to).split("/").join(this.separator);
  }

  isEnd(sign) {
    return sign === this.separator || sign === "/";
  }
  /** Without what separates it from the next one. */
  trim(name) {
    let end = name.length;
    while (end > 0 && this.isEnd(name[end - 1])) end--;
    return name.slice(0, end);
  }
  lastEnd(name) {
    let at = name.length - 1;
    while (at >= 0 && !this.isEnd(name[at])) at--;
    return at;
  }

  /** The folder it is in, or the same if it is in none. */
  parent(name) {
    const own = this.trim(name);
    const at = this.lastEnd(own);
    if (at < 0) return name;
    const folder = this.trim(own.slice(0, at));
    // What everything is in has its separator: `/`, `C:\`.
    return folder && this.lastEnd(folder) >= 0 ? folder : own.slice(0, at + 1);
  }
  name(name) {
    const own = this.trim(name);
    return own.slice(this.lastEnd(own) + 1);
  }
  join(folder, ...names) {
    const within = names.join(this.separator);
    if (!folder) return within;
    return `${this.isEnd(folder[folder.length - 1]) ? folder : folder + this.separator}${within}`;
  }

  /** `name` without `.`, and without `..` where that is clear. */
  tidy(name) {
    const parts = [];
    let part = "";
    for (const sign of `${name}${this.separator}`) {
      if (!this.isEnd(sign)) {
        part += sign;
        continue;
      }
      const before = parts[parts.length - 1];
      if (part === ".." && before && before !== ".." && !before.endsWith(":") && parts.length > 1) parts.pop();
      else if (part !== ".") parts.push(part);
      part = "";
    }
    return parts.join(this.separator) || (this.isEnd(name[0]) ? this.separator : "");
  }

  /** The whole path of what the model has named: as it is, in the user's folder with ~, or in `folder`. */
  resolve(name, folder) {
    const text = name.trim();
    if (!text || /[\u0000-\u001f]/.test(text)) throw new Error(`This is no path: ${JSON.stringify(name)}`);
    if (text[0] === "~" && (text.length === 1 || this.isEnd(text[1]))) {
      if (!this.home) throw new Error("There is no ~ on that computer, as SFTP does not say where it begins. Give a whole path.");
      return text.length > 2 ? this.tidy(this.join(this.home, text.slice(2))) : this.home;
    }
    const path = this.isWhole(text) ? text : this.join(folder, text);
    const isRoot = this.trim(path) !== path && this.parent(path) === path;
    return isRoot ? path : this.tidy(path);
  }
}

/** The part of a folder up to the one that is for one conversation alone, or nothing if there is none. `fill` gives the folder for a conversation. */
export function ownPart(fill, id, paths) {
  const mark = "\u0001";
  const folder = fill(mark);
  const at = folder.indexOf(mark);
  if (at < 0) return "";
  let end = at;
  while (end < folder.length && !paths.isEnd(folder[end])) end++;
  return folder.slice(0, end).split(mark).join(id);
}
