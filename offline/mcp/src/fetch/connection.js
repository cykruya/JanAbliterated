// Opens the connection for a request: to addresses that were checked, or to a
// proxy, with TLS where it belongs.
import net from "net";
import tls from "tls";
import { secureContext } from "../lib/tls-context.js";
import { resolveHost } from "./addresses.js";
import { HttpError } from "./errors.js";
import { defaultPort } from "./proxy.js";

// The head start of one address of a host over the next (RFC 8305).
const ATTEMPT_DELAY_MS = 250;

/** Reads a socket chunk by chunk, each within the timeout. */
export class Reader {
  constructor(socket, timeoutMs) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.chunks = [];
    this.waiting = undefined;
    this.closed = false;
    this.error = undefined;
    this.listeners = {
      data: (chunk) => {
        this.chunks.push(chunk);
        socket.pause();
        this.wake();
      },
      end: () => this.finish(),
      close: () => this.finish(),
      error: (error) => this.finish(error),
    };
    for (const [event, listener] of Object.entries(this.listeners)) socket.on(event, listener);
    socket.pause();
  }

  finish(error) {
    if (error && !this.error) this.error = error;
    this.closed = true;
    this.wake();
  }

  wake() {
    if (this.waiting) this.waiting();
    this.waiting = undefined;
  }

  /** The next chunk, or undefined at the end. */
  async read() {
    if (this.chunks.length === 0 && !this.closed) {
      let timer;
      let timedOut = false;
      await new Promise((resolve) => {
        this.waiting = resolve;
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, this.timeoutMs);
        this.socket.resume();
      });
      clearTimeout(timer);
      if (timedOut) throw new HttpError("ReadTimeout");
    }
    if (this.chunks.length > 0) return this.chunks.shift();
    if (this.error) throw new HttpError("ReadError", this.error.code === "ECONNRESET" ? "" : this.error.message);
    return undefined;
  }

  unread(chunk) {
    if (chunk.length > 0) this.chunks.unshift(chunk);
  }

  /** At least `length` bytes, or fewer at the end. */
  async readExactly(length) {
    const parts = [];
    let size = 0;
    while (size < length) {
      const chunk = await this.read();
      if (!chunk) break;
      parts.push(chunk);
      size += chunk.length;
    }
    const all = Buffer.concat(parts);
    this.unread(all.slice(length));
    return all.slice(0, length);
  }

  /** Lets go of the socket, for TLS to take it over. */
  release() {
    for (const [event, listener] of Object.entries(this.listeners)) this.socket.removeListener(event, listener);
    if (this.chunks.length > 0) this.socket.unshift(Buffer.concat(this.chunks));
  }
}

/** Settles as `promise` does, unless `timeoutMs` or the signal come first. */
function within(promise, timeoutMs, signal, message = "") {
  return new Promise((resolve, reject) => {
    const abort = () => done(reject)(new Error("cancelled"));
    const timer = setTimeout(() => done(reject)(new HttpError("ConnectTimeout", message)), Math.max(0, timeoutMs));
    const done = (settle) => (value) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", abort);
      settle(value);
    };
    if (signal && signal.aborted) abort();
    else if (signal) signal.addEventListener("abort", abort);
    promise.then(done(resolve), done(reject));
  });
}

/**
 * A TCP connection to `host`. It is resolved here, once, and `check` is given
 * every address, so that what was checked is what is connected to. Addresses
 * are then tried in turn, the next one alongside when one is slow.
 */
async function connectTcp(host, port, { timeoutMs, signal, check }) {
  const deadline = Date.now() + timeoutMs;
  let addresses;
  try {
    addresses = await within(resolveHost(host), timeoutMs, signal, `Timed out resolving ${host}`);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError("ConnectError", error.message);
  }
  if (check) check(host, addresses);

  const sockets = new Set();
  let next;
  const race = new Promise((resolve, reject) => {
    let running = 0;
    const attempt = () => {
      clearTimeout(next);
      if (addresses.length === 0) {
        if (running === 0) reject(new HttpError("ConnectError", "All connection attempts failed"));
        return;
      }
      const socket = net.connect({ host: addresses.shift(), port });
      sockets.add(socket);
      running++;
      socket.on("error", () => {
        if (!sockets.delete(socket)) return;
        running--;
        attempt();
      });
      socket.once("connect", () => {
        sockets.delete(socket);
        resolve(socket);
      });
      if (addresses.length > 0) next = setTimeout(attempt, ATTEMPT_DELAY_MS);
    };
    attempt();
  });
  try {
    const socket = await within(race, deadline - Date.now(), signal);
    socket.setNoDelay(true);
    return socket;
  } catch (error) {
    race.then((socket) => socket.destroy(), () => {});
    throw error;
  } finally {
    clearTimeout(next);
    addresses.length = 0;
    // The ones that lost, or all of them.
    for (const socket of sockets) {
      sockets.delete(socket);
      socket.destroy();
    }
  }
}

