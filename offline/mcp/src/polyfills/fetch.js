// fetch(), Headers, Request and Response (Node.js 18), from node-fetch 2.
// HTTPS is checked against the bundled CA list, see lib/tls-context.js.
import nodeFetch, { Headers, Request, Response } from "node-fetch";
import { secureContext } from "../lib/tls-context.js";
import https from "https";

if (typeof globalThis.fetch !== "function") {
  let agent;
  const httpsAgent = () => {
    if (!agent) agent = new https.Agent({ secureContext: secureContext() });
    return agent;
  };
  const fetch = (input, init) =>
    nodeFetch(input, {
      agent: ({ protocol }) => (protocol === "https:" ? httpsAgent() : undefined),
      ...init,
    });
  Object.assign(globalThis, { fetch, Headers, Request, Response });
}
