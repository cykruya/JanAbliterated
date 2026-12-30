// crypto.randomUUID() (Node.js 14.17) and the Web Crypto global (17.6), of
// which only what the bundled servers call is here: random values, digests,
// and HMAC keys that sign and verify. Anything else throws NotSupportedError.
import crypto from "crypto";

function randomUUID() {
  const bytes = crypto.randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

if (typeof crypto.randomUUID !== "function") crypto.randomUUID = randomUUID;

if (typeof globalThis.crypto === "undefined") {
  const HASHES = { "SHA-1": "sha1", "SHA-256": "sha256", "SHA-384": "sha384", "SHA-512": "sha512" };
  const secrets = new WeakMap();

  const unsupported = (what) => {
    const error = new Error(`${what} is not available in this Web Crypto subset`);
    error.name = "NotSupportedError";
    return error;
  };
  const bufferOf = (data) =>
    ArrayBuffer.isView(data)
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : Buffer.from(data);
  const arrayBufferOf = (buffer) =>
    buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  const nameOf = (algorithm) =>
    String(typeof algorithm === "string" ? algorithm : algorithm.name).toUpperCase();
  const hashOf = (algorithm) => {
    const hash = HASHES[nameOf(algorithm)];
    if (!hash) throw unsupported(nameOf(algorithm));
    return hash;
  };
  const hmac = (key, usage, data) => {
    const secret = secrets.get(key);
    if (!secret || !key.usages.includes(usage)) {
      const error = new Error("The key cannot be used for this operation");
      error.name = "InvalidAccessError";
      throw error;
    }
    return crypto.createHmac(secret.hash, secret.bytes).update(bufferOf(data)).digest();
  };

  const subtle = {
    async digest(algorithm, data) {
      return arrayBufferOf(crypto.createHash(hashOf(algorithm)).update(bufferOf(data)).digest());
    },
    async importKey(format, data, algorithm, extractable, usages) {
      if (format !== "raw" || nameOf(algorithm) !== "HMAC") {
        throw unsupported(`importKey(${format}, ${nameOf(algorithm)})`);
      }
      const key = Object.freeze({
        type: "secret",
        extractable: Boolean(extractable),
        algorithm: Object.freeze({ name: "HMAC", hash: algorithm.hash }),
        usages: Object.freeze([...usages]),
      });
      secrets.set(key, { hash: hashOf(algorithm.hash), bytes: Buffer.from(bufferOf(data)) });
      return key;
    },
    async sign(algorithm, key, data) {
      if (nameOf(algorithm) !== "HMAC") throw unsupported(`sign(${nameOf(algorithm)})`);
      return arrayBufferOf(hmac(key, "sign", data));
    },
    async verify(algorithm, key, signature, data) {
      if (nameOf(algorithm) !== "HMAC") throw unsupported(`verify(${nameOf(algorithm)})`);
      const expected = hmac(key, "verify", data);
      const actual = bufferOf(signature);
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    },
  };

  const webcrypto = {
    subtle,
    randomUUID,
    getRandomValues(view) {
      crypto.randomFillSync(view);
      return view;
    },
  };
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true, writable: true });
}
