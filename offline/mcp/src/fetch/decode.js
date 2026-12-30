// From the bytes of a response to its text.
import iconv from "iconv-lite";
import { elementsNamed, parseHtml } from "./dom.js";
import { charsetOf } from "./http.js";

const UTF8 = "utf-8";
const BOMS = [
  [Buffer.from([0xef, 0xbb, 0xbf]), UTF8],
  [Buffer.from([0xff, 0xfe]), "utf-16le"],
  [Buffer.from([0xfe, 0xff]), "utf-16be"],
];
const startsWith = (content, bytes) => content.slice(0, bytes.length).equals(bytes);

/** Names iconv-lite knows that are not text encodings of the web. */
const NOT_TEXT = /^(base64|hex|binary|cesu8|internal|utf7|utf7imap|unicode11utf7)$/;

/** The name iconv-lite has for `charset`, or undefined for an unknown one. */
function textEncoding(charset) {
  const name = (charset || "").toLowerCase().replace(/[^0-9a-z]/g, "");
  // Also x-sjis, x-gbk, x-mac-cyrillic, …
  return [name, name.replace(/^x/, "")].find((id) => id && !NOT_TEXT.test(id) && iconv.encodingExists(id));
}

function decode(content, encoding) {
  if (encoding === "ascii" || encoding === "usascii") return content.toString("latin1").replace(/[\x80-\xff]/g, "\ufffd");
  return /^utf-?8$/.test(encoding) ? content.toString("utf8") : iconv.decode(content, encoding, { stripBOM: false });
}

const headerEncoding = (response) => textEncoding(charsetOf(response.header("content-type")));
const decodeText = (response, content) => decode(content, headerEncoding(response) || UTF8);

/** robots.txt: UTF-8 but for what the header says, without a byte order mark. */
export function decodeRobotsTxt(response, content) {
  if (!headerEncoding(response)) {
    const bom = BOMS.find(([bytes]) => startsWith(content, bytes));
    if (bom) return decode(content.slice(bom[0].length), bom[1]);
  }
  return decodeText(response, content).replace(/^\ufeff+/, "");
}

/** The charset that HTML declares in a <meta> in its first 1024 bytes. */
function declaredCharset(content) {
  const { document } = parseHtml(content.toString("latin1", 0, 1024));
  for (const meta of elementsNamed(document, "meta")) {
    const charset = (meta.getAttribute("charset") || "").trim();
    if (charset) return charset;
    if ((meta.getAttribute("http-equiv") || "").trim().toLowerCase() === "content-type") {
      const found = /charset\s*=\s*["']?\s*([^\s"';]+)/i.exec(meta.getAttribute("content") || "");
      if (found) return found[1];
    }
  }
  return undefined;
}

/**
 * A page: in the charset of the Content-Type header or, for HTML without one,
 * in the one it declares itself, and in UTF-8 otherwise.
 */
export function decodePage(response, content) {
  const mediaType = response.header("content-type").split(";")[0].trim().toLowerCase();
  if (
    headerEncoding(response) ||
    !["", "text/html", "application/xhtml+xml"].includes(mediaType) ||
    BOMS.some(([bytes]) => startsWith(content, bytes))
  ) {
    return decodeText(response, content);
  }
  const encoding = textEncoding(declaredCharset(content));
  // Read in ASCII, so it cannot be true of UTF-16 or anything else in which
  // ASCII text looks different: that is then UTF-8, as the HTML standard says.
  const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join("");
  if (!encoding || decode(Buffer.from(ascii), encoding) !== ascii) return decodeText(response, content);
  return decode(content, encoding);
}
