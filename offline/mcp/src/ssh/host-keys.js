// Which of its keys to ask an SSH server for. A server has several, and
// known_hosts often holds one: the ssh of Windows 10 1809 records the ECDSA key
// and nothing else. ssh asks for the kinds that are known first. `ssh -G`, which
// ssh-remote-mcp goes by, does not say so: a newer ssh prefers Ed25519, and the
// server would seem to have another key than the known one.

/** The kind of a key in SSH's format, whose first field it is. */
const kindOf = (key) => {
  const data = Buffer.from(key, "base64");
  return data.length > 4 ? data.toString("latin1", 4, 4 + data.readUInt32BE(0)) : "";
};

/** ssh2's `algorithms`, asking first for the kinds of the `accepted` keys. */
export function knownFirst(algorithms, known) {
  if (!Array.isArray(algorithms.serverHostKey) || !known) return algorithms;
  const kinds = new Set([...known.accepted].map(kindOf));
  const isKnown = (name) => kinds.has(/^rsa-sha2-/.test(name) ? "ssh-rsa" : name);
  const names = algorithms.serverHostKey;
  return { ...algorithms, serverHostKey: [...names.filter(isKnown), ...names.filter((name) => !isKnown(name))] };
}
