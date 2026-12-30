// Where OpenSSL 3 is installed, the OpenSSL 1.1.1 in Node.js 12 may find an
// openssl.cnf it does not understand, and Node.js then says so instead of
// parsing the first key. Let that be this one: ssh2 tries one when it loads,
// and does without Ed25519 when that fails.
try {
  require("crypto").createPublicKey("not a key");
} catch {}
require("ssh-remote-mcp/dist/index.js");
