// The cookies of one fetch: some sites set one and redirect, and go round in
// circles for a client that does not send it back (RFC 6265, without the list
// of public suffixes, since nothing outlives the fetch).
import { parseAddress } from "./addresses.js";
import { hostOf } from "./proxy.js";

const domainMatches = (host, domain) => host === domain || (host.endsWith(`.${domain}`) && !parseAddress(host));
const pathMatches = (path, prefix) => path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);

export class CookieJar {
  constructor() {
    this.cookies = [];
  }

  store(url, headers) {
    const host = hostOf(url);
    for (const header of headers) {
      const [pair, ...rest] = header.split(";");
      const equals = pair.indexOf("=");
      if (equals < 1) continue;
      const attributes = {};
      for (const attribute of rest) {
        const [, name, value] = /^\s*([^=]*?)\s*(?:=\s*(.*?)\s*)?$/.exec(attribute) || [];
        if (name) attributes[name.toLowerCase()] = value || "";
      }
      const domain = (attributes.domain || "").replace(/^\./, "").toLowerCase();
      if (domain && !(domainMatches(host, domain) && (domain === host || domain.includes(".")))) continue;
      const cookie = {
        name: pair.slice(0, equals).trim(),
        value: pair.slice(equals + 1).trim(),
        domain: domain || host,
        hostOnly: !domain,
        path: /^\//.test(attributes.path || "") ? attributes.path : url.pathname.replace(/\/[^/]*$/, "") || "/",
        secure: "secure" in attributes,
      };
      this.cookies = this.cookies.filter(
        ({ name, domain, path }) => !(name === cookie.name && domain === cookie.domain && path === cookie.path),
      );
      const age = attributes["max-age"];
      const expired = age ? Number(age) <= 0 : Date.parse(attributes.expires || "") <= Date.now();
      if (!expired) this.cookies.push(cookie);
    }
  }

  /** The Cookie header for a request, or "". */
  header(url) {
    const host = hostOf(url);
    return this.cookies
      .filter(({ domain, hostOnly }) => (hostOnly ? host === domain : domainMatches(host, domain)))
      .filter(({ path, secure }) => pathMatches(url.pathname, path) && (!secure || url.protocol === "https:"))
      .sort((a, b) => b.path.length - a.path.length)
      .map(({ name, value }) => `${name}=${value}`)
      .join("; ");
  }
}
