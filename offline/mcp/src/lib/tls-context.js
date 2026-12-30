// One TLS context for every HTTPS request of a server, trusting Mozilla's
// current CA list instead of the one of 2020 inside Node.js 12.20.1.
//
// NODE_EXTRA_CA_CERTS adds certificates (a company's TLS inspection proxy,
// say), as it does for Node.js itself, which only applies it to its own list.
// SSL_CERT_FILE is the name OpenSSL and Python have for the same.
import { readFileSync } from "fs";
import tls from "tls";
import roots from "../data/cacert.pem";

let context;

export function secureContext() {
  if (!context) {
    const ca = [roots];
    for (const variable of ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"]) {
      const file = process.env[variable];
      if (!file) continue;
      try {
        ca.push(readFileSync(file));
      } catch (error) {
        process.stderr.write(`Ignoring ${variable}: ${error.message}\n`);
      }
    }
    context = tls.createSecureContext({ ca });
  }
  return context;
}
