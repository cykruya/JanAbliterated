// Servers from the time of Linux 2.4 and Windows 2000 only know what ssh has given up since,
// and refuses unless it is told to. It comes last here: with the first that both sides have,
// a server of today never gets that far, and nobody in between can make it.
import crypto from "crypto";

const has = (all, name) => all.includes(name);
const OLD = {
  kex: ["diffie-hellman-group-exchange-sha1", "diffie-hellman-group14-sha1", "diffie-hellman-group1-sha1"],
  cipher: [["aes128-cbc"], ["aes192-cbc"], ["aes256-cbc"], ["3des-cbc", "des-ede3-cbc"], ["blowfish-cbc", "bf-cbc"]].filter(([name, own = name]) => has(crypto.getCiphers(), own)).map(([name]) => name),
  hmac: [["hmac-sha1", "sha1"], ["hmac-sha1-96", "sha1"], ["hmac-md5", "md5"], ["hmac-md5-96", "md5"]].filter(([, own]) => has(crypto.getHashes(), own)).map(([name]) => name),
  serverHostKey: ["ssh-rsa", "ssh-dss"],
};

/** `algorithms` as ssh2 takes them, with the old ones at the end. */
export function withOld(algorithms) {
  const all = { ...algorithms };
  for (const kind in OLD) all[kind] = all[kind] ? [...new Set([...all[kind], ...OLD[kind]])] : { append: OLD[kind] };
  return all;
}
