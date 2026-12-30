// Which proxy a request goes through: --proxy-url for everything, or what the
// proxy environment variables say.
import { parseAddress } from "./addresses.js";
import { ToolError } from "./errors.js";
import { repr } from "./text.js";

const PORTS = { "http:": 80, "https:": 443, "socks5:": 1080, "socks5h:": 1080 };
export const defaultPort = (protocol) => PORTS[protocol];

function decode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** { user, password } of a URL, or undefined. */
export const credentials = (url) =>
  url.username || url.password ? { user: decode(url.username), password: decode(url.password) } : undefined;

/** A URL's host as a connection needs it: no brackets around an IPv6 address. */
export const hostOf = (url) => url.hostname.replace(/^\[(.*)\]$/, "$1");
export const portOf = (url) => Number(url.port) || PORTS[url.protocol];

const withoutCredentials = (text) => text.replace(/\/\/[^/]*@/, "//");

function parseProxy(text) {
  // Desktop settings often export the alias socks://.
  text = text.replace(/^socks:\/\//i, "socks5://");
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`Invalid URL: ${repr(withoutCredentials(text))}`);
  }
  if (!(url.protocol in PORTS) || !url.hostname) {
    throw new Error(`Unknown scheme for proxy URL URL(${repr(withoutCredentials(text))})`);
  }
  return { protocol: url.protocol, host: hostOf(url), port: portOf(url), auth: credentials(url) };
}

// The lower-case name wins, also when it is empty.
function variable(name) {
  const lower = process.env[`${name}_proxy`];
  return (lower === undefined ? process.env[`${name.toUpperCase()}_PROXY`] : lower) || "";
}

/** One entry of NO_PROXY, as a test of a URL. */
function bypass(entry) {
  const [, scheme, rest] = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(.*)$/i.exec(entry);
  let host = rest.replace(/\/.*$/, "").toLowerCase();
  let port;
  if (!parseAddress(host)) {
    const match = /^(.*):(\d+)$/.exec(host);
    if (match) [, host, port] = match;
  }
  host = host.replace(/^\[(.*)\]$/, "$1");
  // example.com: itself and its subdomains; .example.com: only those. An
  // address, localhost, or an entry with a scheme: exactly that.
  const exact = Boolean(scheme) || Boolean(parseAddress(host)) || host === "localhost";
  const suffix = host.replace(/^\*(?=\.)/, "");
  return (url) => {
    if (scheme && scheme !== "all" && `${scheme.toLowerCase()}:` !== url.protocol) return false;
    if (port !== undefined && Number(port) !== portOf(url)) return false;
    const name = hostOf(url);
    if (host === "" || host === "*" || name === host) return true;
    return suffix.startsWith(".") ? name.endsWith(suffix) && name.length > suffix.length : !exact && name.endsWith(`.${host}`);
  };
}

/**
 * A function giving the proxy for a URL, or undefined for none. Throws a
 * ToolError when the configuration is not usable.
 */
export function proxySelector(proxyUrl) {
  try {
    if (proxyUrl) {
      const proxy = parseProxy(proxyUrl);
      return () => proxy;
    }
    const noProxy = variable("no").split(",").map((entry) => entry.trim()).filter(Boolean);
    if (noProxy.includes("*")) return () => undefined;
    const proxies = {};
    // In a CGI program HTTP_PROXY would be the client's `Proxy` header.
    for (const scheme of process.env.REQUEST_METHOD ? ["https", "all"] : ["http", "https", "all"]) {
      const text = variable(scheme).trim();
      if (text) proxies[scheme] = parseProxy(text.includes("://") ? text : `http://${text}`);
    }
    const bypassed = noProxy.map(bypass);
    return (url) =>
      bypassed.some((matches) => matches(url)) ? undefined : proxies[url.protocol.slice(0, -1)] || proxies.all;
  } catch (error) {
    throw new ToolError(
      "Failed to set up the HTTP client, check the proxy configuration (--proxy-url or the HTTP_PROXY, " +
        `HTTPS_PROXY and ALL_PROXY environment variables): ${error.message}`,
    );
  }
}
