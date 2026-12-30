// --allowed-hosts: the only hosts the server may fetch from. An entry is an
// exact host name or address, or *.example.com for any subdomain (not
// example.com itself). It is an additional check: a listed private address
// still needs --allow-private-ips.
import { formatAddress, parseAddress } from "./addresses.js";
import { repr } from "./text.js";

/** Whether a host's last label is a number, so that it reads as an address. */
const endsInNumber = (name) => /(^|\.)(\d+|0x[0-9a-f]*)$/.test(name);

/** The form an entry is compared in. Throws when it is not a valid one. */
export function normalizeAllowedHost(entry) {
  const value = entry.trim().replace(/\.+$/, "").toLowerCase();
  const wildcard = value.startsWith("*.");
  const name = wildcard ? value.slice(2) : value;
  if (!wildcard) {
    const address = parseAddress(name.replace(/^[[\]]+|[[\]]+$/g, ""));
    if (address) return formatAddress(address);
  }
  if (!name || /[*/\\:@[\]?#% ]/.test(name) || name.includes("..")) {
    throw new Error(
      `${repr(entry)} is not a host name, an IP address or *.<domain> (no scheme, port, path or other wildcard)`,
    );
  }
  let ascii;
  try {
    ascii = new URL(`http://${name}/`).hostname;
  } catch (error) {
    throw new Error(`${repr(entry)} is not a valid host name: ${error.message}`);
  }
  if (wildcard && endsInNumber(ascii)) {
    throw new Error(
      `${repr(entry)} puts a wildcard on an IP address: *.<domain> takes a domain name, and an address is listed exactly`,
    );
  }
  return wildcard ? `*.${ascii}` : ascii;
}

export function hostIsAllowed(host, allowed) {
  host = host.replace(/\.+$/, "").toLowerCase();
  const address = parseAddress(host);
  if (address) host = formatAddress(address);
  const isAddress = Boolean(address) || endsInNumber(host);
  return allowed.some((entry) => (entry.startsWith("*.") ? !isAddress && host.endsWith(entry.slice(1)) : host === entry));
}
