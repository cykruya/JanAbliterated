// The settings page. This server is a website as well, for this computer alone, whose
// address the client is told as the capability "jan/settings". There is a key in it, new
// each time the server starts: without that, every account on this computer could read the
// password there, and every page in a browser could try to. See "Settings Page" in
// docs/src/pages/docs/desktop/integrations/mcp-extensions.mdx.
import { randomBytes } from "crypto";
import http from "http";
import page from "./settings-page/page.html";
import texts from "./settings-page/texts.json";
import { variableOf } from "../lib/said.js";
import { PREFIX } from "./said.js";
import said from "./said.json";
import { KEY } from "./break-event.js";
import { FIELDS, presets } from "./cases.js";
import { FIRST } from "./presets.js";

const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
/** More than anyone types into the form. */
const MOST_BYTES = 1024 * 1024;

// A text must not end the script it is in.
const inPage = (value) => JSON.stringify(value).replace(/</g, "\\u003c");
const settings = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith("SSH_REMOTE_MCP_")));
const html = () =>
  page
    .replace("/*texts*/{}", () => inPage(texts))
    .replace("/*presets*/[]", () => inPage(presets))
    .replace("/*first*/[]", () => inPage(FIRST))
    .replace("/*variables*/{}", () => inPage(FIELDS))
    .replace('/*key*/""', () => inPage(KEY))
    .replace("/*said*/[]", () => inPage(Object.entries(said).map(([id, text]) => [variableOf(PREFIX, id), text])))
    .replace("/*settings*/{}", () => inPage(settings()));

async function read(request) {
  const parts = [];
  let length = 0;
  for await (const part of request) {
    length += part.length;
    if (length <= MOST_BYTES) parts.push(part);
  }
  if (length > MOST_BYTES) throw new Error("This is too long.");
  return JSON.parse(Buffer.concat(parts).toString());
}

/** Where the page is, once it is there. */
export let address;

/** Starts the website. `save` gets what the user has changed, by the names of the variables. */
export const servePage = (save) =>
  new Promise((resolve) => {
    const path = `/${randomBytes(16).toString("hex")}/`;
    const server = http.createServer(async (request, response) => {
      const answer = (status, body = "", type = "text/plain") => {
        response.writeHead(status, { ...HEADERS, "Content-Type": `${type}; charset=utf-8` });
        response.end(body);
      };
      // Under another name, it would be a page of somebody else that has its name lead here.
      const isHere = request.headers.host === `127.0.0.1:${server.address().port}` && request.url.split("?")[0] === path;
      if (!isHere) return answer(404);
      if (request.method === "GET") return answer(200, html(), "text/html");
      if (request.method !== "POST") return answer(405);
      try {
        await save(await read(request));
        answer(204);
      } catch (error) {
        answer(400, error.message);
      }
    });
    // Without it, the tools still work.
    server.on("error", () => resolve());
    server.listen(0, "127.0.0.1", () => {
      address = `http://127.0.0.1:${server.address().port}${path}`;
      resolve();
    });
  });
