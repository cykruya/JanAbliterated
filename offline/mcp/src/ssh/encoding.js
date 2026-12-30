// ssh-remote-mcp takes every text file for UTF-8. Programs of Windows often write
// UTF-16LE, with or without a byte order mark: it is full of NUL bytes, which made
// such a file look like a binary one. A file is tried as UTF-8 and then as UTF-16LE;
// one that is neither is binary, and so is never written back changed.

const SAMPLE = 8192;
/** What says that a file is no UTF-16LE, and what does so unless it has the mark. */
const NOT_TEXT = /[\0-\x08\x0e-\x1a\x1c-\x1f\p{Cs}]/u;
const UNKNOWN = /\p{Co}|(?![\u{10000}-\u{10ffff}])\p{Cn}/u;

/** `text` as a file in `encoding`. A byte order mark is part of the text. */
export const encode = (text, encoding) => Buffer.from(text, encoding === "utf-16le" ? "utf16le" : "utf8");

/** The text of a file, or nothing if it is a binary one. */
export function decode(raw) {
  const utf8 = raw.toString("utf8");
  if (!raw.includes(0) && encode(utf8).equals(raw)) return { encoding: "utf-8", text: utf8 };
  const text = raw.toString("utf16le");
  return raw.length % 2 || NOT_TEXT.test(text) || (text[0] !== "\ufeff" && UNKNOWN.test(text)) ? undefined : { encoding: "utf-16le", text };
}

/** A new file. One in UTF-16 gets the mark by which programs recognize it. */
export const newFile = (text, encoding) =>
  encode(encoding === "utf-16le" && text[0] !== "\ufeff" ? `\ufeff${text}` : text, encoding);

/** PowerShell: the encoding of the file at `path`, for [IO.File]::ReadLines, which knows the marks. */
export const encodingIn = (path) => `$(& {
  $sample = New-Object byte[] ${SAMPLE}
  $stream = [IO.File]::Open(${path}, 'Open', 'Read', 'ReadWrite, Delete')
  try { $size = $stream.Read($sample, 0, ${SAMPLE}) } finally { $stream.Dispose() }
  $notUtf8 = [Text.Encoding]::UTF8.GetString($sample, 0, $size) -match '\\0|\\ufffd(?!\\ufffd*$)'
  if ($notUtf8 -and [Text.Encoding]::Unicode.GetString($sample, 0, $size - $size % 2) -notmatch '[\\x00-\\x08\\x0e-\\x1a\\x1c-\\x1f\\p{Co}\\ufffe\\uffff]|\\ufffd(?!$)') { [Text.Encoding]::Unicode } else { [Text.Encoding]::UTF8 }
})`;
