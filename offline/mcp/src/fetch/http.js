// A small HTTP/1.1 client for GET. Node.js' own cannot do what is needed here:
// version 12 gives up on more than 8 KiB of response headers, which real sites
// send, and no version hands out the address it is about to connect to.
import zlib from "zlib";
import { basicAuth, connect, Reader } from "./connection.js";
import { CookieJar } from "./cookies.js";
import { HttpError } from "./errors.js";
import { credentials, hostOf, portOf } from "./proxy.js";
import { repr, strip } from "./text.js";

const MAX_REDIRECTS = 20;
const MAX_HEAD_BYTES = 100 * 1024;
const ACCEPT_ENCODING = "gzip, deflate";
/**
 * How far the bytes received may go past the limit on the decoded ones, so
 * that a compressed body that decodes to nothing does not go on for ever.
 */
const MAX_ENCODING_OVERHEAD_BYTES = 64 * 1024;

const bytesRepr = (text) => `bytearray(b${repr(text)})`;
const protocolError = (message) => new HttpError("RemoteProtocolError", message);

/** The status line and headers of a response. */
async function readHead(reader) {
  let head = Buffer.alloc(0);
  let end;
  while (!(end = /\r?\n\r?\n/.exec(head.toString("latin1")))) {
    if (head.length > MAX_HEAD_BYTES) throw protocolError("Receive buffer too long");
    const chunk = await reader.read();
    if (!chunk) throw protocolError("Server disconnected without sending a response.");
    head = Buffer.concat([head, chunk]);
  }
  reader.unread(head.slice(end.index + end[0].length));
  const [first, ...rest] = head.slice(0, end.index).toString("latin1").split(/\r?\n/);

  const status = /^HTTP\/(\d\.\d) (\d{3})(?: ([^\0\r\n]*))?$/.exec(first);
  if (!status) throw protocolError(`illegal status line: ${bytesRepr(first)}`);
  const lines = [];
  for (const line of rest) {
    // Folded onto the line before it.
    if (/^[ \t]/.test(line) && lines.length > 0) lines[lines.length - 1] += ` ${line.trim()}`;
    else lines.push(line);
  }
  const headers = new Map();
  for (const line of lines) {
    const field = /^([-!#$%&'*+.^_`|~0-9A-Za-z]+):[ \t]*([^\0\r\n]*?)[ \t]*$/.exec(line);
    if (!field) throw protocolError(`illegal header line: ${bytesRepr(line)}`);
    const name = field[1].toLowerCase();
    if (!headers.has(name)) headers.set(name, []);
    headers.get(name).push(field[2]);
  }
  return { status: Number(status[2]), reason: status[3] || "", headers };
}

const incomplete = (what) => protocolError(`peer closed connection without sending complete message body (${what})`);

async function* readChunked(reader) {
  const line = async () => {
    let text = "";
    for (;;) {
      const chunk = await reader.read();
      if (!chunk) throw incomplete("incomplete chunked read");
      const end = chunk.indexOf(10);
      text += chunk.toString("latin1", 0, end === -1 ? chunk.length : end + 1);
      if (end !== -1) {
        reader.unread(chunk.slice(end + 1));
        return text.replace(/\r?\n$/, "");
      }
      if (text.length > MAX_HEAD_BYTES) throw protocolError("Receive buffer too long");
    }
  };
  for (;;) {
    const header = await line();
    const size = /^([0-9A-Fa-f]{1,13})[ \t]*(?:;.*)?$/.exec(header);
    if (!size) throw protocolError(`illegal chunk header: ${bytesRepr(header)}`);
    let left = parseInt(size[1], 16);
    if (left === 0) return;
    while (left > 0) {
      const chunk = await reader.read();
      if (!chunk) throw incomplete("incomplete chunked read");
      if (chunk.length > left) reader.unread(chunk.slice(left));
      yield chunk.length > left ? chunk.slice(0, left) : chunk;
      left -= Math.min(left, chunk.length);
    }
    if ((await line()) !== "") throw protocolError("illegal end of a chunk");
  }
}

async function* readSized(reader, length) {
  let left = length;
  while (left > 0) {
    const chunk = await reader.read();
    if (!chunk) throw incomplete(`received ${length - left} bytes, expected ${length}`);
    yield chunk.length > left ? chunk.slice(0, left) : chunk;
    left -= Math.min(left, chunk.length);
  }
}

async function* readToEnd(reader) {
  for (let chunk; (chunk = await reader.read()); ) yield chunk;
}

/** Decodes a gzip or deflate body, up to a limit. */
class Inflater {
  constructor(coding, limit) {
    this.coding = coding;
    this.limit = limit;
    this.chunks = [];
    this.size = 0;
    this.stream = undefined;
    this.error = undefined;
    this.settle = () => {};
  }

  get overLimit() {
    return this.size > this.limit;
  }

  open(first) {
    // A body that was cut short gives what there is of it.
    const options = { finishFlush: zlib.constants.Z_SYNC_FLUSH };
    // "deflate" is meant to be the zlib format, but some send it bare.
    const wrapped = (first[0] & 15) === 8 && (first.length < 2 || first.readUInt16BE(0) % 31 === 0);
    this.stream =
      this.coding === "deflate" ? (wrapped ? zlib.createInflate(options) : zlib.createInflateRaw(options)) : zlib.createGunzip(options);
    this.stream.on("data", (chunk) => {
      if (this.overLimit) return;
      this.chunks.push(chunk);
      this.size += chunk.length;
      if (this.overLimit) {
        this.stream.destroy();
        this.settle();
      }
    });
    this.stream.on("error", (error) => {
      this.error = new HttpError(
        "DecodingError",
        `Error decoding the response body: Error ${error.errno} while decompressing data: ${error.message}`,
      );
      this.settle();
    });
    this.stream.on("end", () => this.settle());
  }

  async step(start) {
    await new Promise((resolve) => {
      this.settle = resolve;
      start();
    });
    if (this.error && !this.overLimit) throw this.error;
  }

  async write(chunk) {
    if (!this.stream) this.open(chunk);
    await this.step(() => this.stream.write(chunk, () => this.settle()));
  }

  async finish() {
    if (this.stream && !this.overLimit) await this.step(() => this.stream.end());
    return Buffer.concat(this.chunks);
  }
}

/** A response whose body has not been read. */
class Response {
  constructor(url, head, reader, close) {
    this.url = url;
    this.status = head.status;
    this.headers = head.headers;
    this.reader = reader;
    this.close = close;
  }

  /** A header's value, its repetitions joined, or "". */
  header(name) {
    return (this.headers.get(name) || []).join(", ");
  }

  /** The size its Content-Length declares, or undefined. */
  get declaredLength() {
    const text = this.header("content-length");
    return /^\d+$/.test(text) ? Number(text) : undefined;
  }

  raw() {
    if (this.status === 204 || this.status === 304) return readSized(this.reader, 0);
    const codings = this.header("transfer-encoding").toLowerCase();
    if (codings) {
      if (codings !== "chunked") throw protocolError("Only Transfer-Encoding: chunked is supported");
      return readChunked(this.reader);
    }
    const lengths = new Set((this.headers.get("content-length") || []).flatMap((value) => value.split(",")).map((value) => value.trim()));
    if (lengths.size > 1) throw protocolError("conflicting Content-Length headers");
    const [length] = lengths;
    if (length === undefined) return readToEnd(this.reader);
    if (!/^\d{1,15}$/.test(length)) throw protocolError("bad Content-Length");
    return readSized(this.reader, Number(length));
  }

  /** { content, truncated }: the decoded body, at most `limit` bytes of it. */
  async read(limit) {
    const codings = this.header("content-encoding").toLowerCase().split(",").map((coding) => coding.trim())
      .filter((coding) => coding !== "" && coding !== "identity");
    if (codings.length > 1 || (codings.length === 1 && !["gzip", "x-gzip", "deflate"].includes(codings[0]))) {
      throw new HttpError(
        "DecodingError",
        `Unsupported content encoding ${codings.join(", ")}: this server decodes only ${ACCEPT_ENCODING}`,
      );
    }
    const inflater = codings.length === 1 ? new Inflater(codings[0], limit) : undefined;
    const chunks = [];
    let received = 0;
    const result = (content, truncated) => ({ content: content.length > limit ? content.slice(0, limit) : content, truncated });
    for await (const chunk of this.raw()) {
      received += chunk.length;
      if (inflater) await inflater.write(chunk);
      else chunks.push(chunk);
      if (inflater ? inflater.overLimit : received > limit) {
        return result(Buffer.concat(inflater ? inflater.chunks : chunks), true);
      }
      if (received > limit + MAX_ENCODING_OVERHEAD_BYTES) return result(Buffer.concat(inflater.chunks), true);
    }
    const content = inflater ? await inflater.finish() : Buffer.concat(chunks);
    return result(content, content.length > limit);
  }
}

/** Where a response redirects to, or undefined. */
function redirectTarget(url, response) {
  if (![301, 302, 303, 307, 308].includes(response.status) || !response.headers.has("location")) return undefined;
  const bytes = Buffer.from(response.header("location"), "latin1");
  const utf8 = bytes.toString("utf8");
  const location = utf8.includes("\ufffd") ? bytes.toString("latin1") : utf8;
  let target;
  try {
    target = new URL(location, url);
  } catch (error) {
    throw protocolError(`Invalid URL in location header: ${error.message}.`);
  }
  if (!target.hash) target.hash = url.hash;
  return target;
}

const sameOrigin = (a, b) => a.protocol === b.protocol && hostOf(a) === hostOf(b) && portOf(a) === portOf(b);
const isUpgrade = (from, to) =>
  hostOf(from) === hostOf(to) && from.protocol === "http:" && portOf(from) === 80 && to.protocol === "https:" && portOf(to) === 443;

export class HttpClient {
  /**
   * `proxyFor(url)` gives the proxy for a request. `beforeRequest(url, hop)`
   * runs before each request, redirects included, and `checkAddresses(host,
   * addresses)` before each direct connection: they refuse by throwing.
   */
  constructor({ userAgent, accept = "*/*", timeoutMs, signal, proxyFor, beforeRequest, checkAddresses }) {
    if (/[^\t\x20-\x7e]/.test(userAgent)) throw new HttpError("LocalProtocolError", `Illegal header value ${repr(userAgent)}`);
    Object.assign(this, { userAgent, accept, timeoutMs, signal, proxyFor, beforeRequest, checkAddresses });
    this.cookies = new CookieJar();
  }

  /**
   * GETs `url`, following redirects, and gives the final response to `use`.
   * The bodies of redirects are not read. The connection is closed after.
   */
  async get(url, use) {
    url = new URL(url);
    let authorization;
    for (let hop = 0; ; hop++) {
      await this.beforeRequest(url, hop);
      if (credentials(url)) authorization = basicAuth(credentials(url));
      const response = await this.send(url, authorization);
      try {
        const target = redirectTarget(url, response);
        if (!target) return await use(response);
        if (hop === MAX_REDIRECTS) throw new HttpError("TooManyRedirects", "Exceeded maximum allowed redirects.");
        if (!sameOrigin(url, target) && !isUpgrade(url, target)) authorization = undefined;
        url = target;
      } finally {
        response.close();
      }
    }
  }

  async send(url, authorization) {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new HttpError("UnsupportedProtocol", `Request URL has an unsupported protocol '${url.protocol}//'.`);
    }
    const { timeoutMs, signal } = this;
    const proxy = this.proxyFor(url);
    const { socket, viaProxy } = await connect(
      { protocol: url.protocol, host: hostOf(url), port: portOf(url) },
      proxy,
      readHead,
      { timeoutMs, signal, check: this.checkAddresses },
    );
    const close = () => {
      if (signal) signal.removeEventListener("abort", close);
      socket.destroy();
    };
    if (signal) signal.addEventListener("abort", close);
    try {
      const path = `${url.pathname}${url.search}`;
      const cookie = this.cookies.header(url);
      const lines = [
        `GET ${viaProxy ? `${url.protocol}//${url.host}${path}` : path} HTTP/1.1`,
        `Host: ${url.host}`,
        `Accept: ${this.accept}`,
        "Connection: keep-alive",
        `User-Agent: ${this.userAgent}`,
        `Accept-Encoding: ${ACCEPT_ENCODING}`,
        ...(cookie ? [`Cookie: ${cookie}`] : []),
        ...(authorization ? [`Authorization: ${authorization}`] : []),
        ...(viaProxy && proxy.auth ? [`Proxy-Authorization: ${basicAuth(proxy.auth)}`] : []),
      ];
      const reader = new Reader(socket, timeoutMs);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
      let head;
      do head = await readHead(reader);
      while (head.status < 200 && head.status !== 101);
      this.cookies.store(url, head.headers.get("set-cookie") || []);
      return new Response(url, head, reader, close);
    } catch (error) {
      close();
      throw error;
    }
  }
}

/** The charset parameter of a Content-Type header, or undefined. */
export function charsetOf(contentType) {
  const match = /;\s*charset\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(contentType);
  return match ? strip(match[1] === undefined ? match[2] : match[1]).replace(/^'|'$/g, "") || undefined : undefined;
}
