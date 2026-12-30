// robots.txt, read as the original server reads it: a port of the part of
// Protego 0.x (BSD-3-Clause, Anubhav Patel) that answers "may this user agent
// fetch this URL?".
import { strip, splitlines, words } from "./text.js";

const DISALLOW = new Set(["disallow", "dissallow", "dissalow", "disalow", "diasllow", "disallaw"]);
const USER_AGENT = new Set(["user-agent", "useragent", "user agent"]);
/** For the whole site, wherever they are in the file. */
const SITE_WIDE = new Set(["sitemap", "sitemaps", "site-map", "host"]);
const KNOWN = new Set([
  ...DISALLOW, ...USER_AGENT, ...SITE_WIDE, "allow", "crawl-delay", "crawl delay", "request-rate", "request rate",
  "visit-time", "visit time",
]);

/** The most (user agent, rule) pairs a file may hold to be read at all. */
const MAX_PAIRS = 500000;

/** { scheme, authority, path, query, fragment } of a URL; undefined for a part it does not have. */
export function splitUrl(url) {
  const [, scheme, authority, path, query, fragment] =
    /^(?:([a-z][a-z0-9+.-]*):)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#([^]*))?$/i.exec(url);
  return { scheme, authority, path, query, fragment };
}

// Paths and patterns are compared with their percent-encoding in one form:
// escapes are decoded, except for `kept`, and what needs one is encoded.
const UNRESERVED = /[A-Za-z0-9_.~-]/;
function requote(text, kept) {
  const bytes = [];
  for (const part of text.split(/(%[0-9A-Fa-f]{2})/)) {
    if (/^%[0-9A-Fa-f]{2}$/.test(part)) {
      const byte = parseInt(part.slice(1), 16);
      if (kept.includes(String.fromCharCode(byte))) bytes.push(...Buffer.from(part.toUpperCase()));
      else bytes.push(byte);
    } else {
      for (const byte of Buffer.from(part)) bytes.push(byte);
    }
  }
  let quoted = "";
  for (const byte of Buffer.from(Buffer.from(bytes).toString("utf8"))) {
    const char = String.fromCharCode(byte);
    quoted += UNRESERVED.test(char) || char === "=" || kept.includes(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return quoted;
}

function quotePath(url) {
  const { path, query } = splitUrl(url);
  const quoted = requote(query === undefined ? path : `${path}?${query}`, "/%");
  return quoted.startsWith("/") ? quoted : `/${quoted}`;
}

function quotePattern(pattern) {
  if (/^https?:\/\//.test(pattern)) pattern = `/${pattern}`;
  return pattern.endsWith("$") ? `${requote(pattern.slice(0, -1), "/%*")}$` : requote(pattern, "/%*");
}

/** A test of a path for a quoted pattern, with its `*` and final `$`. */
function matcher(pattern) {
  const anchored = pattern.endsWith("$");
  if (!pattern.includes("*")) {
    return anchored ? (path) => path === pattern.slice(0, -1) : (path) => path.startsWith(pattern);
  }
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split(/\*+/);
  const [first, last] = [parts[0], parts[parts.length - 1]];
  return (path) => {
    if (!path.startsWith(first)) return false;
    let position = first.length;
    for (const part of parts.slice(1, -1)) {
      const found = path.indexOf(part, position);
      if (found === -1) return false;
      position = found + part.length;
    }
    if (anchored) return path.length - last.length >= position && path.endsWith(last);
    return path.indexOf(last, position) !== -1;
  };
}

/** The rules of one user agent. */
class RuleSet {
  constructor(userAgent, patterns) {
    this.userAgent = userAgent;
    this.patterns = patterns;
    this.rules = [];
  }

  add(allow, value) {
    // A "$" may also stand for itself.
    if (value.includes("$")) this.add(allow, value.replace(/\$/g, "%24"));
    if (!this.patterns.has(value)) {
      const quoted = quotePattern(value);
      this.patterns.set(value, { quoted, matches: matcher(quoted) });
    }
    const { quoted, matches } = this.patterns.get(value);
    if (!quoted) return;
    this.rules.push({ allow, priority: quoted.length, matches });
    // Where /index.html is allowed, so is the directory.
    if (allow && quoted.endsWith("/index.html")) {
      const directory = `${quoted.slice(0, -"index.html".length)}$`;
      this.rules.push({ allow, priority: directory.length, matches: matcher(directory) });
    }
  }

  /** How well this is meant for a robot, 0 for not at all. */
  score(robot) {
    if (this.userAgent === "*") return 1;
    for (let at = robot.indexOf(this.userAgent); at !== -1; at = robot.indexOf(this.userAgent, at + 1)) {
      if (at === 0 || !/[\p{L}\p{N}_-]/u.test(robot[at - 1])) return this.userAgent.length;
    }
    return 0;
  }

  allows(path) {
    this.rules.sort((a, b) => b.priority - a.priority || Number(b.allow) - Number(a.allow));
    const rule = this.rules.find(({ matches }) => matches(path));
    return !rule || rule.allow;
  }
}

/** [field, value] of a line, read generously: "User agent foo" is one, too. */
function directive(line) {
  let field;
  let value = "";
  const colon = line.indexOf(":");
  if (colon !== -1) {
    const rest = line.slice(colon + 1);
    field = strip(line.slice(0, colon)).toLowerCase();
    value = strip(rest);
    if (KNOWN.has(field) || rest === "" || strip(rest[0]) === "") return [field, value];
  }
  const parts = words(line);
  for (const count of [1, 2]) {
    const candidate = parts.slice(0, count).join(" ").toLowerCase();
    if (KNOWN.has(candidate)) return [candidate, parts.slice(count).join(" ")];
  }
  return field === undefined ? undefined : [field, value];
}

/**
 * An upper bound on the (user agent, rule) pairs that reading `lines` makes,
 * counted without reading them, so every guess errs high.
 */
function countPairs(lines) {
  let pairs = 0;
  let agents = 0;
  let afterRule = false;
  for (const raw of lines) {
    const line = strip(raw.split("#", 1)[0]);
    if (!line) continue;
    const lower = line.toLowerCase();
    const more = line.includes("*") ? 2 : 1;
    if (/^(user-agent|useragent|user agent)\s*:/.test(lower)) {
      if (afterRule) agents = 0;
      afterRule = false;
      pairs += agents;
      agents += more;
      continue;
    }
    pairs += agents * (line.includes("$") ? 4 : 2);
    if (lower.includes("agent")) {
      afterRule = false;
      agents += more;
    } else if (/^(allow|disallow|dissallow|dissalow|disalow|diasllow|disallaw)\s*:/.test(lower)) {
      afterRule = true;
    }
  }
  return pairs;
}

/** A function telling whether a user agent may fetch a URL; undefined when the file is too complex. */
export function parseRobotsTxt(text) {
  const lines = splitlines(text).filter((line) => !strip(line).startsWith("#"));
  if (countPairs(lines) > MAX_PAIRS) return undefined;

  const ruleSets = new Map();
  const patterns = new Map();
  let group = new Set();
  let previous;
  for (const raw of lines) {
    const line = strip(raw.split("#", 1)[0]);
    const parsed = line && directive(line);
    if (!parsed) continue;
    const [field, value] = parsed;
    if (USER_AGENT.has(field) && previous !== undefined && !USER_AGENT.has(previous)) group = new Set();
    if (!SITE_WIDE.has(field)) previous = field;
    if (!value) continue;
    if (USER_AGENT.has(field)) {
      const agent = value.toLowerCase();
      for (const name of agent !== "*" && agent.includes("*") ? [agent, agent.replace(/\*/g, "")] : [agent]) {
        if (!name) continue;
        if (!ruleSets.has(name)) ruleSets.set(name, new RuleSet(name, patterns));
        group.add(ruleSets.get(name));
      }
    } else if (field === "allow" || DISALLOW.has(field)) {
      for (const ruleSet of group) ruleSet.add(field === "allow", value);
    }
  }

  return (url, userAgent) => {
    if (splitUrl(url).path === "/robots.txt") return true;
    const robot = strip(userAgent).toLowerCase();
    let best;
    let bestScore = 0;
    for (const ruleSet of ruleSets.values()) {
      const score = ruleSet.score(robot);
      if (score > bestScore) [best, bestScore] = [ruleSet, score];
    }
    return !best || best.allows(quotePath(url));
  };
}

/** `path` without `.` and `..` segments; always absolute. */
function resolveDots(path) {
  const segments = path.split("/");
  const resolved = [];
  for (const segment of segments.slice(1)) {
    if (segment === "..") resolved.pop();
    else if (segment !== ".") resolved.push(segment);
  }
  const trailing = resolved.length > 0 && [".", ".."].includes(segments[segments.length - 1]) ? "/" : "";
  return `/${resolved.join("/")}${trailing}`;
}

/**
 * `url` and the ways an origin may read its path: servers serve //private,
 * /x/../private and /%2Fprivate as /private, IIS takes a backslash for a
 * slash, and Java servers drop ;parameters. A page is only fetched when all
 * of them are allowed.
 */
export function spellings(url) {
  const { scheme, authority, path, query, fragment } = splitUrl(url);
  const decoded = path.replace(/%2f/gi, "/").replace(/%2e/gi, ".");
  const variants = [
    decoded,
    decoded.replace(/\\|%5c/gi, "/"),
    decoded.split("/").map((segment) => segment.split(";", 1)[0]).join("/"),
  ];
  const origin = `${scheme}:${authority === undefined ? "" : `//${authority}`}`;
  const rest = `${query ? `?${query}` : ""}${fragment ? `#${fragment}` : ""}`;
  return [url, ...variants.map((variant) => `${origin}${resolveDots(variant.replace(/\/{2,}/g, "/"))}${rest}`)];
}