/** TLS over `socket`, with the certificate checked against `host`. */
async function startTls(socket, host, { timeoutMs, signal }) {
  const secure = tls.connect({
    socket,
    host,
    // Server Name Indication is for names only.
    servername: net.isIP(host) ? undefined : host,
    secureContext: secureContext(),
    ALPNProtocols: ["http/1.1"],
  });
  const ready = new Promise((resolve, reject) => {
    secure.once("secureConnect", resolve);
    secure.once("error", reject);
    secure.once("close", () => reject(new Error("the connection was closed during the TLS handshake")));
  });
  // Errors after this belong to the Reader.
  secure.on("error", () => {});
  try {
    await within(ready, timeoutMs, signal);
  } catch (error) {
    secure.destroy();
    socket.destroy();
    if (error instanceof HttpError) throw error;
    const verification = /^[A-Z_]+$/.test(error.code || "") && !/^E[A-Z]+$/.test(error.code) && !/^ERR_SSL/.test(error.code);
    throw new HttpError("ConnectError", verification ? `certificate verify failed: ${error.message}` : error.message);
  }
  return secure;
}

export const basicAuth = ({ user, password }) => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

const authority = (host, port) => `${host.includes(":") ? `[${host}]` : host}:${port}`;

/** Asks an HTTP proxy for a tunnel to `host`. */
async function httpTunnel(socket, proxy, host, port, readHead, options) {
  const target = authority(host, port);
  socket.write(
    `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nAccept: */*\r\n` +
      `${proxy.auth ? `Proxy-Authorization: ${basicAuth(proxy.auth)}\r\n` : ""}\r\n`,
  );
  const reader = new Reader(socket, options.timeoutMs);
  const { status, reason } = await readHead(reader);
  if (status < 200 || status > 299) throw new HttpError("ProxyError", `${status} ${reason}`.trim());
  reader.release();
}

const SOCKS_ERRORS = {
  1: "General SOCKS server failure",
  2: "Connection not allowed by ruleset",
  3: "Network unreachable",
  4: "Host unreachable",
  5: "Connection refused",
  6: "TTL expired",
  7: "Command not supported",
  8: "Address type not supported",
};

/** Asks a SOCKS5 proxy (RFC 1928, 1929) for a connection to `host`, which it resolves. */
async function socksTunnel(socket, proxy, host, port, options) {
  const reader = new Reader(socket, options.timeoutMs);
  const fail = (message) => new HttpError("ProxyError", message);
  const field = (text) => {
    const bytes = Buffer.from(text);
    if (bytes.length > 255) throw fail("The host name or credentials are too long for SOCKS5");
    return Buffer.concat([Buffer.from([bytes.length]), bytes]);
  };
  const method = proxy.auth ? 2 : 0;
  socket.write(Buffer.from([5, 1, method]));
  const choice = await reader.readExactly(2);
  if (choice.length < 2 || choice[0] !== 5) throw fail("The proxy did not answer in SOCKS5");
  if (choice[1] !== method) throw fail("The proxy does not accept this authentication");
  if (proxy.auth) {
    socket.write(Buffer.concat([Buffer.from([1]), field(proxy.auth.user), field(proxy.auth.password)]));
    const [, status] = await reader.readExactly(2);
    if (status !== 0) throw fail("Invalid username/password");
  }
  const address = net.isIPv4(host)
    ? Buffer.from([1, ...host.split(".").map(Number)])
    : Buffer.concat([Buffer.from([3]), field(host)]);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), address, Buffer.from([port >> 8, port & 255])]));
  const reply = await reader.readExactly(4);
  if (reply.length < 4) throw fail("The proxy closed the connection");
  if (reply[1] !== 0) throw fail(`Proxy Server could not connect: ${SOCKS_ERRORS[reply[1]] || `error ${reply[1]}`}.`);
  // The address it connected from, which is of no interest here.
  const length = reply[3] === 1 ? 4 : reply[3] === 4 ? 16 : (await reader.readExactly(1))[0];
  await reader.readExactly(length + 2);
  reader.release();
}

/**
 * The connection for a request to `url` (its parts in `target`), directly or
 * through `proxy`. `viaProxy` in the result says that the request itself is to
 * be addressed to a proxy, which forwards it.
 */
export async function connect({ protocol, host, port }, proxy, readHead, options) {
  const secure = protocol === "https:";
  if (!proxy) {
    const socket = await connectTcp(host, port, options);
    return { socket: secure ? await startTls(socket, host, options) : socket, viaProxy: false };
  }
  // A proxy may well be on this machine, and it resolves the host itself.
  let socket = await connectTcp(proxy.host, proxy.port || defaultPort(proxy.protocol), { ...options, check: undefined });
  try {
    if (proxy.protocol === "https:") socket = await startTls(socket, proxy.host, options);
    if (proxy.protocol.startsWith("socks5")) await socksTunnel(socket, proxy, host, port, options);
    else if (secure) await httpTunnel(socket, proxy, host, port, readHead, options);
    else return { socket, viaProxy: true };
    return { socket: secure ? await startTls(socket, host, options) : socket, viaProxy: false };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
