// The command line and environment of mcp-server-fetch.
import { normalizeAllowedHost } from "./allowlist.js";
import { repr } from "./text.js";

const TIMEOUT = { variable: "FETCH_TIMEOUT_MS", min: 100, max: 600000, initial: 30000, unit: " ms", what: "a whole number of milliseconds" };
const EXTRACTIONS = { variable: "FETCH_MAX_CONCURRENT_EXTRACTIONS", min: 1, max: 64, initial: 4, unit: "", what: "a whole number" };
/** httpx's default, which robots.txt gets whatever the page's timeout is. */
const ROBOTS_TIMEOUT = { ...TIMEOUT, variable: "FETCH_ROBOTS_TIMEOUT_MS", initial: 5000 };
/** For simplifying a page. Readability gets half of it at most, so that time is left to do without it. */
const EXTRACTION_TIMEOUT = { ...TIMEOUT, variable: "FETCH_EXTRACTION_TIMEOUT_MS", initial: 60000 };
export const TIMEOUT_MS = TIMEOUT;

const USAGE = `usage: fetch [-h] [--user-agent USER_AGENT] [--timeout-ms TIMEOUT_MS]
             [--ignore-robots-txt] [--proxy-url PROXY_URL]
             [--allow-private-ips] [--allowed-hosts HOST [HOST ...]]
             [--no-readability-js] [--max-concurrent-extractions N]
             [--transport {stdio}]
`;

const HELP = `${USAGE}
give a model the ability to make web requests

options:
  -h, --help            show this help message and exit
  --user-agent USER_AGENT
                        Custom User-Agent string
  --timeout-ms TIMEOUT_MS
                        HTTP request timeout in milliseconds, 100 to 600000
                        (default: $FETCH_TIMEOUT_MS, else 30000); a tool
                        call's timeout_ms argument overrides it
  --ignore-robots-txt   Ignore robots.txt restrictions
  --proxy-url PROXY_URL
                        Proxy URL to use for requests (default: $HTTP_PROXY,
                        $HTTPS_PROXY and $ALL_PROXY, except for $NO_PROXY)
  --allow-private-ips   Allow fetching private, loopback and link-local
                        addresses (refused by default)
  --allowed-hosts HOST [HOST ...]
                        Only fetch from these hosts: an exact host name or IP
                        address, or *.example.com for any subdomain of
                        example.com (all hosts by default)
  --no-readability-js   Convert the whole page instead of the article
                        Readability finds in it
  --max-concurrent-extractions N
                        Simplify at most N fetched pages at once, 1 to 64
                        (default: $FETCH_MAX_CONCURRENT_EXTRACTIONS, else 4);
                        more wait for a slot
  --transport {stdio}   How clients reach the server: only stdio here

environment, in milliseconds, 100 to 600000:
  FETCH_ROBOTS_TIMEOUT_MS
                        Timeout for robots.txt (default: 5000)
  FETCH_EXTRACTION_TIMEOUT_MS
                        Time to simplify a page (default: 60000)
`;

function wholeNumber(text, { min, max, unit, what }) {
  if (!/^[+-]?\d+$/.test(text.trim())) throw new Error(`${repr(text)} is not ${what}`);
  const value = Number(text);
  if (value < min || value > max) throw new Error(`${value}${unit} is outside ${min}..${max}${unit}`);
  return value;
}

function fromEnvironment(setting) {
  const text = (process.env[setting.variable] || "").trim();
  if (!text) return setting.initial;
  try {
    return wholeNumber(text, setting);
  } catch (error) {
    throw new Error(`${setting.variable}: ${error.message}`);
  }
}

/** The options in `args`. A bad one ends the process, as a usage error. */
export function parseOptions(args) {
  const options = {
    userAgent: undefined,
    proxyUrl: undefined,
    ignoreRobotsTxt: false,
    allowPrivateIps: false,
    readability: true,
    allowedHosts: [],
  };
  const flags = {
    "--ignore-robots-txt": () => (options.ignoreRobotsTxt = true),
    "--allow-private-ips": () => (options.allowPrivateIps = true),
    "--no-readability-js": () => (options.readability = false),
  };
  const settings = {
    "--user-agent": (value) => (options.userAgent = value),
    "--proxy-url": (value) => (options.proxyUrl = value),
    "--timeout-ms": (value) => (options.timeoutMs = wholeNumber(value, TIMEOUT)),
    "--max-concurrent-extractions": (value) => (options.maxExtractions = wholeNumber(value, EXTRACTIONS)),
    "--allowed-hosts": (value) => options.allowedHosts.push(normalizeAllowedHost(value)),
    "--transport": (value) => {
      if (value !== "stdio") throw new Error(`invalid choice: ${repr(value)} (this build only speaks MCP over stdio)`);
    },
  };

  try {
    for (let i = 0; i < args.length; i++) {
      const [, name, inline] = /^(--[^=]*|-h)(?:=([^]*))?$/.exec(args[i]) || [];
      if (name === "-h" || name === "--help") {
        process.stdout.write(HELP);
        process.exit(0);
      }
      if (name in flags && inline === undefined) {
        flags[name]();
      } else if (name in settings) {
        const values = inline === undefined ? [] : [inline];
        const most = name === "--allowed-hosts" ? Infinity : 1;
        while (inline === undefined && values.length < most && i + 1 < args.length && !/^-./.test(args[i + 1])) {
          values.push(args[++i]);
        }
        if (values.length === 0) throw new Error(`argument ${name}: expected ${most === 1 ? "one argument" : "at least one argument"}`);
        for (const value of values) {
          try {
            settings[name](value);
          } catch (error) {
            throw new Error(`argument ${name}: ${error.message}`);
          }
        }
      } else {
        throw new Error(`unrecognized arguments: ${args[i]}`);
      }
    }
    options.timeoutMs = options.timeoutMs || fromEnvironment(TIMEOUT);
    options.maxExtractions = options.maxExtractions || fromEnvironment(EXTRACTIONS);
    options.robotsTimeoutMs = fromEnvironment(ROBOTS_TIMEOUT);
    options.extractionTimeoutMs = fromEnvironment(EXTRACTION_TIMEOUT);
  } catch (error) {
    process.stderr.write(`${USAGE}fetch: error: ${error.message}\n`);
    process.exit(2);
  }
  return options;
}
