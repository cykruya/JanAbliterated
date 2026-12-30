// IP addresses as numbers, and which of them are public.
import dns from "dns";

const V4 = 32;
const V6 = 128;

function parseV4(text) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!match) return undefined;
  let value = 0n;
  for (const part of match.slice(1)) {
    if (Number(part) > 255 || (part.length > 1 && part[0] === "0")) return undefined;
    value = (value << 8n) | BigInt(part);
  }
  return value;
}

function parseV6(text) {
  text = text.split("%")[0];
  const tail = /^(.*:)([^:]*\.[^:]*)$/.exec(text);
  if (tail) {
    const v4 = parseV4(tail[2]);
    if (v4 === undefined) return undefined;
    text = `${tail[1]}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const [head, rest] = halves.map((half) => (half === "" ? [] : half.split(":")));
  const groups = rest === undefined ? head : [...head, ...Array(Math.max(0, 8 - head.length - rest.length)).fill("0"), ...rest];
  if (groups.length !== 8 || (rest !== undefined && head.length + rest.length > 7)) return undefined;
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return undefined;
  return groups.reduce((value, group) => (value << 16n) | BigInt(`0x${group}`), 0n);
}

/** { bits, value }, or undefined when `text` is not an IP address. */
export function parseAddress(text) {
  const v4 = parseV4(text);
  if (v4 !== undefined) return { bits: V4, value: v4 };
  const v6 = text.includes(":") ? parseV6(text) : undefined;
  return v6 === undefined ? undefined : { bits: V6, value: v6 };
}

/** The one spelling of an address that this server compares. */
export function formatAddress({ bits, value }) {
  if (bits === V4) return [24n, 16n, 8n, 0n].map((shift) => (value >> shift) & 0xffn).join(".");
  const groups = Array.from({ length: 8 }, (_, i) => ((value >> BigInt(16 * (7 - i))) & 0xffffn).toString(16)).join(":");
  // The longest run of zero groups, the first of equals, becomes "::".
  let longest = "";
  for (const run of groups.match(/\b0(?::0)+\b/g) || []) if (run.length > longest.length) longest = run;
  if (!longest) return groups;
  const at = groups.search(new RegExp(`\\b${longest}\\b`));
  return `${groups.slice(0, at).replace(/:$/, "")}::${groups.slice(at + longest.length).replace(/^:/, "")}`;
}

function networks(...list) {
  return list.map((text) => {
    const [address, prefix] = text.split("/");
    const { bits, value } = parseAddress(address);
    return { bits, value, shift: BigInt(bits - Number(prefix)) };
  });
}

const within = (ip, ranges) =>
  ranges.some(({ bits, value, shift }) => bits === ip.bits && ip.value >> shift === value >> shift);

// IANA's special-purpose ranges that are not public destinations.
const NOT_PUBLIC = networks(
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15",
  "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4",
  "224.0.0.0/4", // multicast
  "::/96", "64:ff9b:1::/48", "100::/64", "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20",
  "fc00::/7", "fe80::/10", "fec0::/10",
);
// Globally reachable assignments inside them.
const PUBLIC_EXCEPTIONS = networks(
  "192.0.0.9/32", "192.0.0.10/32", "2001:1::1/128", "2001:1::2/128", "2001:3::/32",
  "2001:4:112::/48", "2001:20::/28", "2001:30::/28",
);
// IPv6 addresses that stand for the IPv4 address in their low 32 bits:
// IPv4-mapped, NAT64 (RFC 6052) and IPv4-translated (RFC 2765).
const WRAPS_V4 = networks("::ffff:0:0/96", "64:ff9b::/96", "::ffff:0:0:0/96");
const GLOBAL_UNICAST_V6 = networks("2000::/3");

/**
 * Whether `text` is a globally routable unicast address: not loopback, a
 * private network, link-local (which holds the metadata services of clouds),
 * multicast, or reserved for anything else.
 */
export function isPublicAddress(text) {
  let ip = parseAddress(text);
  if (!ip) return false;
  if (within(ip, WRAPS_V4)) ip = { bits: V4, value: ip.value & 0xffffffffn };
  if (within(ip, PUBLIC_EXCEPTIONS)) return true;
  if (within(ip, NOT_PUBLIC)) return false;
  return ip.bits === V4 || within(ip, GLOBAL_UNICAST_V6);
}

/** Every address the system has for `host`, itself when it is one. */
export async function resolveHost(host) {
  const found = await new Promise((resolve, reject) => {
    dns.lookup(host, { all: true, verbatim: true }, (error, addresses) => (error ? reject(error) : resolve(addresses)));
  });
  return [...new Set(found.map(({ address }) => address))];
}
