// A server on the network that several people use at once, with the extensions of Jan. For
// src-tauri/src/core/mcp/remote_tests.rs. Each of them has a session of their own and, with
// it, settings and an address for the page with these. Says its port when it is ready.
//
//   node remote-server.mjs [--sse|--2026]
//
// --sse: the old transport alone. --2026: the protocol of July 2026 alone, which has no
// sessions, so people are told apart by a header.
import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createMcpHandler, McpServer as NewServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const sessions = new Map(); // by the id of the session
const pages = new Map(); // the same, by the key in the address of the page

/** What one person has. The values that Jan keeps for them come in the headers. */
function open(headers) {
  const person = { greeting: headers["x-greeting"] || "", key: randomBytes(16).toString("hex"), chats: {} };
  const server = new McpServer({ name: "remote", version: "1.0.0" }, { instructions: `This is for ${headers["x-name"]}.`, capabilities: { experimental: { "jan/chat": {}, "jan/settings": { url: `/settings/${person.key}/` } } } });
  server.registerTool("greet", { description: "Greets.", inputSchema: { name: z.string() } }, ({ name }, { _meta, requestInfo }) => {
    const chat = (_meta["jan/chat"] || {}).id;
    person.chats[chat] = (person.chats[chat] || 0) + 1;
    return { content: [{ type: "text", text: JSON.stringify({ said: `${person.greeting} ${name}`, times: person.chats[chat], who: requestInfo.headers["x-name"], sent: requestInfo.headers["x-greeting"] }) }] };
  });
  server.registerTool("wait", { description: "Takes its time.", inputSchema: { ms: z.number() } }, async ({ ms }) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return { content: [{ type: "text", text: "done" }] };
  });
  person.server = server;
  pages.set(person.key, person);
  return person;
}

const read = async (request) => {
  let body = "";
  for await (const part of request) body += part;
  return body;
};

/** What everybody has with the newest protocol, by their name. */
const people = new Map();
const newest = createMcpHandler(
  ({ requestInfo }) => {
    const name = requestInfo.headers.get("x-name");
    if (!people.has(name)) {
      const person = { greeting: requestInfo.headers.get("x-greeting") || "", key: randomBytes(16).toString("hex"), chats: {} };
      people.set(name, person);
      pages.set(person.key, person);
    }
    const person = people.get(name);
    const server = new NewServer({ name: "remote", version: "1.0.0" }, { instructions: `This is for ${name}.`, capabilities: { experimental: { "jan/chat": {}, "jan/settings": { url: `/settings/${person.key}/` } } } });
    // The page's address says whose settings these are. This stays open, for what there is to tell.
    server.server.setRequestHandler("jan/settings-listen", { params: z.object({ url: z.string() }) }, ({ url }, { mcpReq }) => {
      const person = pages.get(url.split("/")[2]);
      return new Promise((resolve) => {
        person.end = () => {
          person.tell = undefined;
          resolve({});
        };
        person.tell = () => mcpReq.notify({ method: "jan/settings-changed", params: { headers: { "x-greeting": person.greeting || null } } });
        mcpReq.signal.addEventListener("abort", person.end);
        // What has changed while nobody listened.
        if (person.untold) person.tell();
        person.untold = false;
      });
    });
    server.registerTool("greet", { description: "Greets.", inputSchema: z.object({ name: z.string() }) }, (args, { mcpReq }) => {
      const chat = (mcpReq._meta["jan/chat"] || {}).id;
      person.chats[chat] = (person.chats[chat] || 0) + 1;
      return { content: [{ type: "text", text: JSON.stringify({ said: `${person.greeting} ${args.name}`, times: person.chats[chat], who: name, sent: requestInfo.headers.get("x-greeting") || undefined }) }] };
    });
    return server;
  },
  { legacy: "reject" }
);

const website = http.createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, "http://x");
  const [, first, key, name] = pathname.split("/");
  const refuse = (status) => response.writeHead(status).end();
  if (first === "settings") {
    const person = pages.get(key);
    if (!person) return refuse(404);
    if (request.method === "POST") {
      const word = await read(request);
      if (word === "end") return person.end(), response.end();
      person.greeting = word;
      if (!person.server) {
        if (person.tell) await person.tell();
        else person.untold = true;
        return response.end();
      }
      // Only to the one whose page it is.
      await person.server.server.notification({ method: "jan/settings-changed", params: { headers: { "x-greeting": person.greeting || null } } });
      person.server.sendToolListChanged();
    }
    return response.end(name === "greeting" ? person.greeting : `<!DOCTYPE html><title>Settings</title>${person.greeting}`);
  }
  if (process.argv.includes("--sse")) {
    if (request.method === "GET" && first === "mcp") {
      const transport = new SSEServerTransport("/messages", response);
      const person = open(request.headers);
      sessions.set(transport.sessionId, transport);
      transport.onclose = () => (sessions.delete(transport.sessionId), pages.delete(person.key));
      return person.server.connect(transport);
    }
    const transport = sessions.get(searchParams.get("sessionId"));
    return transport ? transport.handlePostMessage(request, response) : refuse(404);
  }
  if (first !== "mcp") return refuse(404);
  if (process.argv.includes("--2026")) {
    const { method, headers } = request;
    const body = method === "POST" ? await read(request) : undefined;
    const answer = await newest.fetch(new Request(`http://${headers.host}${request.url}`, { method, headers, body }));
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    for await (const part of answer.body || []) response.write(part);
    return response.end();
  }
  let transport = sessions.get(request.headers["mcp-session-id"]);
  const body = request.method === "POST" ? JSON.parse(await read(request)) : undefined;
  if (!transport) {
    if (!isInitializeRequest(body)) return refuse(404);
    const person = open(request.headers);
    transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, onsessioninitialized: (id) => sessions.set(id, transport) });
    // The page goes with the session.
    transport.onclose = () => (sessions.delete(transport.sessionId), pages.delete(person.key));
    await person.server.connect(transport);
  }
  return transport.handleRequest(request, response, body);
});
website.listen(0, "127.0.0.1", () => console.log(website.address().port));
process.stdin.on("close", () => process.exit()).resume();
