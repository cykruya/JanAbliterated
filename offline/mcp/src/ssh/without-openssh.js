// ssh-remote-mcp asks this computer's own ssh for the user's configuration and
// for the keys in known_hosts. Windows can do without it: it is an optional
// feature. This answers in its place, without a configuration.
import crypto from "crypto";
import fs from "fs";
import os from "os";

function configuration(args) {
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const target = args[args.length - 1];
  const at = target.lastIndexOf("@");
  return [
    `hostname ${target.slice(at + 1)}`,
    `user ${option("-l") || (at > 0 ? target.slice(0, at) : os.userInfo().username)}`,
    `port ${option("-p") || 22}`,
    "stricthostkeychecking ask",
    "hostkeyalgorithms ssh-ed25519,ecdsa-sha2-nistp256,ecdsa-sha2-nistp384,ecdsa-sha2-nistp521,rsa-sha2-512,rsa-sha2-256",
    ...["id_rsa", "id_ecdsa", "id_ed25519"].map((name) => `identityfile ~/.ssh/${name}`),
    "userknownhostsfile ~/.ssh/known_hosts",
  ];
}

function isHost(field, host) {
  const [, version, salt, hash] = field.split("|");
  if (version !== "1") return field.split(",").includes(host);
  return crypto.createHmac("sha1", Buffer.from(salt, "base64")).update(host).digest("base64") === hash;
}

function knownKeys(args) {
  const [, host, , file] = args; // -F <host> -f <file>
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  return lines.filter((line) => {
    const fields = line.trim().split(/\s+/);
    return fields.length > 2 && isHost(fields[fields[0].startsWith("@") ? 1 : 0], host);
  });
}

/** What `program` would have answered, were it there. */
export function answerFor(program, args) {
  const lines = /ssh-keygen/i.test(program) ? knownKeys(args) : configuration(args);
  return { stdout: Buffer.from(lines.map((line) => `${line}\n`).join("")), stderr: Buffer.alloc(0), exitCode: 0 };
}
