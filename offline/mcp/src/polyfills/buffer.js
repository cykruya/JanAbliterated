// buffer.isUtf8() (Node.js 18.14) and the "base64url" encoding (14.18), for
// Buffer.from(), buffer.toString() and hash.digest().
import buffer from "buffer";
import crypto from "crypto";

const { Buffer } = buffer;

if (typeof buffer.isUtf8 !== "function") {
  // Decoding replaces what is not UTF-8, so only valid input survives it.
  buffer.isUtf8 = (input) => {
    const bytes = Buffer.isBuffer(input)
      ? input
      : ArrayBuffer.isView(input)
        ? Buffer.from(input.buffer, input.byteOffset, input.byteLength)
        : Buffer.from(input);
    return Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes);
  };
}

if (!Buffer.isEncoding("base64url")) {
  const isBase64url = (encoding) =>
    typeof encoding === "string" && encoding.toLowerCase() === "base64url";
  const toBase64url = (base64) => base64.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

  const { toString } = Buffer.prototype;
  Buffer.prototype.toString = function (encoding, start, end) {
    return isBase64url(encoding)
      ? toBase64url(toString.call(this, "base64", start, end))
      : toString.apply(this, arguments);
  };

  // Its base64 decoder reads the URL-safe alphabet, padded or not.
  const { from, isEncoding } = Buffer;
  Buffer.from = function (value, encoding, length) {
    return isBase64url(encoding) ? from(value, "base64") : from(value, encoding, length);
  };
  Buffer.isEncoding = (encoding) => isBase64url(encoding) || isEncoding(encoding);

  for (const { prototype } of [crypto.Hash, crypto.Hmac]) {
    const { digest } = prototype;
    prototype.digest = function (encoding) {
      return isBase64url(encoding)
        ? toBase64url(digest.call(this, "base64"))
        : digest.apply(this, arguments);
    };
  }
}
