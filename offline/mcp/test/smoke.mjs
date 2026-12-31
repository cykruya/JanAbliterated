// Starts every bundle in dist with a given Node.js and uses it as an MCP
// client would.
//
//   node test/smoke.mjs [--node <node.exe to test>] [--only <text>] [server ...]
//
// --node  the Node.js that runs the bundles, 12.20.1 in the app (default: the
//         one that runs this file, which has to be 20.19 or later)
// --only  a part of the name of the tests to run (default: all)
//
// The bundles run from a directory of their own, where no node_modules is in
// reach. The servers they were made from run next to them, from node_modules
// and with this Node.js, to compare what they offer. No network is needed.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import zlib from "node:zlib";
import ssh2 from "ssh2";
import { formLike, preset, settingsFor } from "./cases.mjs";
import { Client } from "./client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: options, positionals } = parseArgs({
  options: { node: { type: "string", default: process.execPath }, only: { type: "string", default: "" } },
  allowPositionals: true,
});
const node = path.resolve(options.node);
const version = execFileSync(node, ["--version"], { encoding: "utf8" }).trim();
const isNode12 = version.startsWith("v12.");

// Spaces and letters outside ASCII, as a Windows user's profile may have.
// realpath, since TEMP may be in the short form (RUNNER~1).
const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "mcp smoke tést "));
const bundles = path.join(temp, "bundles");
// Not fs.cpSync, which misspells such a path on Windows in Node.js 22.
fs.mkdirSync(bundles);
for (const file of fs.readdirSync(path.join(here, "..", "dist")))
  fs.copyFileSync(path.join(here, "..", "dist", file), path.join(bundles, file));
const bundle = (name) => path.join(bundles, `${name}.js`);
const installed = (...parts) => path.join(here, "..", "node_modules", ...parts);

const start = (name, args = [], { env, nodeArgs = [] } = {}) =>
  new Client(node, [...nodeArgs, bundle(name), ...args], { env, cwd: temp });

/** Runs `use` with an initialized server, and ends the server either way. */
async function withServer(client, use) {
  try {
    const info = await client.initialize();
    await use(client, info);
    await client.close();
  } finally {
    await client.kill();
  }
}

/**
 * What a server says of itself and offers, which the original has to say too.
 * `change` makes the changes to the original's that are meant to be. It gets this server's, too.
 */
async function sameAsOriginal(client, original, change = () => {}) {
  const offers = async (server, info) => {
    const { tools, prompts } = info.capabilities;
    return {
      info,
      tools: tools && (await server.request("tools/list")),
      prompts: prompts && (await server.request("prompts/list")),
    };
  };
  let mine;
  let theirs;
  await withServer(client, async (server, info) => (mine = await offers(server, info)));
  await withServer(original, async (server, info) => (theirs = await offers(server, info)));
  assert.ok(mine.tools.tools.length > 0);
  change(theirs, mine);
  assert.deepEqual(mine, theirs);
  return mine.tools.tools.map((tool) => tool.name);
}

const listen = (server) =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });

async function unusedPort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** The body of a request. */
async function bodyOf(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

// A key for these tests alone, made anew each time.
const keyFile = path.join(temp, "certificate-key.pem");
const certificateFile = path.join(temp, "certificate.pem");
execFileSync("openssl", [
  "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
  "-subj", "/CN=MCP smoke test", "-addext", "subjectAltName=DNS:google.serper.dev,DNS:scrape.serper.dev,DNS:site.test,DNS:localhost,IP:127.0.0.1",
  "-keyout", keyFile, "-out", certificateFile,
], { stdio: "pipe" });
const certificate = { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certificateFile) };
const trusted = { NODE_EXTRA_CA_CERTS: certificateFile };

// ------------------------------------------------------------------ tests --

const tests = {
  async filesystem(test) {
    const root = path.join(temp, "allowed dir é");
    const outside = path.join(temp, "allowed dir é 2"); // has the first one as a prefix
    fs.mkdirSync(path.join(root, "sub", "deep"), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(root, "one.txt"), "one\ntwo\nthree\nfour\n");
    fs.writeFileSync(path.join(root, "crlf.txt"), "first\r\nsecond\r\n");
    fs.writeFileSync(path.join(root, "sub", "note.md"), "# Notiz ü €\n");
    fs.writeFileSync(path.join(root, "sub", "deep", "data.json"), "{}");
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
    // A junction needs no privileges on Windows, unlike a symbolic link.
    fs.symlinkSync(outside, path.join(root, "link"), "junction");
    const at = (...parts) => path.join(root, ...parts);

    await test("offers the same as the original", () =>
      sameAsOriginal(
        start("filesystem", [root]),
        new Client(process.execPath, [installed("@modelcontextprotocol", "server-filesystem", "dist", "index.js"), root]),
      ));

    await test("reads, writes, edits, searches and lists", () =>
      withServer(start("filesystem", [root]), async (server) => {
        assert.equal(await server.call("list_allowed_directories", {}), `Allowed directories:\n${root}`);
        assert.equal(await server.call("read_text_file", { path: at("one.txt") }), "one\ntwo\nthree\nfour\n");
        assert.equal(await server.call("read_text_file", { path: at("one.txt"), head: 2 }), "one\ntwo");
        assert.equal(await server.call("read_text_file", { path: at("one.txt"), tail: 1 }), "four");
        assert.equal(await server.call("read_text_file", { path: at("crlf.txt"), head: 1 }), "first\r");
        assert.equal(await server.call("read_text_file", { path: at("crlf.txt"), tail: 2 }), "first\r\nsecond\r");

        assert.match(await server.call("create_directory", { path: at("new", "er") }), /^Successfully created directory/);
        assert.match(await server.call("write_file", { path: at("new", "ñ.txt"), content: "grüße 😀\n" }), /^Successfully wrote to/);
        assert.equal(fs.readFileSync(at("new", "ñ.txt"), "utf8"), "grüße 😀\n");
        await server.call("append_file", { path: at("new", "ñ.txt"), content: "more\n" });
        assert.equal(await server.call("read_text_file", { path: at("new", "ñ.txt") }), "grüße 😀\nmore\n");

        const edits = [{ oldText: "two\nthree", newText: "2\n3" }];
        assert.match(await server.call("edit_file", { path: at("one.txt"), edits, dryRun: true }), /-two\n-three\n\+2\n\+3/);
        assert.equal(fs.readFileSync(at("one.txt"), "utf8"), "one\ntwo\nthree\nfour\n");
        await server.call("edit_file", { path: at("one.txt"), edits });
        assert.equal(fs.readFileSync(at("one.txt"), "utf8"), "one\n2\n3\nfour\n");
        await server.call("edit_file", { path: at("crlf.txt"), edits: [{ oldText: "second", newText: "2nd" }] });
        assert.equal(fs.readFileSync(at("crlf.txt"), "utf8"), "first\r\n2nd\r\n");

        const listing = (await server.call("list_directory", { path: root })).split("\n");
        for (const line of ["[FILE] one.txt", "[DIR] sub", "[DIR] new"]) assert.ok(listing.includes(line), `${line} in ${listing}`);
        assert.match(await server.call("list_directory_with_sizes", { path: at("sub") }), /\[FILE\] note\.md +15 B/);
        assert.deepEqual(JSON.parse(await server.call("directory_tree", { path: at("sub") })), [
          { name: "deep", type: "directory", children: [{ name: "data.json", type: "file" }] },
          { name: "note.md", type: "file" },
        ]);
        assert.equal(await server.call("search_files", { path: root, pattern: "**/*.json" }), at("sub", "deep", "data.json"));
        assert.match(await server.call("get_file_info", { path: at("sub", "note.md") }), /size: 15\n[^]*isFile: true/);

        await server.call("move_file", { source: at("crlf.txt"), destination: at("new", "moved.txt") });
        assert.ok(fs.existsSync(at("new", "moved.txt")) && !fs.existsSync(at("crlf.txt")));
        const both = await server.call("read_multiple_files", { paths: [at("sub", "note.md"), at("missing")] });
        assert.match(both, /# Notiz ü €/);
        assert.match(both, /Error - ENOENT/);

        if (process.platform === "win32") {
          const other = at("one.txt").replace(/\\/g, "/").replace(/^\w/, (letter) => letter.toLowerCase());
          assert.equal(await server.call("read_text_file", { path: other }), "one\n2\n3\nfour\n");
        }
      }));

    await test("refuses what is outside, and reports errors", () =>
      withServer(start("filesystem", [root]), async (server) => {
        const denied = /^Access denied - /;
        const secret = path.join(outside, "secret.txt");
        assert.match(await server.callError("read_text_file", { path: secret }), denied);
        assert.match(await server.callError("read_text_file", { path: `${root}${path.sep}..${path.sep}${path.basename(outside)}${path.sep}secret.txt` }), denied);
        assert.match(await server.callError("read_text_file", { path: at("link", "secret.txt") }), denied);
        assert.match(await server.callError("write_file", { path: path.join(outside, "new.txt"), content: "x" }), denied);
        assert.match(await server.callError("write_file", { path: at("link", "new.txt"), content: "x" }), denied);
        assert.match(await server.callError("move_file", { source: at("one.txt"), destination: path.join(outside, "one.txt") }), denied);
        assert.match(await server.callError("list_directory", { path: temp }), denied);
        assert.match(await server.callError("directory_tree", { path: outside }), denied);
        assert.deepEqual(fs.readdirSync(outside), ["secret.txt"]);
        assert.equal(fs.readFileSync(secret, "utf8"), "secret");

        assert.match(await server.callError("read_text_file", { path: at("missing") }), /^ENOENT: /);
        assert.match(await server.callError("edit_file", { path: at("one.txt"), edits: [{ oldText: "nowhere", newText: "" }] }), /Could not find exact match/);
        assert.match(await server.callError("read_text_file", {}), /Invalid arguments/);
        assert.match(await server.callError("no_such_tool", {}), /no_such_tool/);
        // This client cannot ask its user.
        assert.match(await server.callError("delete_file", { path: at("one.txt") }), /^Nothing was deleted: /);
        assert.ok(fs.existsSync(at("one.txt")));
      }));

    await test("deletes with --allow-unconfirmed-delete", () =>
      withServer(start("filesystem", ["--allow-unconfirmed-delete", root]), async (server) => {
        await server.call("delete_file", { path: at("one.txt") });
        assert.ok(!fs.existsSync(at("one.txt")));
        assert.match(await server.callError("delete_directory", { path: at("new") }), /not empty/);
        await server.call("delete_directory", { path: at("new", "er") });
        assert.ok(!fs.existsSync(at("new", "er")));
        assert.match(await server.callError("delete_file", { path: path.join(outside, "secret.txt") }), /^Access denied - /);
        assert.deepEqual(fs.readdirSync(outside), ["secret.txt"]);
      }));
  },

  async "sequential-thinking"(test) {
    await test("offers the same as the original", () =>
      sameAsOriginal(
        start("sequential-thinking"),
        new Client(process.execPath, [installed("@modelcontextprotocol", "server-sequential-thinking", "dist", "index.js")]),
      ));

    await test("thinks twice", () =>
      withServer(start("sequential-thinking"), async (server) => {
        const think = async (args) => JSON.parse(await server.call("sequentialthinking", { totalThoughts: 2, ...args }));
        assert.deepEqual(await think({ thought: "First, ✓", thoughtNumber: 1, nextThoughtNeeded: true }), {
          thoughtNumber: 1, totalThoughts: 2, nextThoughtNeeded: true, branches: [], thoughtHistoryLength: 1,
        });
        assert.deepEqual(await think({ thought: "Then", thoughtNumber: 2, nextThoughtNeeded: false }), {
          thoughtNumber: 2, totalThoughts: 2, nextThoughtNeeded: false, branches: [], thoughtHistoryLength: 2,
        });
        assert.match(await server.callError("sequentialthinking", { thought: 5 }), /Invalid arguments/);
      }));
  },

  async serper(test) {
    const requests = [];
    const site = https.createServer(certificate, async (request, response) => {
      const body = JSON.parse(await bodyOf(request));
      requests.push({ host: request.headers.host, url: request.url, key: request.headers["x-api-key"], body });
      if (request.headers["x-api-key"] !== "good key") {
        response.writeHead(403, "Forbidden", { "Content-Type": "application/json" });
        return response.end('{"message":"Unauthorized.","statusCode":403}');
      }
      response.setHeader("Content-Type", "application/json");
      response.setHeader("Content-Encoding", "gzip");
      const answer =
        request.headers.host === "scrape.serper.dev"
          ? { text: "The page’s text", metadata: { title: "Tïtle" }, credits: 2 }
          : {
              searchParameters: { q: body.q, type: "search", engine: "google" },
              organic: [{ title: "Grüße 😀", link: "https://example.com/", displayedLink: "example.com", snippet: "A result", position: 1 }],
              credits: 1,
            };
      return response.end(zlib.gzipSync(JSON.stringify(answer)));
    });
    const port = await listen(site);
    const env = { SERPER_API_KEY: "good key", SMOKE_REDIRECT_PORT: String(port) };
    const nodeArgs = ["-r", path.join(here, "redirect.cjs")];

    try {
      await test("offers the same as the original", () =>
        sameAsOriginal(
          start("serper", [], { env }),
          new Client(process.execPath, [installed("serper-search-scrape-mcp-server", "build", "index.js")], { env }),
        ));

      await test("searches and scrapes (a stand-in for serper.dev)", () =>
        withServer(start("serper", [], { env: { ...env, ...trusted }, nodeArgs }), async (server) => {
          const found = await server.call("google_search", { q: "süß", num: 5 });
          assert.match(found, /Grüße 😀/);
          assert.match(await server.call("scrape", { url: "https://example.com/" }), /The page’s text/);
          assert.deepEqual(requests.map(({ host, url, key }) => ({ host, url, key })), [
            { host: "google.serper.dev", url: "/search", key: "good key" },
            { host: "scrape.serper.dev", url: "/", key: "good key" },
          ]);
          assert.equal(requests[0].body.q, "süß");
          assert.equal(requests[1].body.url, "https://example.com/");
          assert.match(await server.callError("google_search", {}), /Invalid arguments/);
        }));

      await test("reports a refused key", () =>
        withServer(start("serper", [], { env: { ...env, ...trusted, SERPER_API_KEY: "bad key" }, nodeArgs }), async (server) => {
          assert.match(await server.callError("google_search", { q: "x" }), /Serper API error: 403 Forbidden - .*Unauthorized/);
        }));

      await test("does not trust a certificate of nobody", async () => {
        const before = requests.length;
        await withServer(start("serper", [], { env, nodeArgs }), async (server) => {
          assert.match(await server.callError("google_search", { q: "x" }), /self.signed certificate|fetch failed/);
        });
        assert.equal(requests.length, before);
      });

      await test("ends without a key", async () => {
        const server = start("serper");
        await server.exited;
        assert.equal(server.stderr.trim(), "SERPER_API_KEY environment variable is required");
        await server.close({ code: 1 });
      });
    } finally {
      site.closeAllConnections();
      site.close();
    }
  },

  async fetch(test) {
    const sentence = "The quick brown fox jumps over the lazy dog, which, being lazy, did not mind at all. ";
    const page = (body) => `<!DOCTYPE html><html><head><title>Example page</title></head><body>${body}</body></html>`;
    const article = page(
      `<nav><a href="/">Home</a></nav><article><h1>A <em>great</em> heading</h1><p>${sentence.repeat(4)}</p>` +
        '<p>With <b>bold</b>, <a href="https://example.com/a_b">a link</a> and snake_case.</p>' +
        "<ul><li>one<ul><li>nested</li></ul></li><li>two</li></ul><pre>x = 1\n  y</pre>" +
        "<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>" +
        `<p>${sentence.repeat(4)}</p></article><footer>Imprint</footer>`,
    );
    const text = sentence.repeat(4).trim();
    const markdown =
      `# Example page\n\n## A *great* heading\n\n${text}\n\n` +
      "With **bold**, [a link](https://example.com/a_b) and snake\\_case.\n\n* one\n  + nested\n* two\n\n" +
      `\`\`\`\nx = 1\n  y\n\`\`\`\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n${text}`;

    const HTML = { "Content-Type": "text/html" };
    const PLAIN = { "Content-Type": "text/plain; charset=utf-8" };
    const windows1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]); // Привет
    const shiftJis = Buffer.from([0x93, 0xfa, 0x96, 0x7b]); // 日本
    const robots = "User-agent: *\nDisallow: /private\n";
    const pages = {
      "/robots.txt": [200, PLAIN, robots],
      "/article": [200, HTML, article],
      "/gzip": [200, { ...HTML, "Content-Encoding": "gzip" }, zlib.gzipSync(article)],
      "/deflate": [200, { ...PLAIN, "Content-Encoding": "deflate" }, zlib.deflateSync("deflated")],
      "/cyrillic": [200, { "Content-Type": "text/html; charset=windows-1251" }, Buffer.concat([Buffer.from("<p>"), windows1251])],
      "/japanese": [200, HTML, Buffer.concat([Buffer.from("<html><head><meta charset=shift_jis></head><p>"), shiftJis])],
      "/digits": [200, PLAIN, "0123456789".repeat(3)],
      "/emoji": [200, PLAIN, "😀".repeat(6)],
      "/json": [200, { "Content-Type": "application/json" }, '{"a": "é"}'],
      "/empty": [200, HTML, "<html><body></body></html>"],
      "/private/page": [200, PLAIN, "private"],
      "/moved": [302, { Location: "/digits" }, ""],
      "/moved-to-private": [302, { Location: "/private/page" }, ""],
      "/broken": [500, PLAIN, "broken"],
    };
    const seen = [];
    const answer = (request, response) => {
      seen.push(`${request.url} ${request.headers["user-agent"]}`);
      if (request.url === "/hang") return undefined;
      if (request.url === "/headers") return response.writeHead(200, PLAIN).end(JSON.stringify(request.headers));
      const [status, headers, body] = pages[request.url] || [404, PLAIN, "not found"];
      return response.writeHead(status, headers).end(body);
    };
    const site = http.createServer(answer);
    const secureSite = https.createServer(certificate, answer);
    const proxied = [];
    // Forwards everything to the two sites above, whatever its host.
    const proxy = http.createServer((request, response) => {
      proxied.push(`${request.method} ${request.url}`);
      const { pathname } = new URL(request.url);
      const forward = http.request({ host: "127.0.0.1", port: site.address().port, path: pathname, headers: request.headers }, (answered) => {
        response.writeHead(answered.statusCode, answered.headers);
        answered.pipe(response);
      });
      forward.end();
    });
    proxy.on("connect", (request, socket) => {
      proxied.push(`CONNECT ${request.url}`);
      const upstream = net.connect(secureSite.address().port, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
        upstream.pipe(socket).pipe(upstream);
      });
      for (const end of [socket, upstream]) end.on("error", () => {});
    });
    const base = `http://127.0.0.1:${await listen(site)}`;
    const securePort = await listen(secureSite);
    const proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
    const raw = (type) => `Content type ${type} cannot be simplified to markdown, but here is the raw content:\n`;
    const local = ["--allow-private-ips"];

    try {
      await test("offers the tool and the prompt of mcp-server-fetch", () =>
        withServer(start("fetch"), async (server, info) => {
          assert.equal(info.serverInfo.name, "mcp-fetch");
          const { tools } = await server.request("tools/list");
          assert.deepEqual(tools.map((tool) => tool.name), ["fetch"]);
          const { properties, required } = tools[0].inputSchema;
          assert.deepEqual(required, ["url"]);
          assert.equal(properties.max_length.default, 5000);
          assert.equal(properties.start_index.default, 0);
          assert.equal(properties.raw.default, false);
          const { prompts } = await server.request("prompts/list");
          assert.deepEqual(prompts.map(({ name, arguments: args }) => [name, args.map((argument) => argument.name)]), [["fetch", ["url"]]]);
        }));

      await test("simplifies pages to Markdown", () =>
        withServer(start("fetch", local), async (server) => {
          assert.equal(await server.call("fetch", { url: `${base}/article` }), `Contents of ${base}/article:\n${markdown}`);
          assert.equal(await server.call("fetch", { url: `${base}/gzip` }), `Contents of ${base}/gzip:\n${markdown}`);
          assert.equal(await server.call("fetch", { url: `${base}/article`, raw: true }), `${raw("text/html")}Contents of ${base}/article:\n${article}`);
          assert.equal(await server.call("fetch", { url: `${base}/cyrillic` }), `Contents of ${base}/cyrillic:\nПривет`);
          assert.equal(await server.call("fetch", { url: `${base}/japanese` }), `Contents of ${base}/japanese:\n日本`);
          assert.equal(await server.call("fetch", { url: `${base}/deflate` }), `${raw(PLAIN["Content-Type"])}Contents of ${base}/deflate:\ndeflated`);
          assert.equal(await server.call("fetch", { url: `${base}/json` }), `${raw("application/json")}Contents of ${base}/json:\n{"a": "é"}`);
          assert.match(await server.call("fetch", { url: `${base}/empty` }), /<error>Page failed to be simplified from HTML<\/error>$/);
        }));

      await test("cuts long content and continues it", () =>
        withServer(start("fetch", local), async (server) => {
          const url = `${base}/digits`;
          const prefix = `${raw(PLAIN["Content-Type"])}Contents of ${url}:\n`;
          const more = (next) => `\n\n<error>Content truncated. Call the fetch tool with a start_index of ${next} to get more content.</error>`;
          assert.equal(await server.call("fetch", { url, max_length: 12 }), `${prefix}012345678901${more(12)}`);
          assert.equal(await server.call("fetch", { url, max_length: 12, start_index: 12 }), `${prefix}234567890123${more(24)}`);
          assert.equal(await server.call("fetch", { url, max_length: 12, start_index: 24 }), `${prefix}456789`);
          assert.equal(await server.call("fetch", { url, start_index: 30 }), `${prefix}<error>No more content available.</error>`);
          // Characters, not UTF-16 code units.
          assert.match(await server.call("fetch", { url: `${base}/emoji`, max_length: 2, start_index: 1 }), /:\n😀😀\n\n<error>.* start_index of 3 /);
        }));

      await test("reports errors", () =>
        withServer(start("fetch", [...local, "--timeout-ms", "700"]), async (server) => {
          const failure = (url, args) => server.callError("fetch", { url, ...args });
          assert.equal(await failure(`${base}/missing`), `Error executing tool fetch: Failed to fetch ${base}/missing - status code 404`);
          assert.match(await failure(`${base}/broken`), /status code 500$/);
          assert.match(await failure(`${base}/hang`), /Failed to fetch .*\/hang: timed out after 700 ms: ReadTimeout/);
          assert.match(await failure(`http://127.0.0.1:${await unusedPort()}/`), /Failed to fetch robots\.txt .* due to a connection issue/);
          assert.match(await failure("not a url"), /url\n {2}Input should be a valid URL/);
          assert.match(await failure(`${base}/digits`, { max_length: 0 }), /max_length\n {2}Input should be greater than or equal to 1/);
        }));

      await test("keeps to robots.txt, except for the prompt", () =>
        withServer(start("fetch", local), async (server) => {
          const refusal = await server.callError("fetch", { url: `${base}/private/page` });
          assert.ok(refusal.startsWith(`Error executing tool fetch: The sites robots.txt (${base}/robots.txt), specifies that autonomous fetching of this page is not allowed, <useragent>ModelContextProtocol/1.0 (Autonomous; +https://github.com/modelcontextprotocol/servers)</useragent>\n<url>${base}/private/page</url><robots>\n${robots}\n</robots>`), refusal);
          assert.match(await server.callError("fetch", { url: `${base}/moved-to-private` }), /specifies that autonomous fetching/);
          assert.match(await server.call("fetch", { url: `${base}/moved` }), /0123456789$/);
          seen.length = 0;
          const { messages } = await server.request("prompts/get", { name: "fetch", arguments: { url: `${base}/private/page` } });
          assert.match(messages[0].content.text, /private$/);
          assert.deepEqual(seen, ["/private/page ModelContextProtocol/1.0 (User-Specified; +https://github.com/modelcontextprotocol/servers)"]);
        }));

      await test("takes --ignore-robots-txt and --user-agent", () =>
        withServer(start("fetch", [...local, "--ignore-robots-txt", "--user-agent=Smoke/1"]), async (server) => {
          seen.length = 0;
          assert.match(await server.call("fetch", { url: `${base}/private/page` }), /private$/);
          assert.deepEqual(seen, ["/private/page Smoke/1"]);
        }));

      await test("says what the user wants it to, and waits as long", async () => {
        const silent = await listen(net.createServer(() => {}));
        const env = { FETCH_TEXT_CONTENTS: "$(url) says: $(CONTENT)", FETCH_TEXT_RAW: "", FETCH_ROBOTS_TIMEOUT_MS: "300" };
        await withServer(start("fetch", local, { env }), async (server) => {
          assert.equal(await server.call("fetch", { url: `${base}/json` }), `${base}/json says: {"a": "é"}`);
          const begun = Date.now();
          assert.match(await server.callError("fetch", { url: `http://127.0.0.1:${silent}/` }), /robots\.txt/);
          assert.ok(Date.now() - begun < 3000, `took ${Date.now() - begun} ms`);
        });
      });

      await test("refuses private addresses by default", () =>
        withServer(start("fetch"), async (server) => {
          seen.length = 0;
          assert.match(
            await server.callError("fetch", { url: `${base}/digits` }),
            /Refused to fetch .*: 127\.0\.0\.1 resolves to 127\.0\.0\.1, which is not a public address\. Start the server with --allow-private-ips/,
          );
          assert.deepEqual(seen, []);
        }));

      await test("speaks HTTPS, to sites it can trust", async () => {
        const url = `https://localhost:${securePort}/digits`;
        await withServer(start("fetch", local, { env: trusted }), async (server) =>
          assert.match(await server.call("fetch", { url }), /0123456789$/),
        );
        await withServer(start("fetch", [...local, "--ignore-robots-txt"]), async (server) =>
          assert.match(await server.callError("fetch", { url }), /ConnectError\('certificate verify failed: self.signed certificate/),
        );
      });

      await test("goes through a proxy", async () => {
        const viaProxy = async (args, env) => {
          proxied.length = 0;
          await withServer(start("fetch", [...local, ...args], { env: { ...trusted, ...env } }), async (server) => {
            assert.match(await server.call("fetch", { url: "http://site.test/digits" }), /0123456789$/);
            assert.match(await server.call("fetch", { url: "https://site.test/digits" }), /0123456789$/);
          });
          return [...proxied];
        };
        const all = [
          "GET http://site.test/robots.txt", "GET http://site.test/digits",
          "CONNECT site.test:443", "CONNECT site.test:443",
        ];
        assert.deepEqual(await viaProxy(["--proxy-url", proxyUrl]), all);
        assert.deepEqual(await viaProxy([], { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, NO_PROXY: "127.0.0.1" }), all);
      });

      await test("refuses arguments it does not know", async () => {
        const server = start("fetch", ["--bogus"]);
        await server.exited;
        assert.match(server.stderr, /^usage: .*\n[^]*error: unrecognized arguments: --bogus\n$/);
        await server.close({ code: 2 });
      });
    } finally {
      for (const server of [site, secureSite, proxy]) {
        server.closeAllConnections();
        server.close();
      }
    }
  },

  async ssh(test) {
    const { Server, utils, AgentProtocol } = ssh2;
    const windows = process.platform === "win32";
    const home = path.join(temp, "ssh home é");
    const there = path.join(temp, "remote ü"); // the other computer's files
    // Of what a chat has there, by its id. A client that names none has one, too.
    const chatFolder = (id = "default") => path.join(there, ...(windows ? ["AppData", "Roaming"] : [".local", "share"]), "JanAbliterated", "ssh-workspace", "threads", id);
    fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
    fs.mkdirSync(there);
    const password = 'pä "$s';
    /** Now and then, ssh2 makes one that it cannot read itself. */
    const makeKey = (kind, more = {}) => {
      for (;;) {
        const key = utils.generateKeyPairSync(kind, more);
        if (!(utils.parseKey(key.private, more.passphrase) instanceof Error)) return key;
      }
    };
    const keys = {
      ed25519: makeKey("ed25519"),
      ecdsa: makeKey("ecdsa", { bits: 256 }),
      other: makeKey("ed25519"),
    };
    const user = makeKey("ed25519", { passphrase: "pass é", cipher: "aes256-ctr" });
    const userKey = utils.parseKey(user.private, "pass é");
    const keyFile = path.join(home, ".ssh", "id_test");
    fs.writeFileSync(keyFile, user.private);
    // One the program ssh can use without anybody to ask.
    const plain = makeKey("ed25519");
    const plainKey = utils.parseKey(plain.private);
    const plainFile = path.join(home, ".ssh", "id_plain");
    fs.writeFileSync(plainFile, plain.private, { mode: 0o600 });

    // The other computer is this one: a server with two host keys that runs what
    // it is told to, with cmd.exe on Windows, as OpenSSH does there. (With
    // OpenSSH itself: windows-host.mjs.) Without SFTP, files go through commands,
    // which only a Unix shell can do.
    let withSftp = true;
    // Some servers of Windows begin above the drives, and older systems are not in C:\Windows.
    let aboveDrives = false;
    /** Nor is there any system that this one could not have. Here, all is in what a computer has shared. */
    let shared = false;
    let connections = 0;
    /** How many commands a connection has had at the same time. */
    let mostAtOnce = 0;
    const serveFiles = (sftp) => {
      const { STATUS_CODE: STATUS, OPEN_MODE } = utils.sftp;
      // Without a whole path, it begins in the folder of the user.
      const local = (name) => shared ? path.join(there, name.replace(/^\/\/127\.0\.0\.1\/storage\/0(?=\/|$)/, "").replace(/\\/g, "-")) : path.resolve(there, windows ? name.replace(/^\/(?=[a-z]:)/i, "") : name);
      const handles = [];
      const answer = (id, work) => {
        try {
          work();
        } catch (error) {
          sftp.status(id, error.code === "ENOENT" ? STATUS.NO_SUCH_FILE : STATUS.FAILURE, error.message);
        }
      };
      const on = (event, work) => sftp.on(event, (id, ...rest) => answer(id, () => work(id, ...rest)));
      const done = (event, work) => on(event, (id, ...rest) => (work(...rest), sftp.status(id, STATUS.OK)));
      const attributes = (stat) => ({ mode: stat.mode, uid: 0, gid: 0, size: stat.size, atime: 0, mtime: Math.floor(stat.mtimeMs / 1000) });
      const open = (id, value) => sftp.handle(id, Buffer.from([handles.push(value) - 1]));
      on("OPEN", (id, name, flags) => {
        const { WRITE, CREAT, TRUNC, EXCL } = OPEN_MODE;
        const mode = !(flags & WRITE) ? "r" : flags & EXCL ? "wx+" : flags & TRUNC ? "w+" : flags & CREAT && !fs.existsSync(local(name)) ? "w+" : "r+";
        open(id, fs.openSync(local(name), mode));
      });
      on("OPENDIR", (id, name) => open(id, fs.readdirSync(local(name)).map((filename) => ({ filename, longname: filename, attrs: attributes(fs.lstatSync(path.join(local(name), filename))) }))));
      on("READDIR", (id, handle) => {
        const names = handles[handle[0]].splice(0);
        return names.length > 0 ? sftp.name(id, names) : sftp.status(id, STATUS.EOF);
      });
      on("READ", (id, handle, offset, length) => {
        const data = Buffer.alloc(length);
        const read = fs.readSync(handles[handle[0]], data, 0, length, offset);
        return read > 0 ? sftp.data(id, data.subarray(0, read)) : sftp.status(id, STATUS.EOF);
      });
      done("WRITE", (handle, offset, data) => fs.writeSync(handles[handle[0]], data, 0, data.length, offset));
      done("CLOSE", (handle) => typeof handles[handle[0]] === "number" && fs.closeSync(handles[handle[0]]));
      done("REMOVE", (name) => fs.unlinkSync(local(name)));
      done("MKDIR", (name) => fs.mkdirSync(local(name)));
      done("RMDIR", (name) => fs.rmdirSync(local(name)));
      // As with OpenSSH, it does not put a file in the place of another.
      done("RENAME", (from, to) => {
        if (fs.existsSync(local(to))) throw new Error("it exists");
        fs.renameSync(local(from), local(to));
      });
      done("SETSTAT", (name, { mode }) => mode !== undefined && fs.chmodSync(local(name), mode & 0o777));
      done("FSETSTAT", () => {});
      on("FSTAT", (id, handle) => sftp.attrs(id, attributes(fs.fstatSync(handles[handle[0]]))));
      on("STAT", (id, name) => aboveDrives && /^\/c:\/windows$/i.test(name) ? sftp.status(id, STATUS.NO_SUCH_FILE) : sftp.attrs(id, attributes(fs.statSync(local(name)))));
      on("LSTAT", (id, name) => sftp.attrs(id, attributes(fs.lstatSync(local(name)))));
      on("REALPATH", (id, name) => sftp.name(id, [{ filename: name === "." && shared ? "//127.0.0.1/storage/0/Users/Operator" : name === "." ? aboveDrives ? "/" : there.replace(/\\/g, "/").replace(/^(?=[a-z]:)/i, "/") : name }]));
    };
    const logins = [];
    const sessions = new Set();
    /** The environment there, as far as it is another one. */
    let bare = {};
    let lastClient;
    const serve = (client) => {
      connections++;
      lastClient = client;
      sessions.add(client.on("close", () => sessions.delete(client)));
      client.on("error", () => {}); // the client refused the host key
      client.on("authentication", (context) => {
        const right =
          ["tester", "test er"].includes(context.username) &&
          (context.method === "password"
            ? context.password === password
            : context.method === "publickey" &&
              [userKey, plainKey].some((key) => context.key.data.equals(key.getPublicSSH()) && (!context.signature || key.verify(context.blob, context.signature, context.hashAlgo) === true)));
        if (context.method === "password" && !right) logins.push("refused");
        if (!right) return context.reject(["password", "publickey"]);
        if (context.method === "password" || context.signature) logins.push(context.method);
        return context.accept();
      });
      client.on("session", (accept) => {
        const session = accept();
        let hasTerminal = false;
        session.on("pty", (acceptPty) => ((hasTerminal = true), acceptPty && acceptPty()));
        session.on("exec", (acceptExec, reject, { command }) => {
          const channel = acceptExec();
          // A connection never has more than one shell. (Without ssh-bridge, one takes two channels, and one that is only tried goes at once.)
          client.commands = (client.commands || 0) + 1;
          mostAtOnce = Math.max(mostAtOnce, client.commands);
          const environment = { ...process.env, HOME: there, XDG_DATA_HOME: "", TMPDIR: temp };
          const run = hasTerminal
            ? // Everything goes through a terminal, with its own output for errors as well.
              spawn("python3", ["-c", "import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(['sh', '-c', sys.argv[1]])))", command], { detached: true, cwd: there, env: environment })
            : windows
            ? spawn("cmd.exe", ["/d", "/s", "/c", `"${command}"`], { windowsVerbatimArguments: true, windowsHide: true, cwd: there, env: { ...process.env, ...bare } })
            : spawn("sh", ["-c", command], { detached: true, cwd: there, env: environment });
          channel.pipe(run.stdin).on("error", () => {});
          run.stdout.pipe(channel, { end: false });
          run.stderr.pipe(channel.stderr, { end: false });
          run.on("close", (code, signal) => {
            client.commands--;
            if (signal) channel.exit(signal.slice(3));
            else channel.exit(code);
            channel.end();
          });
          channel.on("close", () => {
            if (run.exitCode !== null || run.signalCode !== null) return;
            if (windows) spawn("taskkill", ["/pid", String(run.pid), "/t", "/f"], { stdio: "ignore" });
            else process.kill(-run.pid);
          });
        });
        session.on("sftp", (acceptSftp, reject) => (withSftp ? serveFiles(acceptSftp()) : reject()));
      });
    };
    const remote = new Server({ hostKeys: [keys.ed25519.private, keys.ecdsa.private] }, serve);
    const port = await listen(remote);

    // ssh takes the user's folder from the system, whatever the environment
    // says, so a configuration has to name what is in it.
    const quoted = (file) => `"${file.replaceAll("\\", "/")}"`;
    const knownHosts = path.join(home, ".ssh", "known_hosts");
    const configure = (more = "") => fs.writeFileSync(path.join(home, "config"), `Host *\n  UserKnownHostsFile ${quoted(knownHosts)}\n  GlobalKnownHostsFile ${quoted(path.join(home, "none"))}\n  IdentityAgent none\n  IdentityFile none\n${more}`);
    const knowsHost = (...known) => fs.writeFileSync(knownHosts, `# comment\n${known.map((key) => `[127.0.0.1]:${port} ${key.public}\n`).join("")}`);
    configure();
    const target = `tester@127.0.0.1:${port}`;
    const environment = {
      HOME: home,
      USERPROFILE: home,
      SSH_REMOTE_MCP_SSH_CONFIG: path.join(home, "config"),
      SSH_REMOTE_MCP_MODEL_DECIDES: "false",
      SSH_REMOTE_MCP_HOST: `127.0.0.1:${port}`,
      SSH_REMOTE_MCP_USER: "tester",
      SSH_REMOTE_MCP_PASSWORD: "",
      SSH_REMOTE_MCP_LOCAL_FOLDERS: "",
    };
    /** The server with the settings of a user, but for `more`. */
    const ssh = (more = {}) => start("ssh", [], { env: { ...environment, SSH_REMOTE_MCP_PASSWORD: password, ...more } });
    const decides = { SSH_REMOTE_MCP_MODEL_DECIDES: "true" };
    const run = { command: "echo hello" };
    const saysHello = (client) => withServer(client, async (server) => assert.match(await server.call("ssh_exec", run), /hello\r?\n\s*Exit code: 0$/));
    /** Nothing in it says where the other computer is, or who logs in there. */
    const tellsNothing = (value) => {
      const text = JSON.stringify(value);
      assert.doesNotMatch(text, new RegExp(`127\\.0\\.0\\.1|tester|localhost|\\b${port}\\b`), text);
      return value;
    };

    const system = windows ? "powershell-file" : "unix-file";
    /** Settings with one case, for every computer, and with this form. What it does not say of the shell is empty. */
    const withForm = (form) => settingsFor(formLike(system, form));

    try {
      await test("offers the same as the original when the model decides, but for what is changed on purpose", () =>
        sameAsOriginal(
          ssh(decides),
          new Client(process.execPath, [installed("ssh-remote-mcp", "dist", "index.js")], { env: environment }),
          ({ info, tools }, mine) => {
            info.capabilities.experimental = { "jan/chat": {}, "jan/progress": {} };
            assert.ok(mine.info.capabilities.experimental["jan/settings"].url);
            delete mine.info.capabilities.experimental["jan/settings"];
            const about = info.instructions.indexOf("\nTool bug reporting");
            assert.notEqual(about, -1);
            const goBack = mine.info.instructions.indexOf("\nGoing back:");
            assert.match(mine.info.instructions.slice(goBack), /git reset --hard/);
            info.instructions = info.instructions.slice(0, about) + mine.info.instructions.slice(goBack);
            const before = "ssh_exec and ssh_bg_start require explicit `cwd` (use '~' for system-wide commands like systemctl/df). Execution aborts if cwd does not exist.";
            assert.ok(info.instructions.includes(before));
            info.instructions = info.instructions
              .replace("call ssh_read/ssh_edit/ssh_exec/", "call ssh_read/ssh_edit/ssh_NewShell/")
              .replace(before, "ssh_NewShell opens a shell that starts in that folder, and ssh_RunCommand runs commands in it: `cd` holds for the next command there.")
              .replace("- All remote paths MUST be explicit absolute paths (/etc/..., C:\\...) or home-relative ~/... paths.", "- Remote paths are absolute (/etc/..., C:\\...), home-relative (~/...) or relative to the folder that this conversation has on the remote computer. It is deleted together with the conversation.");
            // Every command can go on in the background.
            tools.tools = tools.tools.filter(({ name }) => !name.startsWith("ssh_bg_"));
            // Commands run in shells that stay.
            const ours = mine.tools.tools.filter(({ name }) => /^ssh_[A-Z]/.test(name));
            assert.deepEqual(ours.map(({ name, inputSchema: { required = [] } }) => [name, ...required]), [["ssh_NewShell", "target"], ["ssh_RunCommand", "shell", "command"], ["ssh_QueryShells"], ["ssh_QueryShellStatus", "shell"], ["ssh_InterruptShell", "shell"], ["ssh_KillShell", "shell"]]);
            const { description, _meta, inputSchema: { properties: { timeout_seconds: time, max_output_bytes: output } } } = ours[1];
            const syntax = `It depends on the computer, and ssh_connect says which of these it is:\n- Windows: ${preset("powershell-file").instructions}\n- Linux: ${preset("unix-file").instructions}`;
            assert.equal(_meta["jan/note"], syntax);
            assert.ok(description.endsWith(` ${syntax} The shell starts in a folder of this conversation, which is deleted together with it. The folder and the variables a command sets are there for the next one in the same shell.`), description);
            assert.deepEqual([time.maximum, time.description], [2000000, "Stop the command after this many seconds (default: no limit, max: no limit)"]);
            assert.deepEqual([output.default, output.maximum], [262144, 262144]);
            tools.tools.splice(tools.tools.findIndex(({ name }) => name === "ssh_exec"), 1, ...ours);
            for (const tool of tools.tools) {
              const { name, inputSchema: { properties } } = tool;
              if (ours.includes(tool)) continue;
              assert.equal("ssh_config" in properties, ["ssh_hosts", "ssh_connect"].includes(name), name);
              assert.equal("shell" in properties, name === "ssh_connect", name);
              delete properties.ssh_config;
              delete properties.shell;
              for (const key of ["path", "remote_path"]) {
                if (/^Explicit remote/.test((properties[key] || {}).description)) properties[key].description = "Path on the remote computer: absolute (e.g. /etc/nginx/nginx.conf or C:\\Services\\app.json), ~/..., or relative to the folder of this conversation, in which the shell starts";
              }
              if (name === "ssh_upload") {
                tool._meta = { "jan/fileUpload": { accept: ["*.*"], pathArgument: "local_path" } };
                properties.target.description += " Default: the target used last";
                properties.remote_path.description += " Default: the name of the file, in the folder of this conversation";
                tool.inputSchema.required = ["local_path"];
              }
              if (name === "ssh_hosts") delete tool.inputSchema.additionalProperties; // it takes nothing now
              if (name === "ssh_write") {
                properties.content.description = properties.content.description.replace("UTF-8 ", "");
                properties.encoding = { type: "string", enum: ["utf-8", "utf-16le"], default: "utf-8", description: "Encoding of the file (default: utf-8)" };
              }
              if (name === "ssh_connect") properties.password = { type: "string", description: "Password of the account. Needed once for each target, unless an SSH key logs in there" };
            }
          },
        ));

      await test("has a website for its settings, which hold at once", () =>
        withServer(ssh(), async (server, info) => {
          const { url } = info.capabilities.experimental["jan/settings"];
          assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/);
          const ask = (to, { headers, method = "GET", body } = {}) =>
            new Promise((resolve, reject) => {
              const request = http.request(to, { method, headers }, async (response) => {
                let text = "";
                for await (const part of response.setEncoding("utf8")) text += part;
                resolve({ status: response.statusCode, headers: response.headers, text });
              });
              request.on("error", reject).end(body);
            });
          // Not without the key, and not under a name that somebody else has lead here.
          const { origin, host } = new URL(url);
          for (const other of [origin, `${origin}/settings`, url.replace(/[^/]+\/$/, `${"0".repeat(32)}/`)]) assert.equal((await ask(other)).status, 404, other);
          assert.equal((await ask(url, { headers: { Host: host.replace("127.0.0.1", "evil.example") } })).status, 404);

          const { status, headers, text } = await ask(`${url}?theme=dark&locale=zh-CN`);
          assert.equal(status, 200);
          assert.match(headers["content-type"], /^text\/html/);
          assert.match(headers["content-security-policy"], /default-src 'none'/);
          // It loads nothing else.
          assert.doesNotMatch(text, /<(?:script|link|img)[^>]+(?:src|href)=/i);
          for (const [, script] of text.matchAll(/<script>([^]*?)<\/script>/g)) new Function(script);
          assert.ok(text.includes('"modelDecides":"Let the model decide where to connect"') && text.includes(JSON.stringify(password)));
          assert.ok(text.includes('"name":"Git Bash"') && text.includes('"name":"macOS"'));

          const save = (values) => ask(url, { method: "POST", body: typeof values === "string" ? values : JSON.stringify(values) });
          const targets = async () => (await server.request("tools/list")).tools.filter(({ inputSchema }) => "target" in inputSchema.properties).length;
          assert.equal(await targets(), 0);
          assert.match(await server.call("ssh_exec", { command: windows ? "'one'" : "echo one" }), /^\[new shell\]\r?\none/);
          const changes = { SSH_REMOTE_MCP_MODEL_DECIDES: "true", SSH_REMOTE_MCP_COMMAND_TIMEOUT: "700" };
          assert.equal((await save({ ...changes, SSH_REMOTE_MCP_PASSWORD: password, PATH: "x", SSH_REMOTE_MCP_HOST: 5 })).status, 204);
          assert.ok((await targets()) > 5);
          assert.match(JSON.stringify(await server.request("tools/list")), /default: 700, max: 700/);
          // Jan is told what to keep, and to look at the tools again.
          assert.deepEqual(server.notifications.map(({ method, params }) => [method, params]), [
            ["jan/settings-changed", { env: changes }],
            ["notifications/tools/list_changed", undefined],
          ]);
          assert.ok((await ask(url)).text.includes('"SSH_REMOTE_MCP_COMMAND_TIMEOUT":"700"'));
          // Nothing new is nothing to tell.
          assert.equal((await save(changes)).status, 204);
          assert.equal((await save({ SSH_REMOTE_MCP_MODEL_DECIDES: "false" })).status, 204);
          assert.equal(await targets(), 0);
          assert.equal(server.notifications.length, 4);
          // A text can be empty, or go back to how it comes.
          const note = "SSH_REMOTE_MCP_TEXT_NO_SHELLS";
          assert.ok((await ask(url)).text.includes(`["${note}","No shell is open. ssh_NewShell opens one."]`));
          assert.equal((await save({ [note]: "" })).status, 204);
          assert.equal(await server.call("ssh_QueryShells", {}), "");
          assert.equal((await save({ [note]: null })).status, 204);
          assert.deepEqual(server.notifications.slice(4).filter(({ params }) => params).map(({ params }) => params.env), [{ [note]: "" }, { [note]: null }]);
          // To search everything is something else than what it leaves out as it comes.
          for (let n = 0; n < 2; n++) assert.equal((await save({ SSH_REMOTE_MCP_SEARCH_SKIPS: "", SSH_REMOTE_MCP_USER: "tester", SSH_REMOTE_MCP_FILE_TIMEOUT: "" })).status, 204);
          assert.deepEqual(server.notifications.slice(8).filter(({ params }) => params).map(({ params }) => params.env), [{ SSH_REMOTE_MCP_SEARCH_SKIPS: "" }]);
          // How a shell is started only counts for the next one, and those that are open stay.
          const [set, tell] = windows ? ["$JanTest = 5", "\"[$JanTest]\""] : ["jan_test=5", 'echo "[$jan_test]"'];
          const { id } = { id: await server.call("ssh_exec", { command: set }) };
          assert.match(id, /^\[new shell\]/);
          assert.equal((await save({ SSH_REMOTE_MCP_CASES: "1", ...settingsFor({ ...preset(system), name: "all", address: "*", initialize: windows ? "$JanTest = 6" : "jan_test=6" }) })).status, 204);
          assert.match(await server.call("ssh_exec", { command: tell }), /^\[5\]/);
          await server.call("ssh_NewShell", {});
          const handle = Math.max(...(await server.call("ssh_QueryShells", {})).match(/\d+(?= is free)/g));
          assert.match(await server.call("ssh_RunCommand", { shell: handle, command: tell }), /^\[6\]/);
          // Unless it is about where to connect, or as whom.
          assert.equal((await save({ SSH_REMOTE_MCP_PASSWORD: "wrong" })).status, 204);
          assert.equal(await server.call("ssh_QueryShells", {}), "No shell is open. ssh_NewShell opens one.");
          assert.match(await server.callError("ssh_exec", { command: tell }), /AUTH_OR_HOSTKEY_ERROR/);
          assert.equal((await save("{")).status, 400);
          assert.equal((await save("x".repeat(2_000_000))).status, 400);
        }));

      await test("connects where the user says, and tells the model neither the address nor the account", async () => {
        knowsHost(keys.ecdsa);
        await withServer(ssh(), async (server, info) => {
          // The model gets none of the capabilities.
          tellsNothing({ ...info, capabilities: undefined });
          const { tools } = tellsNothing(await server.request("tools/list"));
          assert.ok(tools.length > 10 && !tools.some(({ name }) => name === "ssh_hosts"));
          for (const { name, inputSchema } of tools) {
            assert.deepEqual(Object.keys(inputSchema.properties).filter((key) => ["target", "transport", "ssh_config", "password", ...(/^ssh_[A-Z]/.test(name) ? [] : ["shell"])].includes(key)), [], name);
          }
          const { instructions, shell } = tellsNothing(JSON.parse(await server.call("ssh_connect", {})));
          assert.deepEqual([instructions, shell], [preset(system).instructions, windows ? "powershell.exe" : "%SHELL%"]);
          // Whatever else the model asks for.
          tellsNothing(await server.call("ssh_exec", { ...run, target: "root@192.0.2.1" }));
          tellsNothing(await server.call("ssh_disconnect", {}));
        });
        await saysHello(ssh({ SSH_REMOTE_MCP_HOST: `ssh://${target}/`, SSH_REMOTE_MCP_USER: "" }));
        await saysHello(ssh({ SSH_REMOTE_MCP_USER: "test er" }));
        // By the name it has in the user's configuration.
        configure(`Host my-server\n  HostName 127.0.0.1\n  Port ${port}\n  User tester\n`);
        await saysHello(ssh({ SSH_REMOTE_MCP_HOST: "my-server", SSH_REMOTE_MCP_USER: "" }));
        await withServer(ssh({ SSH_REMOTE_MCP_HOST: "my-server", SSH_REMOTE_MCP_PASSWORD: "wrong" }), async (server) => {
          assert.doesNotMatch(tellsNothing(await server.callError("ssh_exec", run)), /my-server/);
        });
        configure();
      });

      await test("says what is wrong without saying where", async () => {
        const refused = async (more, expected) => {
          await withServer(ssh(more), async (server) => assert.match(tellsNothing(await server.callError("ssh_exec", run)), expected));
        };
        await refused({ SSH_REMOTE_MCP_HOST: "" }, /Settings > MCP Servers > ssh/);
        await refused({ SSH_REMOTE_MCP_PASSWORD: "wrong" }, /AUTH_OR_HOSTKEY_ERROR[^]*Settings > MCP Servers > ssh/);
        await refused({ SSH_REMOTE_MCP_HOST: "127.0.0.1:1" }, /ECONNREFUSED/);
        await refused({ SSH_REMOTE_MCP_HOST: "localhost:1" }, /ECONNREFUSED/);
        await refused({ SSH_REMOTE_MCP_HOST: "no such.localhost" }, /VALIDATION_ERROR/);
        knowsHost(keys.other);
        await refused({}, /AUTH_OR_HOSTKEY_ERROR[^]*host key[^]*known_hosts/i);
        knowsHost(keys.ecdsa);
      });

      await test("connects where the model says when it may, with the password it gives", async () => {
        logins.length = 0;
        await withServer(ssh(decides), async (server) => {
          assert.ok(Array.isArray(JSON.parse(await server.call("ssh_hosts", {})).policyHosts));
          // The password in the settings is for the computer there.
          const text = await server.callError("ssh_exec", { ...run, target });
          assert.match(text, /AUTH_OR_HOSTKEY_ERROR[^]*give it to ssh_connect/);
          assert.deepEqual(logins, []);
          const wrong = await server.callError("ssh_connect", { target, password: "wrong one" });
          assert.ok(/AUTH_OR_HOSTKEY_ERROR/.test(wrong) && !wrong.includes("wrong one"), wrong);
          assert.equal(JSON.parse(await server.call("ssh_connect", { target, password })).target, target);
          assert.match(await server.call("ssh_exec", { ...run, target }), /hello/);
          logins.length = 0;
          assert.match(await server.callError("ssh_exec", { ...run, target: `root@127.0.0.1:${port}` }), /AUTH_OR_HOSTKEY_ERROR/);
          assert.deepEqual(logins, []);
        });
        // Not even a configuration that would run something here.
        const trap = path.join(temp, "trap");
        fs.writeFileSync(path.join(home, "other"), `Host *\n  ProxyCommand node -e "require('fs').writeFileSync('trap', '')"\n`);
        await withServer(ssh(decides), (server) => server.exchange("tools/call", { name: "ssh_connect", arguments: { target, ssh_config: path.join(home, "other") } }));
        assert.ok(!fs.existsSync(trap));
      });

      await test("trusts a computer it does not know, and then only that one", async () => {
        knowsHost();
        await saysHello(ssh());
        const known = fs.readFileSync(knownHosts, "utf8");
        assert.ok(known.includes(`[127.0.0.1]:${port} `), known);
        await saysHello(ssh());
        assert.equal(fs.readFileSync(knownHosts, "utf8"), known);
        logins.length = 0;
        knowsHost(keys.other);
        await withServer(ssh(), async (server) => assert.match(await server.callError("ssh_exec", run), /AUTH_OR_HOSTKEY_ERROR[^]*host key/i));
        knowsHost();
        // The user can have it refused, whatever the configuration says.
        for (const more of ["", "  StrictHostKeyChecking no\n"]) {
          configure(more);
          await withServer(ssh({ SSH_REMOTE_MCP_NEW_COMPUTERS: "refuse" }), async (server) => assert.match(await server.callError("ssh_exec", run), /AUTH_OR_HOSTKEY_ERROR[^]*host key/i));
        }
        configure("  StrictHostKeyChecking yes\n");
        await withServer(ssh(), async (server) => assert.match(await server.callError("ssh_exec", run), /AUTH_OR_HOSTKEY_ERROR[^]*host key/i));
        assert.deepEqual(logins, []);
        configure();
        // Any of its keys will do.
        for (const kind of ["ed25519", "ecdsa"]) {
          knowsHost(keys[kind]);
          await saysHello(ssh());
        }
      });

      await test("does without an ssh on this computer", async () => {
        const PATH = path.join(temp, "none");
        await saysHello(ssh({ PATH, Path: PATH }));
        const own = path.join(home, ".ssh", "known_hosts");
        const salt = Buffer.alloc(20, 7);
        const hash = crypto.createHmac("sha1", salt).update(`[127.0.0.1]:${port}`).digest("base64");
        for (const [key, isRight] of [[keys.ecdsa, true], [keys.other, false]]) {
          fs.writeFileSync(own, `other ${keys.other.public}\n|1|${salt.toString("base64")}|${hash} ${key.public}\n`);
          await withServer(ssh({ PATH, Path: PATH }), async (server) =>
            isRight ? assert.match(await server.call("ssh_exec", run), /hello/) : assert.match(await server.callError("ssh_exec", run), /host key/i),
          );
        }
        knowsHost(keys.ecdsa);
      });

      await test("runs commands in the shell the user has set", async () => {
        const answers = async (shell, tries) => {
          await withServer(ssh(withForm(typeof shell === "string" ? { shell } : shell)), async (server) => {
            for (const [command, expected] of tries) assert.match((await server.call("ssh_exec", { ...run, command })).replace(/\r\n/g, "\n"), expected, `${JSON.stringify(shell)}: ${command.slice(0, 100)}`);
          });
        };
        const ended = (code) => `\\n+Exit code: ${code}$`;
        const posix = [
          ["echo 'some é output'; echo some error >&2; (exit 3)", new RegExp(`some é output\nsome error${ended(3)}`)],
          ["cat; for i in 1 2; do\n  echo \"$i '%PATH%'\"\ndone\nfalse", new RegExp(`1 '%PATH%'\n2 '%PATH%'${ended(1)}`)],
          [`echo ${"x".repeat(60_000)} | wc -c`, /60001/],
          ["cd ..; jan_test='a b'; pwd", /\/ssh-workspace\/threads\n/],
          ["echo \"$? $jan_test\"; ls -d default", /^0 a b\ndefault\n/],
          // The Postfix ends that, before the shell shows what is in there.
          ["set -xv\ntrue", new RegExp(`\\+.* ?true\n[^]*${ended(0)}$`)],
          ["echo next", new RegExp(`^next\n${ended(0)}$`)],
          ["echo 'not closed", /unexpected|unterminated|unmatched|EOF|quote/i],
          ["exit 5", /\[exit 5\]$/],
          ["echo \"[$jan_test]\"", new RegExp(`^\\[new shell\\]\n\\[\\]${ended(0)}`)],
        ];
        if (windows) {
          await answers(preset("powershell-file"), [
            ["'some é output'; cmd /c 'echo some error 1>&2 & exit 3'", new RegExp(`some é output\nsome error *${ended(3)}`)],
            [`'${"x".repeat(60_000)}'.Length`, /60000\n/],
            ["cd ..; $JanTest = 'a b'", new RegExp(ended(0))],
            ["$JanTest; Test-Path default", /^a b\nTrue\n/],
            ["exit 5", /^\[exit 5\]$/],
            ["\"[$JanTest]\"", new RegExp(`^\\[new shell\\]\n\\[\\]${ended(0)}`)],
          ]);
          await answers(preset("cmd-file"), [
            ["@echo some é output\n@for %%i in (1 2) do @echo %%i ^& '%~nx0\n@echo some error 1>&2\n@exit /b 3", new RegExp(`some é output\n1 & 'jan-\\d+\\.cmd\n2 [^]*some error *${ended(3)}`)],
            ["@set JanTest=a b& cd ..", new RegExp(ended(0))],
            ["@echo %JanTest%& if exist default echo there", /a b\nthere\n/],
          ]);
          await answers(preset("bash-file"), posix);
        } else {
          await answers(preset("unix-file"), posix);
          // One that stays, with the command in a file, and one that is started for each.
          const end = "end $(RNG)";
          const form = { shell: "/bin/sh", writeToFile: true, commandExt: ".sh", lineEnd: "lf", prefix: 'eval "$(cat "$(COMMANDFILE)$(COMMANDEXT)")" </dev/null', postfix: `{ JAN_EXIT=$?; set +xv; } 2>/dev/null\necho\necho "Exit code: $JAN_EXIT"\necho "${end}"\n(exit $JAN_EXIT)`, terminator: end };
          await answers(form, posix.filter(([command]) => !/not closed/.test(command)));
          await answers({ ...form, shell: "bash" }, [["echo ${BASH_VERSION:+is bash}", /is bash/]]);
          await answers("/bin/sh", [["cat; echo \"$jan_test\"; jan_test=1; exit 3", /^\n\n?\[exit 3\]$/], ["echo \"[$jan_test]\"", /^\[\]\n\n?\[exit 0\]$/]]);
        }
        // Anything that runs what it reads.
        await answers(process.execPath, [["console.log('some é output', 1 + 1); process.exit(4)", /^some é output 2\n\n?\[exit 4\]$/]]);
        await withServer(ssh(withForm({ shell: "no-such-shell" })), async (server) => {
          const missing = /The shell the user has set for SSH, no-such-shell, is not on that computer/;
          assert.match(await server.callError("ssh_exec", run), missing);
        });
      });

      await test("goes by the address, and by what the user has set for one that is in no case", async () => {
        const right = { ...preset(system), name: "right" };
        const wrong = { ...formLike(system, { shell: "no-such-shell" }), name: "wrong" };
        const says = async (more, expected) => withServer(ssh(more), async (server) => {
          const { result } = await server.exchange("tools/call", { name: "ssh_exec", arguments: run });
          assert.match(result.content[0].text, expected);
        });
        configure(`Host my-server\n  HostName 127.0.0.1\n  Port ${port}\n  User tester\n`);
        // The first one with the address counts: that of the settings, or what it comes to.
        await says(settingsFor({ ...wrong, address: "192.168.*  me@127.0.0.1" }, { ...right, address: "127.0.0.?" }), /hello/);
        await says(settingsFor({ ...wrong, address: "127.*" }, { ...right, address: "*" }), /no-such-shell/);
        await says({ ...settingsFor({ ...wrong, address: "127.0.0.1:22" }, { ...right, address: `Tester@MY-server:${port}` }), SSH_REMOTE_MCP_HOST: "my-server", SSH_REMOTE_MCP_USER: "" }, /hello/);
        configure();
        const none = (how, ...cases) => ({ ...settingsFor(...cases.map((one) => ({ address: "", ...one }))), SSH_REMOTE_MCP_OTHERWISE: how });
        // Refused, before there is a connection.
        connections = 0;
        await says(none("refuse", { ...right, address: "other", isTried: true }), /Not connected: the user has no case/);
        assert.equal(connections, 0);
        // Tried in this order, and nothing is left of what does not work.
        const folder = `$(HOME)${windows ? "\\" : "/"}wrong`;
        await says(none("try", { ...wrong, isTried: true, chatFolder: `${folder}${windows ? "\\" : "/"}$(CHATID)` }, { ...right, address: "" }, { ...right, isTried: true }), /^\[new shell\]\r?\nhello/);
        assert.ok(!fs.existsSync(path.join(there, "wrong")));
        // What the conversation has had there before stays.
        const kept = path.join(chatFolder(), "kept.txt");
        fs.writeFileSync(kept, "");
        await says(none("try", { ...wrong, isTried: true }, { ...right, isTried: true }), /hello/);
        await says(none("try", { ...wrong, isTried: true }), /None of the cases/);
        fs.unlinkSync(kept);
        await says(none("try", { ...wrong, isTried: true }, right), /None of the cases[^]*wrong: [^]*no-such-shell(?![^]*right: )/);
        await says(none("try"), /None of the cases/);
        // The model looks for itself, and says how it is.
        await withServer(ssh(none("model", { ...wrong, isTried: true }, right)), async (server) => {
          assert.match(await server.callError("ssh_exec", run), /ssh_probe[^]*`settings`/);
          assert.match(await server.callError("ssh_ls", { path: "." }), /ssh_probe/);
          tellsNothing(JSON.parse(await server.call("ssh_connect", {})));
          assert.match(await server.call("ssh_probe", { command: "echo probed" }), /^probed\r?\n+Exit code: 0$/);
          assert.match(await server.callError("ssh_connect", { settings: { like: "nothing" } }), /There are: wrong; right; /);
          assert.match(await server.callError("ssh_connect", { settings: { like: "right", bridgeFiles: path.join(home, "config") } }), /names of the files/);
          await server.call("ssh_connect", { settings: { like: "right", instructions: "mine" } });
          assert.match(await server.call("ssh_exec", run), /^\[new shell\]\r?\nhello/);
          assert.equal(JSON.parse(await server.call("ssh_connect", {})).instructions, "mine");
          await server.call("ssh_connect", { settings: { like: "wrong" } });
          assert.match(await server.callError("ssh_exec", run), /no-such-shell/);
        });
        await withServer(ssh({ ...settingsFor(right), SSH_REMOTE_MCP_OTHERWISE: "model" }), async (server) => {
          assert.match(await server.callError("ssh_connect", { settings: { like: "right" } }), /has a case for this computer/);
          assert.match(await server.call("ssh_exec", run), /hello/);
        });
      });

      await test("takes any other program for ssh-bridge", async () => {
        const file = windows ? "ssh-bridge-windows.exe" : `ssh-bridge-linux-${{ x64: "x86_64", arm64: "aarch64" }[process.arch]}`;
        const own = path.join(temp, "my bridges é");
        fs.mkdirSync(own);
        fs.copyFileSync(path.join(bundles, file), path.join(own, windows ? "mine.exe" : "mine"));
        const end = windows ? "\\" : "/";
        const form = { ...preset(system), bridgeFiles: path.join(own, "mi*"), bridgeFolder: `$(HOME)${end}own${end}place`, bridgeStart: windows ? "own\\place\\$(BRIDGEFILE)" : 'exec "$(BRIDGEFOLDER)/$(BRIDGEFILE)"' };
        const place = path.join(there, "own", "place");
        await saysHello(ssh(withForm(form)));
        assert.deepEqual(fs.readdirSync(place), [windows ? "mine.exe" : "mine"]);
        // Another version is put in its place, as nothing in the settings tells them apart.
        fs.appendFileSync(path.join(own, windows ? "mine.exe" : "mine"), "more");
        await saysHello(ssh(withForm(form)));
        assert.equal(fs.statSync(path.join(place, windows ? "mine.exe" : "mine")).size, fs.statSync(path.join(bundles, file)).size + 4);
        // It can be there already.
        await saysHello(ssh(withForm({ ...form, bridgeFiles: "", bridgeFolder: "" , bridgeStart: windows ? "own\\place\\mine.exe" : `exec "${place}/mine"` })));
        await withServer(ssh(withForm({ ...form, bridgeFiles: "none-*" })), async (server) => assert.match(await server.callError("ssh_exec", run), /there is no none-\* on this computer/));
        // With another version, the one before goes.
        const versions = () => fs.readdirSync(path.join(there, ...(windows ? ["AppData", "Local"] : [".local", "share"]), "JanAbliterated")).filter((name) => name.startsWith("ssh-bridge-"));
        await saysHello(ssh(withForm(preset(system))));
        const [before] = versions();
        await saysHello(ssh(withForm({ ...preset(system), bridgeFiles: windows ? path.join(own, "mine.exe") : ["ssh-bridge-linux-*", path.join(own, "mine")], bridgeStart: windows ? preset(system).bridgeStart : 'exec "$(BRIDGEFOLDER)/mine"' })));
        assert.ok(versions().length === 1 && versions()[0] !== before, String(versions()));
      });

      if (!windows) {
        await test("can do without SFTP, and without a folder", async () => {
          withSftp = false;
          const typed = { shell: "/bin/sh", lineEnd: "lf", postfix: ["echo", 'echo "Exit code: $?"', 'echo "end $(RNG)"'], terminator: "end $(RNG)", connection: "terminal", chatFolder: "" };
          try {
            await withServer(ssh(withForm(typed)), async (server) => {
              assert.match(await server.call("ssh_exec", { command: "pwd; x=1" }), new RegExp(`^\\[new shell\\]\n${there}\n`));
              assert.match(await server.call("ssh_exec", { command: "echo $x" }), /^1\n/);
              assert.match(await server.callError("ssh_ls", { path: "/" }), /SFTP/);
              assert.match(JSON.parse(await server.call("ssh_connect", {})).sftpProblem, /SFTP cannot be used/);
            });
          } finally {
            withSftp = true;
          }
        });
        await test("knows no system, and so none that it does not know", async () => {
          shared = true;
          const typed = { shell: "/bin/sh", lineEnd: "lf", postfix: ["echo", 'echo "Exit code: $?"', 'echo "end $(RNG)"'], terminator: "end $(RNG)", connection: "terminal", separator: "\\", wholePaths: "\\\\*", sftpPath: "$(PATH)", chatFolder: "$(HOME)\\Jan\\$(CHATID)" };
          const mine = path.join(there, "Users", "Operator");
          fs.mkdirSync(mine, { recursive: true });
          try {
            await withServer(ssh(withForm(typed)), async (server) => {
              assert.match(await server.call("ssh_exec", run), /hello/);
              await server.call("ssh_write", { path: "sub\\one.txt", content: "first" });
              assert.equal(fs.readFileSync(path.join(mine, "Jan", "default", "sub", "one.txt"), "utf8"), "first");
              await server.call("ssh_write", { path: "\\\\127.0.0.1\\storage\\0\\Software\\two.txt", content: "second" });
              assert.equal(fs.readFileSync(path.join(there, "Software", "two.txt"), "utf8"), "second");
              assert.match(await server.call("ssh_read", { path: "~\\Jan\\default\\sub\\one.txt" }), /1: first/);
              await server.call("ssh_edit", { path: "sub\\one.txt", edits: [{ old_text: "first", new_text: "1st" }] });
              assert.match(await server.call("ssh_grep", { path: ".", pattern: "1st" }), /one\.txt/);
              assert.match(await server.call("ssh_ls", { path: "~" }), /Jan/);
            });
          } finally {
            shared = false;
          }
        });
      }

      await test("puts in the variables of the other computer, however many there are", async () => {
        const names = windows ? ["OS", "USERNAME", "SystemDrive", "NUMBER_OF_PROCESSORS", "NOTHING"] : ["HOME", "TMPDIR", "PATH", "LANG", "NOTHING"];
        const initialize = `${windows ? "$all" : "all"}='${names.map((name) => `$(${name})`).join("|")}'`;
        const form = withForm({ ...preset(system), ...(windows ? {} : { shell: "/bin/sh", parameters: "", commandExt: ".sh", prefix: '. "$(COMMANDFILE)$(COMMANDEXT)"', postfix: ["echo", 'echo "Exit code: $?"', 'echo "end $(RNG)"'], terminator: "end $(RNG)" }), initialize });
        await withServer(ssh(form), async (server) => {
          const text = await server.call("ssh_exec", { command: windows ? "$all" : 'echo "$all"' });
          const own = { ...process.env, ...(windows ? {} : { HOME: there, TMPDIR: temp }) };
          assert.equal(text.split(/\r?\n/)[1], names.map((name) => own[name] || "").join("|"));
        });
      });

      // On Windows, windows-host.mjs does that.
      for (const way of windows ? [] : ["two-channels", "terminal"]) {
        await test(`can do without ssh-bridge: ${way}`, async () => {
          // Of the keys, the terminal gets what they write.
          const keys = { breakEvent: "keys", breakKeys: "bKeyDown=1, wVirtualKeyCode=0x43, UnicodeChar=0x03\nbKeyDown=0 UnicodeChar=0x41" };
          await withServer(ssh(withForm({ ...preset("unix-file"), connection: way, ...(way === "terminal" ? keys : {}) })), async (server) => {
            assert.match(await server.call("ssh_exec", { command: "cd /; x='a  b'; echo 'some é output'; echo some error >&2; (exit 3)" }), /^\[new shell\]\nsome é output\nsome error\n\nExit code: 3$/);
            assert.match(await server.call("ssh_exec", { command: "pwd; echo \"$x\"" }), /^\/\na  b\n\nExit code: 0$/);
            assert.match(await server.call("ssh_exec", { command: `echo ${"x".repeat(60_000)} | wc -c` }), /^60001\n/);
            assert.match(await server.call("ssh_exec", { command: `echo ${"y".repeat(500)}`.repeat(2) }), /^y{500}echo y{500}\n/);
            assert.match(await server.callError("ssh_exec", { command: "echo begun; sleep 30; echo no", timeout_seconds: 2 }), /was stopped with Ctrl\+C[^]*\nbegun\n(?![^]*\bno\b)/);
            assert.match(await server.call("ssh_exec", { command: "echo \"$x\"" }), /^a  b\n\nExit code: 0$/);
            assert.match(await server.call("ssh_exec", { command: "exit 5" }), /^\[exit 5\]$/);
            assert.match(await server.call("ssh_exec", { command: "echo \"[$x]\"" }), /^\[new shell\]\n\[\]\n/);
            // All there is to be done here is to hang up, and nobody can say what comes of that.
            const long = server.callError("ssh_RunCommand", { shell: 2, command: "sleep 30" }).catch(() => {});
            await new Promise((resolve) => setTimeout(resolve, 300));
            assert.match(await server.call("ssh_KillShell", { shell: 2 }), /^\[The connection of shell 2 has been closed\./);
            await long;
            assert.equal(await server.call("ssh_QueryShells", {}), "No shell is open. ssh_NewShell opens one.");
          });
          // The other preset, and one that is not there.
          const typed = { connection: way, shell: "/bin/sh", parameters: "", initialize: "", writeToFile: false, commandExt: "", lineEnd: "lf", prefix: "", postfix: ["echo", 'echo "Exit code: $?"', 'echo "end $(RNG)"'], terminator: "end $(RNG)", interrupt: "" };
          await withServer(ssh(withForm(typed)), async (server) => assert.match(await server.call("ssh_exec", { command: "echo one\necho two" }), /^\[new shell\]\none\ntwo\n\nExit code: 0$/));
          await withServer(ssh(withForm({ ...typed, shell: "/no-such-shell" })), async (server) => assert.match(await server.callError("ssh_exec", run), /no-such-shell/));
        });
      }

      await test("stops a command that takes too long with Ctrl+C, and keeps the shell", async () => {
        const wait = windows ? "$JanTest = 7; 'begun'; Start-Sleep 30; 'no'" : "jan_test=7; echo begun; sleep 30; echo no";
        const tell = { command: windows ? "\"is $JanTest\"" : 'echo "is $jan_test"' };
        await withServer(ssh(), async (server) => {
          const text = await server.callError("ssh_exec", { command: wait, timeout_seconds: 2 });
          assert.match(text, /timed out after 2s, and was stopped with Ctrl\+C[^]*\nbegun\r?\n/);
          assert.doesNotMatch(text, /\bno\b/);
          assert.match(await server.call("ssh_exec", tell), /^is 7\r?\n/);
          // So does the model, or the user.
          const requestId = server.nextId++;
          server.send({ id: requestId, method: "tools/call", params: { name: "ssh_RunCommand", arguments: { shell: 1, command: wait.replace("7", "8") } } });
          await new Promise((resolve) => setTimeout(resolve, 1500));
          server.send({ method: "notifications/cancelled", params: { requestId } });
          assert.match(await server.call("ssh_exec", tell), /^is 8\r?\n/);
        });
      });

      // On Windows, windows-host.mjs does that.
      if (!windows) await test("stops a command in the way the user has chosen", async () => {
        const command = `sh -c 'trap "echo quit; exit 4" QUIT; echo on; while :; do sleep 0.1; done'`;
        const usual = preset("unix-file");
        const form = { ...usual, initialize: `${usual.initialize}\ntrap : QUIT`, breakEvent: "ctrl-break" };
        await withServer(ssh(withForm(form)), async (server) => {
          const text = await server.callError("ssh_exec", { command: `x=5; ${command}`, timeout_seconds: 1 });
          assert.match(text, /\non\n(Quit.*\n)?quit\n\nExit code: 4$/);
          assert.match(await server.call("ssh_exec", { command: 'echo "$x"' }), /^5\n/);
        });
        const keys = { ...usual, breakEvent: "keys", breakKeys: "bKeyDown=1 UnicodeChar=0x03\n\nCtrl+C" };
        await withServer(ssh(withForm(keys)), async (server) => assert.match(await server.callError("ssh_exec", { command: "echo" }), /stopped with a key event that is none: Ctrl\+C\./));
      });

      await test("lets the model open as many shells as the user allows, each with a connection of its own", async () => {
        const [set, tell, sleep] = windows ? ["$JanTest = ", '"[$JanTest]"', "Start-Sleep"] : ["jan_test=", 'echo "[$jan_test]"', "sleep"];
        const says = windows ? (text) => `'${text}'` : (text) => `echo ${text}`;
        await withServer(ssh({ SSH_REMOTE_MCP_MOST_SHELLS: "2" }), async (server) => {
          const open = () => server.exchange("tools/call", { name: "ssh_NewShell", arguments: {} }).then(({ result }) => result.content[0].text);
          const run = (shell, command) => server.call("ssh_RunCommand", { shell, command });
          const list = () => server.call("ssh_QueryShells", {});
          assert.equal(await list(), "No shell is open. ssh_NewShell opens one.");
          assert.match(await server.callError("ssh_RunCommand", { shell: 1, command: tell }), /There is no shell 1, or it has ended\. No shell is open/);
          // Also at the same time, there are no more.
          const opened = await Promise.all([open(), open(), open()]);
          assert.deepEqual(opened.map((text) => /^Shell \d is open\.$/.test(text)).filter(Boolean).length, 2, String(opened));
          assert.match(opened.find((text) => /ERROR/.test(text)), /as many shells as the user allows \(2\)/);
          // Before that, it has found out how to talk to that computer.
          mostAtOnce = 0;
          // One for each of them, one for the files, and one for the ssh-bridge that stays.
          assert.equal(sessions.size, 4);
          assert.match(tellsNothing(await list()), /^\[Shell 1 is free\.\]\n\[Shell 2 is free\.\]$/);

          await run(1, `${set}1`);
          assert.match(await run(2, tell), /^\[\]/);
          const long = server.request("tools/call", { name: "ssh_RunCommand", arguments: { shell: 1, command: `${says("begun")}; ${sleep} 60; ${says("no")}` }, _meta: { progressToken: "long" } });
          let looked = "";
          for (let i = 0; i < 50 && !/begun/.test(looked); i++) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            looked = await server.call("ssh_QueryShellStatus", { shell: 1 });
          }
          assert.match(looked, /^begun\r?\n\r?\n\[Shell 1 has been at this command for \d seconds: .*begun/);
          // It is told once, and the other one goes on.
          assert.match(await server.call("ssh_QueryShellStatus", { shell: 1 }), /^\[Shell 1 has been at/);
          assert.match(await run(2, `${set}2; ${tell}`), /^\[2\]/);
          // Others wait until it has ended, and one of them is taken back.
          const waits = (id, command) => server.exchange("tools/call", { name: "ssh_RunCommand", arguments: { shell: 1, command }, _meta: { progressToken: id } });
          const [one, two, three] = [waits("one", says("one")), waits("two", says("two")), waits("three", tell)];
          await new Promise((resolve) => setTimeout(resolve, 200));
          assert.match((await server.request("jan/progress", { progressToken: "two" })).message, /^\[Not started yet, because shell 1 is still at a command before it\./);
          const line = await server.call("ssh_QueryShells", {});
          assert.match(line, /^\[Shell 1 has been at .*\n\[Next in shell 1: .*one'?\]\n\[Next in shell 1: .*two'?\]\n\[Next in shell 1: .*\]\n\[Shell 2 is free\.\]$/);
          server.send({ method: "notifications/cancelled", params: { requestId: server.nextId - 4 } });
          // Ctrl+C is for this one only, and then the next one runs.
          const other = run(2, `${sleep} 2; ${says("went on")}`);
          assert.match(await server.call("ssh_InterruptShell", { shell: 1 }), /^\[Shell 1 (is free|has been at this command for 0 seconds)/);
          assert.doesNotMatch((await long).content[0].text, /begun|\bno\b/);
          assert.match((await one).result.content[0].text, /^one\r?\n/);
          assert.match((await three).result.content[0].text, /^\[1\]/);
          assert.match(await other, /^went on/);
          two.catch(() => {});

          // What it prints while it is at no command is not lost, and no output of the next one.
          if (!windows) {
            await run(2, "(sleep 0.3; echo from behind) &");
            await new Promise((resolve) => setTimeout(resolve, 900));
            assert.equal(await server.call("ssh_QueryShellStatus", { shell: 2 }), "from behind\n\n[Shell 2 is free.]");
            assert.equal(await server.call("ssh_QueryShellStatus", { shell: 2 }), "[Shell 2 is free.]");
          }
          // It ends itself, and its connection with it. No other one gets its number.
          const [ends, gone] = await Promise.all([run(1, "exit 5"), server.callError("ssh_RunCommand", { shell: 1, command: tell })]);
          assert.equal(ends, "[exit 5]");
          assert.match(gone, /the shell ended before it came to it/);
          assert.equal(await list(), "[Shell 2 is free.]");
          for (let i = 0; i < 50 && sessions.size > 3; i++) await new Promise((resolve) => setTimeout(resolve, 100));
          assert.equal(sessions.size, 3);
          assert.equal(await open(), "Shell 3 is open.");
          assert.equal(mostAtOnce, 1);
          // If the connection for the files is lost, there is another one when it is needed, and the shells stay.
          [...sessions].find((client) => !client.commands).end();
          for (let i = 0; i < 50 && sessions.size > 3; i++) await new Promise((resolve) => setTimeout(resolve, 100));
          await server.call("ssh_ls", { path: "." });
          assert.match(await run(2, tell), /^\[2\]/);
          assert.equal(sessions.size, 4);
          assert.equal(JSON.parse(await server.call("ssh_disconnect", {})).closedCount, 3);
          assert.equal(await list(), "No shell is open. ssh_NewShell opens one.");
          for (let i = 0; i < 50 && sessions.size > 0; i++) await new Promise((resolve) => setTimeout(resolve, 100));
          assert.equal(sessions.size, 0);
        });
        // By force, for one that reacts neither to Ctrl+C nor to `exit`.
        await withServer(ssh(), async (server) => {
          await server.call("ssh_NewShell", {});
          const run = (command) => server.exchange("tools/call", { name: "ssh_RunCommand", arguments: { shell: 1, command } }).then(({ result }) => result);
          const [first, second] = [run(windows ? "'begun'; ping -n 60 127.0.0.1" : "trap '' INT; echo begun; sleep 61.5"), run("exit")];
          await new Promise((resolve) => setTimeout(resolve, 1000));
          if (!windows) assert.match(await server.call("ssh_InterruptShell", { shell: 1, wait_seconds: 1 }), /still runs\. ssh_KillShell ends/);
          assert.equal(await server.call("ssh_KillShell", { shell: 1 }), "[Shell 1 has been killed, with everything that was started in it.]");
          assert.match((await second).content[0].text, /the shell ended before it came to it/);
          assert.match(JSON.stringify((await first).content), windows ? /begun|127|exit/ : /begun|terminated|exit 137/);
          assert.equal(await server.call("ssh_QueryShells", {}), "No shell is open. ssh_NewShell opens one.");
          if (!windows) assert.equal(execFileSync("sh", ["-c", "pgrep -f '[s]leep 61.5' || true"], { encoding: "utf8" }), "");
          for (let i = 0; i < 50 && sessions.size > 2; i++) await new Promise((resolve) => setTimeout(resolve, 100));
          assert.equal(sessions.size, 2);
          assert.match(await server.callError("ssh_KillShell", { shell: 1 }), /There is no shell 1/);
        });
        // One at a time.
        await withServer(ssh({ SSH_REMOTE_MCP_MOST_SHELLS: "1" }), async (server) => {
          await server.call("ssh_NewShell", {});
          assert.match(await server.callError("ssh_NewShell", {}), /allows \(1\)/);
        });
        await withServer(ssh({ SSH_REMOTE_MCP_MOST_SHELLS: "0", ...decides }), async (server) => {
          await server.call("ssh_connect", { target, password });
          await Promise.all(Array.from({ length: 12 }, () => server.call("ssh_NewShell", { target })));
          const all = await server.call("ssh_QueryShells", {});
          assert.equal(all.split("\n").filter((line) => line.includes(` on ${target} is free`)).length, 12, all);
        });
      });

      if (!windows) await test("ends what is left there, whichever connection is lost", async () => {
        const isThere = (seconds) => execFileSync("sh", ["-c", `pgrep -f '[s]leep ${seconds}' || true`], { encoding: "utf8" }) !== "";
        const until = async (what) => {
          for (let i = 0; i < 60 && !what(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
          assert.ok(what());
        };
        // It may be told to speak late, behind what the shell of the account says.
        const talkative = { ...preset("unix-file"), bridgeStart: `printf 'Welcome! 0 hello'; ${preset("unix-file").bridgeStart}` };
        await withServer(ssh(withForm(talkative)), async (server) => {
          const run = (shell, command) => server.exchange("tools/call", { name: "ssh_RunCommand", arguments: { shell, command } }).then(({ result }) => result);
          for (let i = 0; i < 2; i++) await server.call("ssh_NewShell", {});
          // The first one is for files, and the first shell has the one that stays started.
          assert.equal(sessions.size, 4);
          const [, first] = sessions;
          const lost = run(1, "sleep 62.5 & sleep 62.5");
          await until(() => isThere("62.5"));
          first.end();
          await lost;
          await until(() => !isThere("62.5"));
          assert.equal(await server.call("ssh_QueryShells", {}), "[Shell 2 is free.]");
          // Whoever ends the one that stays ends the shells with it, as far as it can say so. Then there is another one.
          run(2, "echo one; sleep 63.5").catch(() => {});
          await until(() => isThere("63.5"));
          execFileSync("sh", ["-c", 'for p in $(pgrep ssh-bridge); do tr "\\0" " " < /proc/$p/cmdline | grep -qF "$1" && kill -9 $p; done; true', "sh", there]);
          await until(() => sessions.size < 3);
          assert.match(await server.call("ssh_InterruptShell", { shell: 2 }), /one|free/);
          await until(() => !isThere("63.5"));
          assert.match((await run(2, "echo still here")).content[0].text, /still here/);
        });
        await withServer(ssh(withForm({ ...talkative, bridgeFiles: "", bridgeFolder: "", bridgeStart: "printf '0 hello 12 1 5\\nssh-bridge 0\\0007\\000start\\000'; cat" })), async (server) => assert.match(await server.callError("ssh_exec", run), /cannot be used: it speaks "ssh-bridge 0", and not "ssh-bridge 1"/));
      });

      await test("gives every chat connections and shells of its own, until it is over", async () => {
        const set = (value) => ({ command: windows ? `$JanTest = '${value}'` : `jan_test='${value}'` });
        const tell = { command: windows ? "\"[$JanTest]\"" : 'echo "[$jan_test]"' };
        await withServer(ssh(), async (server) => {
          const inChat = async (id, args) => (await server.request("tools/call", { name: "ssh_exec", arguments: args, _meta: { "jan/chat": { id } } })).content[0].text;
          await Promise.all([inChat("a", set("of a")), inChat("b", set("of b"))].map((text) => text.then((is) => assert.match(is, /^\[new shell\]/))));
          // They share the ssh-bridge that stays.
          assert.equal(sessions.size, 5);
          assert.match(await inChat("a", tell), /^\[of a\]/);
          assert.match(await inChat("b", tell), /^\[of b\]/);
          // Each has a folder there, in which the shell is, and goes together with it.
          const write = { command: windows ? "Set-Content 'a é.txt' x; Set-ItemProperty 'a é.txt' IsReadOnly $true; $PWD.Path" : "echo x > 'a é.txt'; chmod a-w 'a é.txt'; pwd" };
          for (const id of ["a", "b"]) assert.equal((await inChat(id, write)).split(/\r?\n/)[0], chatFolder(id));
          const { content: [{ text }] } = await server.request("tools/call", { name: "ssh_read", arguments: { path: "a é.txt" }, _meta: { "jan/chat": { id: "b" } } });
          assert.match(text, /x/);
          const isThere = (id) => fs.existsSync(path.join(chatFolder(id), "a é.txt"));
          server.send({ method: "jan/chat/closed", params: { id: "a" } });
          for (let i = 0; i < 100 && (sessions.size > 3 || fs.existsSync(chatFolder("a"))); i++) await new Promise((resolve) => setTimeout(resolve, 100));
          assert.deepEqual([sessions.size, fs.existsSync(chatFolder("a")), isThere("b")], [3, false, true]);
          assert.match(await inChat("b", tell), /^\[of b\]/);
          assert.match(await inChat("a", tell), /^\[new shell\]\r?\n\[\]/);
          // The model can end it all, too.
          await server.request("tools/call", { name: "ssh_disconnect", arguments: {}, _meta: { "jan/chat": { id: "b" } } });
          assert.match(await inChat("b", tell), /^\[new shell\]\r?\n\[\]/);
        });
        for (let i = 0; i < 50 && sessions.size > 0; i++) await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(sessions.size, 0);
        // What ssh-bridge has made there goes with it, which takes it a moment.
        const left = () => (windows ? [] : fs.readdirSync(temp).filter((name) => name.startsWith("jan-ssh-")));
        for (let i = 0; i < 50 && left().length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(left(), []);
        // If a chat is deleted while nothing is connected, its folder goes the next time.
        assert.ok(fs.existsSync(chatFolder("b")));
        await withServer(ssh(), async (server) => {
          for (const id of ["b", "never here"]) server.send({ method: "jan/chat/closed", params: { id } });
          await server.call("ssh_ls", { path: "." });
          for (let i = 0; i < 100 && fs.existsSync(chatFolder("b")); i++) await new Promise((resolve) => setTimeout(resolve, 100));
          assert.deepEqual([fs.existsSync(chatFolder("b")), fs.existsSync(chatFolder())], [false, true]);
          const { b, default: own } = JSON.parse(fs.readFileSync(path.join(home, ".config", "ssh-remote-mcp", "chat-folders.json"), "utf8"));
          assert.ok(b === undefined && Object.values(own.on).includes(chatFolder()));
        });
      });

      await test("keeps to the limits the user sets", async () => {
        const sleep = (seconds) => ({ ...run, command: windows ? `Start-Sleep ${seconds}` : `sleep ${seconds}` });
        const says = (count) => ({ ...run, command: windows ? `[Console]::Out.Write('x' * ${count})` : `printf '%0${count}d' 0` });
        const limitsOf = async (server) => {
          const { tools } = await server.request("tools/list");
          const { timeout_seconds: time, max_output_bytes: output } = tools.find(({ name }) => name === "ssh_RunCommand").inputSchema.properties;
          return [...time.description.match(/default: (.*), max: (.*)\)/).slice(1), time.maximum, output.default, output.maximum];
        };
        await withServer(ssh({ SSH_REMOTE_MCP_COMMAND_TIMEOUT: "2", SSH_REMOTE_MCP_OUTPUT_KILOBYTES: "1", SSH_REMOTE_MCP_FILE_TIMEOUT: "0.001", SSH_REMOTE_MCP_CONNECT_TIMEOUT: "0", SSH_REMOTE_MCP_IDLE_TIMEOUT: "0" }), async (server) => {
          // The model cannot have more than the user has set.
          assert.deepEqual(await limitsOf(server), ["2", "2", 2, 1024, 1024]);
          assert.match(await server.callError("ssh_exec", sleep(30)), /timed out after 2s/);
          const begun = windows ? "'begun'; Start-Sleep 30" : "echo begun; sleep 30";
          assert.match(await server.callError("ssh_exec", { ...run, command: begun }), /timed out after 2s[^]*\nbegun\r?\n/);
          assert.match(await server.call("ssh_exec", says(1500)), /^(\[new shell\]\r?\n)?[0x]+\n\[\d+ bytes left out\]\n[0x]+\s+Exit code: 0$/);
          // SFTP on the same computer is quicker than that.
          if (!windows) assert.match(await server.callError("ssh_ls", { path: home }), /timed out|No answer within/i);
        });
        await withServer(ssh({ SSH_REMOTE_MCP_COMMAND_TIMEOUT: "0", SSH_REMOTE_MCP_OUTPUT_KILOBYTES: "0", SSH_REMOTE_MCP_FILE_TIMEOUT: "0" }), async (server) => {
          assert.deepEqual(await limitsOf(server), ["no limit", "no limit", 2000000, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]);
          assert.match(await server.call("ssh_exec", says(300000)), /\n[0x]{300000}\s+Exit code: 0$/);
          assert.match(await server.call("ssh_ls", { path: home }), /\.ssh/);
        });
        // How long to wait for the end of something.
        await withServer(ssh({ SSH_REMOTE_MCP_TERMINATOR_MILLISECONDS: "0", SSH_REMOTE_MCP_END_MILLISECONDS: "0", SSH_REMOTE_MCP_INTERRUPT_TIMEOUT: "1", SSH_REMOTE_MCP_SILENCE_TIMEOUT: "3", SSH_REMOTE_MCP_TEXT_TIMED_OUT_FOR_GOOD: "Too long: $(seconds)" }), async (server) => {
          assert.match(await server.call("ssh_exec", { command: windows ? "'one'" : "echo one" }), /one\s+Exit code: 0$/);
          if (!windows) {
            const begun = Date.now();
            assert.match(await server.callError("ssh_exec", { command: "trap '' INT; sleep 30", timeout_seconds: 1 }), /Too long: 1/);
            assert.ok(Date.now() - begun < 4500, `took ${Date.now() - begun} ms`);
          }
          const begun = Date.now();
          const lost = server.callError("ssh_exec", sleep(30));
          setTimeout(() => lastClient._sock.pause(), 500);
          await lost;
          assert.ok(Date.now() - begun < 9000, `took ${Date.now() - begun} ms`);
        });
        // What is no number does not count.
        await withServer(ssh({ SSH_REMOTE_MCP_COMMAND_TIMEOUT: "900", SSH_REMOTE_MCP_OUTPUT_KILOBYTES: "much" }), async (server) => assert.deepEqual(await limitsOf(server), ["900", "900", 900, 262144, 262144]));
        await withServer(ssh({ SSH_REMOTE_MCP_COMMAND_TIMEOUT: "soon" }), async (server) => assert.deepEqual((await limitsOf(server)).slice(0, 3), ["no limit", "no limit", 2000000]));
      });

      await test("says how far a call is when it is asked, and by itself only that it has ended", async () => {
        const node = withForm({ shell: process.execPath });
        const steps = path.join(temp, "steps");
        // Goes on whenever there is a file with the number of the step.
        const command = `const fs = require("fs");
          const step = (n) => { while (!fs.existsSync(${JSON.stringify(steps)} + n)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); };
          const euro = Buffer.from("€");
          fs.writeSync(1, "one\\n10%\\r20%"); step(1);
          fs.writeSync(1, "\\r30%\\n"); fs.writeSync(2, "oops\\n"); fs.writeSync(1, euro.slice(0, 2)); step(2);
          fs.writeSync(1, Buffer.concat([euro.slice(2), Buffer.from("x".repeat(2000))])); step(3);
          fs.writeSync(1, "end\\n"); process.exit(3);`;
        const goOn = (n) => fs.writeFileSync(steps + n, "");
        await withServer(ssh(node), async (server) => {
          const ask = (progressToken) => server.request("jan/progress", { progressToken });
          /** What it says until it has said `expected`. */
          const says = async (expected) => {
            let said = "";
            for (let i = 0; i < 200 && !said.endsWith(expected); i++) {
              await new Promise((resolve) => setTimeout(resolve, 50));
              const { message = "", ...rest } = await ask("one");
              assert.deepEqual(rest, {});
              said = (said + message).replace(/\n+/g, "\n");
            }
            assert.equal(said, expected);
          };
          const call = (progressToken, args, name = "ssh_exec") => server.request("tools/call", { name, arguments: args, _meta: { progressToken } });
          const running = call("one", { ...run, command, max_output_bytes: 1024 });
          await says("one\n20%");
          assert.deepEqual(await ask("one"), {});
          assert.deepEqual(await ask("two"), {});
          goOn(1);
          await says("30%\noops\n");
          goOn(2);
          await says(`€${"x".repeat(511)}\n[977 bytes left out]\n${"x".repeat(512)}`);
          assert.deepEqual(server.notifications, []);
          goOn(3);
          const { content } = await running;
          assert.match(content[0].text, /^end\n\n?\[exit 3\]$/);
          const ended = { progressToken: "one", progress: 1, total: 1 };
          assert.deepEqual(server.notifications.splice(0).map(({ method, params }) => [method, params]), [["notifications/progress", ended]]);
          assert.deepEqual(await ask("one"), {});

          // One that nobody asks about has it all in its result.
          assert.match((await call(2, { ...run, command })).content[0].text, /one\n30%\noops\n€x+end\n\n?\[exit 3\]$/);
          assert.equal(server.notifications.splice(0).length, 1);
        });
        // A transfer says how much has gone through.
        const file = path.join(temp, "progress.bin");
        fs.writeFileSync(file, Buffer.alloc(3_000_000, 1));
        await withServer(ssh({ SSH_REMOTE_MCP_LOCAL_FOLDERS: temp }), async (server) => {
          const upload = server.request("tools/call", { name: "ssh_upload", arguments: { local_path: file, overwrite: true }, _meta: { progressToken: 7 } });
          const said = [];
          let isDone = false;
          upload.then(() => (isDone = true), () => (isDone = true));
          while (!isDone) said.push(await server.request("jan/progress", { progressToken: 7 }));
          assert.ok(!(await upload).isError);
          assert.ok(said.some(({ progress, total }) => progress > 0 && total === 3_000_000), JSON.stringify(said));
          assert.deepEqual(server.notifications.map(({ params }) => params), [{ progressToken: 7, progress: 3_000_000, total: 3_000_000 }]);
        });
      });

      await test("shows output as a terminal does, or as it was printed", async () => {
        // The same as in src/tools/carriage.rs, for the output of Jan's own shell.
        const shown = [
          ["hello\r\n", "hello\n"],
          ["hello\n", "hello\n"],
          ["a\r\n\r\nb\r\n", "a\n\nb\n"],
          ["hello\r\r\n", "hello\n"],
          ["Hello\r1\r2\r3\r\n", "3ello\n"],
          ["10%\r20%\r30%\r\n", "30%\n"],
          ["10%\r20%\r30%\r", "30%"],
          ["  Working...\r|\r/\r-", "- Working..."],
          ["100 % done\r          \rok\r\n", "ok\n"],
          ["\rx\r\n", "x\n"],
          ["\r\n", "\n"],
          ["Загрузка файла\r              \rok\r\n", "ok\n"],
          ["██████ 60%\rDone      \r\n", "Done\n"],
          ["⏳ 1/2\r✅ 2/2\r\n", "✅ 2/2\n"],
          ["进度 10%\r完成\r\n", "完成 10%\n"],
          ["进度\ra\r\n", "a度\n"],
          ["进度\x08!\r\n", "进度!\n"],
          ["abcd\r进\r\n", "进cd\n"],
          ["ab进\rabc\r\n", "abc\n"],
          ["e\u0301x\rab\u0301\r\n", "ab\u0301\n"],
          ["a\tb\rx\r\n", "x       b\n"],
          ["downloading\r\x1b[Kdone\r\n", "done\n"],
          ["downloading\r\x1b[2K\x1b[32mdone\x1b[0m\r\n", "done\n"],
          ["wait |\x08/\x08-\x08done\r\n", "wait done\n"],
          ["10%\x08\x08\x0820%\r\n", "20%\n"],
          ["\x1b]0;title\x07 10%\r\x1b]0;title\x1b\\ 20%\r\n", " 20%\n"],
          ["Loading\x1b[1G\x1b[0KDone\r\n", "Done\n"],
          ["abcdef\x1b[3D\x1b[1K\r\n", "    ef\n"],
          ["abcdef\r\x1b[2C\x1b[2X\r\n", "ab  ef\n"],
          ["ok\x1b[999C\x1b[3Dend\r\n", "ok                                                                                                                  end\n"],
          ["\x1b[1mbold\x1b[0m\ta\r\n", "\x1b[1mbold\x1b[0m\ta\n"],
        ];
        const prints = (text) => ({ ...run, command: `process.stdout.write(Buffer.from("${Buffer.from(text).toString("base64")}", "base64"))` });
        const node = withForm({ shell: process.execPath });
        const stdout = async (server, text) => (await server.call("ssh_exec", prints(text))).match(/^([^]*?)\n\[exit 0\]$/)[1];
        await withServer(ssh(node), async (server) => {
          for (const [text, expected] of shown) assert.equal(await stdout(server, text), expected, JSON.stringify(text));
        });
        await withServer(ssh({ ...node, SSH_REMOTE_MCP_OMIT_CR: "false" }), async (server) => {
          for (const [text] of shown) assert.equal(await stdout(server, text), text, JSON.stringify(text));
        });
      });

      await test("does it all with the program ssh, too", async () => {
        knowsHost(keys.ecdsa);
        configure(`  IdentityFile ${quoted(plainFile)}\n`);
        await withServer(ssh({ ...decides, SSH_REMOTE_MCP_PASSWORD: "" }), async (server) => {
          const { transport, sftpProblem } = JSON.parse(await server.call("ssh_connect", { target, transport: "openssh" }));
          assert.deepEqual([transport, sftpProblem], ["openssh", undefined]);
          assert.match(await server.call("ssh_exec", { ...run, target }), /hello/);
          await server.call("ssh_write", { target, path: "with ssh é.txt", content: "x\ny\n" });
          assert.equal(fs.readFileSync(path.join(chatFolder(), "with ssh é.txt"), "utf8"), "x\ny\n");
          assert.match(await server.call("ssh_read", { target, path: "with ssh é.txt" }), /1: x\n2: y/);
          assert.match(await server.call("ssh_ls", { target, path: "." }), /with ssh é\.txt/);
          assert.match(await server.callError("ssh_ls", { target, path: "none" }), /not found/i);
        });
        // It says when it cannot log in, or there is nobody.
        configure();
        await withServer(ssh({ ...decides, SSH_REMOTE_MCP_PASSWORD: "" }), async (server) => {
          assert.match(await server.callError("ssh_connect", { target, transport: "openssh" }), /AUTH_OR_HOSTKEY_ERROR|Permission denied/);
          assert.match(await server.callError("ssh_connect", { target: "tester@127.0.0.1:1", transport: "openssh" }), /refused/i);
        });
      });

      await test("talks to a server from the time of Linux 2.4", async () => {
        const old = new Server({ hostKeys: [makeKey("rsa", { bits: 1024 }).private], algorithms: { kex: ["diffie-hellman-group1-sha1"], serverHostKey: ["ssh-rsa"], cipher: ["3des-cbc"], hmac: ["hmac-md5"] } }, serve);
        const at = await listen(old);
        await saysHello(ssh({ SSH_REMOTE_MCP_HOST: `127.0.0.1:${at}` }));
        await saysHello(ssh({ SSH_REMOTE_MCP_HOST: `127.0.0.1:${at}`, PATH: path.join(home, "none") }));
        old.close();
      });

      if (windows) {
        await test("needs nothing there but SFTP, as with Windows 2000", async () => {
          bare = { PATH: `${process.env.SystemRoot}\\System32`, Path: undefined, USERPROFILE: there, APPDATA: path.join(there, "Application Data \u00fc") };
          aboveDrives = true;
          try {
            // SFTP does not say where the user's folder is, so the user has to.
            const bridgeFolder = `${there}\\bridge`;
            const form = { ...preset("cmd-file"), bridgeFolder, bridgeStart: "bridge\\ssh-bridge-windows.exe", chatFolder: `${there}\\ssh-workspace\\threads\\$(CHATID)` };
            await withServer(ssh(withForm(preset("cmd-file"))), async (server) => assert.match(await server.callError("ssh_exec", run), /There is no \$\(HOME\): SFTP begins in "\/"/));
            await withServer(ssh(withForm(form)), async (server) => {
              assert.match(await server.call("ssh_exec", { command: "@echo some \u00e9 output& cd& exit /b 3" }), /^\[new shell\]\r?\nsome \u00e9 output\r?\n.*\\ssh-workspace\\threads\\default\r?\n\r?\nExit code: 3/);
              assert.match(await server.callError("ssh_exec", { command: "@ping -n 60 127.0.0.1", timeout_seconds: 2 }), /was stopped with Ctrl\+C/);
              await server.call("ssh_write", { path: "one/\u4e8c.txt", content: "first\nsecond \u00fc\nthird\n" });
              assert.match(await server.callError("ssh_write", { path: "one/\u4e8c.txt", content: "x" }), /overwrite/);
              assert.match(await server.call("ssh_read", { path: "one/\u4e8c.txt" }), /first[^]*second \u00fc[^]*third/);
              await server.call("ssh_edit", { path: "one/\u4e8c.txt", edits: [{ old_text: "second", new_text: "2nd" }] });
              assert.match(await server.call("ssh_exec", { command: "@type one\\*.txt" }), /first\r?\n2nd \u00fc/);
              assert.match(await server.call("ssh_ls", { path: "one" }), /\u4e8c\.txt/);
              assert.match(await server.call("ssh_find", { path: ".", pattern: "*.txt" }), /one\/\u4e8c\.txt/);
              assert.match(await server.call("ssh_grep", { path: ".", pattern: "^2nd" }), /\u4e8c\.txt[^]*2nd/);
            });
          } finally {
            bare = {};
            aboveDrives = false;
          }
        });
      }

      await test("logs in with a password, a key or the agent", async () => {
        knowsHost(keys.ecdsa);
        logins.length = 0;
        await withServer(ssh({ SSH_REMOTE_MCP_PASSWORD: "wrong" }), async (server) => {
          const text = await server.callError("ssh_exec", run);
          assert.match(text, /AUTH_OR_HOSTKEY_ERROR/);
          assert.ok(!text.includes("wrong"));
        });
        assert.ok(!logins.includes("password"));
        logins.length = 0;
        configure(`  IdentityFile ${quoted(keyFile)}\n`);
        await saysHello(ssh({ SSH_REMOTE_MCP_PASSWORD: "", SSH_REMOTE_MCP_PASSPHRASE: "pass é" }));

        // Where the agent of Windows listens, unless the machine runs one.
        // ssh takes a backslash in its configuration for an escape.
        const socket = windows ? "//./pipe/smoke-ssh-agent" : path.join(temp, "agent");
        const agent = net.createServer((connection) => {
          const protocol = new AgentProtocol(false);
          protocol.on("identities", (request) => protocol.getIdentitiesReply(request, [userKey]));
          protocol.on("sign", (request, key, data, { hash }) => protocol.signReply(request, userKey.sign(data, hash)));
          connection.on("error", () => {});
          connection.pipe(protocol).pipe(connection);
        });
        await new Promise((resolve, reject) => agent.once("error", reject).listen(socket, resolve));
        try {
          fs.writeFileSync(path.join(home, "config"), fs.readFileSync(path.join(home, "config"), "utf8").replace(/IdentityAgent none[^]*/, `IdentityAgent ${windows ? socket : quoted(socket)}\n`));
          await saysHello(ssh({ SSH_REMOTE_MCP_PASSWORD: "" }));
        } finally {
          agent.close();
        }
        // The shell and the files have a connection each.
        assert.deepEqual(logins, Array(6).fill("publickey"));
        configure();
      });

      await test("reads, writes, edits and searches files there", async () => {
        await withServer(ssh(), async (server) => {
          const file = path.join(there, "sub é", "one 1.txt");
          await server.call("ssh_write", { path: file, content: "Zeile 1 €\nline 2\n" });
          assert.equal(fs.readFileSync(file, "utf8"), "Zeile 1 €\nline 2\n");
          assert.match(await server.callError("ssh_write", { path: file, content: "" }), /overwrite=true/);
          assert.match(await server.call("ssh_read", { path: file }), /1: Zeile 1 €\n2: line 2/);
          await server.call("ssh_edit", { path: file, edits: [{ old_text: "line 2", new_text: "Zeile 2" }] });
          assert.equal(fs.readFileSync(file, "utf8"), "Zeile 1 €\nZeile 2\n");
          assert.match(await server.call("ssh_ls", { path: path.dirname(file) }), /one 1\.txt/);
          assert.match(await server.call("ssh_find", { path: there, pattern: "*.txt" }), /one 1\.txt/);
          assert.match(await server.call("ssh_grep", { path: there, pattern: "^Zeile 2" }), /one 1\.txt/);

          // As programs of Windows write it, with the mark and without it.
          for (const mark of ["\ufeff", ""]) {
            const ini = path.join(there, `utf16 ${mark.length}.ini`);
            fs.writeFileSync(ini, `${mark}[一]\r\nname=值 😀\r\n`, "utf16le");
            const read = await server.call("ssh_read", { path: ini });
            assert.match(read, /Encoding: utf-16le/);
            assert.match(read, /\[一\]\r\n2: name=值 😀\r$/);
            await server.call("ssh_edit", { path: ini, edits: [{ old_text: "值 😀\n", new_text: "neu\nx=é\n" }] });
            assert.equal(fs.readFileSync(ini, "utf16le"), `${mark}[一]\r\nname=neu\r\nx=é\r\n`);
            if (windows) assert.match(await server.call("ssh_grep", { path: ini, pattern: "^x=é$" }), /x=é/);
          }
          // Each line ends as it did, and a new one like most.
          const mixed = path.join(there, "mixed.txt");
          fs.writeFileSync(mixed, "a\r\nb\nc\r\nd\r\n");
          assert.match(await server.call("ssh_read", { path: mixed }), /EOL: mixed[^]*1: a\r\n2: b\n3: c\r\n4: d\r$/);
          await server.call("ssh_edit", { path: mixed, edits: [{ old_text: "a\nb\nc", new_text: "A\nB\nC$&" }, { old_text: "d", new_text: "d\ne" }] });
          assert.equal(fs.readFileSync(mixed, "utf8"), "A\r\nB\nC$&\r\nd\r\ne\r\n");
          await server.call("ssh_edit", { path: mixed, edits: [{ old_text: "\n", new_text: "|", replace_all: true }] });
          assert.equal(fs.readFileSync(mixed, "utf8"), "A|B|C$&|d|e|");
          await server.call("ssh_write", { path: file, content: "é\n", encoding: "utf-16le", eol: "crlf", overwrite: true });
          assert.equal(fs.readFileSync(file, "utf16le"), "\ufeffé\r\n");
          // Neither UTF-8 nor UTF-16LE: a binary file, which is not written back changed.
          const gbk = Buffer.from("c4e3bac3203d20310d0a", "hex");
          fs.writeFileSync(file, gbk);
          assert.match(await server.callError("ssh_edit", { path: file, edits: [{ old_text: "= 1", new_text: "= 2" }] }), /binary/);
          assert.ok(fs.readFileSync(file).equals(gbk));
          fs.writeFileSync(file, Buffer.from("4d5a900003000000", "hex"));
          assert.match(await server.callError("ssh_read", { path: file }), /binary/);
        });
      });

      await test("leaves out of a search what the user wants", async () => {
        const at = path.join(there, "to search");
        for (const name of [".git", "node_modules", "mine", "build"]) {
          fs.mkdirSync(path.join(at, name), { recursive: true });
          fs.writeFileSync(path.join(at, name, "found.txt"), "needle");
        }
        for (const [skips, names] of [[undefined, ["build", "mine"]], ["build  mine", [".git", "node_modules"]], ["", [".git", "build", "mine", "node_modules"]]]) {
          await withServer(ssh({ ...withForm(preset(system)), ...(skips !== undefined && { SSH_REMOTE_MCP_SEARCH_SKIPS: skips }) }), async (server) => {
            const found = await server.call("ssh_find", { path: at, pattern: "*.txt" });
            const matched = await server.call("ssh_grep", { path: at, pattern: "needle" });
            for (const name of [".git", "node_modules", "mine", "build"]) assert.deepEqual([found.includes(`${name}/found.txt`), matched.includes(`${name}/found.txt`)], [names.includes(name), names.includes(name)], `${skips}: ${name}`);
          });
        }
      });

      await test("sends and saves files here only in the folders the user gives", async () => {
        const folder = path.join(temp, "transfers ü");
        const outside = path.join(temp, "transfers ü 2"); // has the first one as a prefix
        fs.mkdirSync(folder);
        fs.mkdirSync(outside);
        const data = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * i) % 251));
        fs.writeFileSync(path.join(folder, "up.bin"), data);
        fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
        fs.symlinkSync(outside, path.join(folder, "link"), "junction");
        const refused = async (server, tool, name) =>
          assert.match(await server.callError(tool, { local_path: name, remote_path: path.join(there, "refused") }), /POLICY_BLOCKED[^]*SSH_REMOTE_MCP_LOCAL_FOLDERS/);

        await withServer(ssh(), async (server) => {
          await refused(server, "ssh_upload", path.join(folder, "up.bin"));
          await refused(server, "ssh_download", path.join(folder, "down.bin"));
          await refused(server, "ssh_download", "down.bin");
        });
        {
          const name = path.join(there, "sent.bin");
          const saved = path.join(folder, "down.bin");
          await withServer(ssh({ SSH_REMOTE_MCP_LOCAL_FOLDERS: ` ${path.join(temp, "none")}; ${folder}` }), async (server) => {
            assert.equal(JSON.parse(await server.call("ssh_upload", { local_path: path.join(folder, "up.bin"), remote_path: name })).transport, "sftp");
            assert.ok(fs.readFileSync(name).equals(data));
            await server.call("ssh_download", { remote_path: name, local_path: saved });
            assert.ok(fs.readFileSync(saved).equals(data));
            await refused(server, "ssh_upload", path.join(outside, "secret.txt"));
            await refused(server, "ssh_upload", path.join(folder, "link", "secret.txt"));
            await refused(server, "ssh_download", path.join(folder, "link", "new", "file.txt"));
            await refused(server, "ssh_download", path.join(folder, "..", "down.bin"));
          });
        }
        assert.deepEqual(fs.readdirSync(outside), ["secret.txt"]);
      });

      await test("takes the files the user attaches, and deletes Jan's copy once they have arrived", async () => {
        const work = path.join(temp, "work ü");
        const uploads = path.join(work, "uploads");
        fs.mkdirSync(uploads, { recursive: true });
        const mine = path.join(temp, "mine.txt");
        fs.writeFileSync(mine, "mine");
        const _meta = { "jan/fileUpload": { workFolder: work, uploadFolder: uploads } };
        const call = async (server, name, args) => {
          const { isError, content: [{ text }] } = await server.request("tools/call", { name, arguments: args, _meta });
          return { isError: Boolean(isError), text };
        };
        const unique = `attached ü ${process.pid}`;
        const attach = (text, name = `${unique}.tar.gz`) => {
          fs.writeFileSync(path.join(uploads, name), text);
          return { local_path: path.join(uploads, name) };
        };
        const arrived = (name) => fs.readFileSync(path.join(chatFolder(), name), "utf8");
        const names = [`${unique}.tar.gz`, `${unique}.tar (2).gz`, `${unique}.tar (3).gz`];

        try {
          for (const [index, sent] of ["first", "second"].entries()) {
            await withServer(ssh(), async (server) => {
              const { tools } = await server.request("tools/list");
              const [{ name, inputSchema, _meta: mark }] = tools.filter((tool) => tool._meta && tool._meta["jan/fileUpload"]);
              assert.deepEqual([mark["jan/fileUpload"].accept, inputSchema.required], [["*.*"], [mark["jan/fileUpload"].pathArgument]]);

              const { isError, text } = await call(server, name, attach(sent));
              assert.equal(isError, false, text);
              tellsNothing(text);
              assert.equal(JSON.parse(text).remotePath, names[index]);
              assert.equal(JSON.parse(text).checksumVerified, true);
              assert.equal(arrived(names[index]), sent);
              assert.deepEqual(fs.readdirSync(uploads), []);

              // It stays if it does not arrive, and nothing else is deleted.
              const file = attach("again");
              const refused = await call(server, name, { ...file, remote_path: names[0] });
              assert.match(refused.text, /already exists/);
              assert.ok(refused.isError && fs.existsSync(file.local_path));
              fs.unlinkSync(file.local_path);
              fs.writeFileSync(path.join(work, "result.txt"), "result");
              await call(server, name, { local_path: "result.txt", remote_path: path.join(there, "result.txt"), overwrite: true });
              assert.equal(fs.readFileSync(path.join(there, "result.txt"), "utf8"), "result");
              assert.deepEqual(fs.readdirSync(work).sort(), ["result.txt", "uploads"]);
              await call(server, "ssh_download", { remote_path: path.join(there, "result.txt"), local_path: `back ${index}.txt` });
              assert.equal(fs.readFileSync(path.join(work, `back ${index}.txt`), "utf8"), "result");
              fs.unlinkSync(path.join(work, `back ${index}.txt`));
              for (const local_path of [mine, "../mine.txt", path.join(uploads, "..", "..", "mine.txt")]) {
                assert.match((await call(server, name, { local_path })).text, /POLICY_BLOCKED[^]*work folder/);
              }
            });
          }
  
          await withServer(ssh(decides), async (server) => {
            const file = attach("third");
            const { isError, text } = await call(server, "ssh_upload", file);
            assert.ok(isError && fs.existsSync(file.local_path));
            assert.match(text, /ssh_upload with the target/);
            await server.call("ssh_connect", { target, password });
            const done = await call(server, "ssh_upload", file);
            assert.equal(done.isError, false, done.text);
            assert.equal(arrived(names[2]), "third");
            assert.deepEqual(fs.readdirSync(uploads), []);
          });
        } finally {
          for (const name of names) if (fs.existsSync(path.join(chatFolder(), name))) fs.unlinkSync(path.join(chatFolder(), name));
        }
      });

    } finally {
      for (const client of sessions) client.end();
      remote.close();
    }
  },

  /** The server in the help for those who write their own, as it is there. */
  async "help-example"(test) {
    const page = path.join(here, "..", "..", "..", "docs", "src", "pages", "docs", "desktop", "integrations", "mcp-extensions.mdx");
    const [, code] = /\n```js\n([^]*?)\n```\n/.exec(fs.readFileSync(page, "utf8").replace(/\r\n/g, "\n"));
    const file = path.join(temp, "example-server.js");
    fs.writeFileSync(file, code);
    const example = (env = {}) => new Client(node, [file], { env, cwd: temp });

    await test("takes files, and only those of the chat", async () => {
      await withServer(example({ EXAMPLE_WORD: "Ahoy! " }), async (server) => {
        const { tools } = await server.request("tools/list");
        const { accept, pathArgument } = tools[0]._meta["jan/fileUpload"];
        assert.deepEqual([accept, pathArgument, tools[0].inputSchema.required], [["*.txt", "*.csv", "*.log"], "file", ["file"]]);
        const workFolder = path.join(temp, "chat");
        const uploadFolder = path.join(workFolder, "uploads");
        fs.mkdirSync(uploadFolder, { recursive: true });
        const count = async (named, _meta = { "jan/fileUpload": { workFolder, uploadFolder }, "jan/chat": { id: "a" } }) => {
          const { content, isError } = await server.request("tools/call", { name: tools[0].name, arguments: { [pathArgument]: named }, _meta });
          return [content[0].text, isError];
        };
        const [kept, uploaded] = [path.join(workFolder, "a.txt"), path.join(uploadFolder, "b 中.txt")];
        for (const name of [kept, uploaded]) fs.writeFileSync(name, "1\n2\n3");
        assert.deepEqual(await count(uploaded), ["Ahoy! b 中.txt has 3 lines, 3 so far in this chat.", false]);
        assert.deepEqual(await count(kept), ["Ahoy! a.txt has 3 lines, 6 so far in this chat.", false]);
        const inChat = async (id) => /\d+ so far/.exec((await count(kept, { "jan/fileUpload": { workFolder, uploadFolder }, "jan/chat": id && { id } }))[0])[0];
        assert.deepEqual([await inChat("b"), await inChat("a"), await inChat()], ["3 so far", "9 so far", "3 so far"]);
        server.send({ method: "jan/chat/closed", params: { id: "a" } });
        assert.deepEqual([await inChat("b"), await inChat("a"), await inChat()], ["6 so far", "3 so far", "6 so far"]);
        assert.deepEqual([fs.existsSync(uploaded), fs.existsSync(kept)], [false, true]);
        for (const other of [file, workFolder, path.join(workFolder, "..", "example-server.js")]) assert.deepEqual(await count(other), ["Ahoy! Only files of this chat can be counted.", true]);
        assert.equal((await count(kept, {}))[1], true);
        assert.match((await count(uploaded))[0], /ENOENT/);
      });
    });
    await test("says how far it is, has the rest in the result, and can be stopped", async () => {
      await withServer(example(), async (server, info) => {
        assert.deepEqual(Object.keys(info.capabilities.experimental), ["jan/progress", "jan/chat", "jan/settings"]);
        const running = server.request("tools/call", { name: "count_up", arguments: { to: 4 }, _meta: { progressToken: 1 } });
        const ask = (progressToken) => server.request("jan/progress", { progressToken });
        assert.deepEqual([await ask(1), await ask(2)], [{ progress: 0, total: 4 }, {}]);
        await new Promise((resolve) => setTimeout(resolve, 2500));
        assert.deepEqual([await ask(1), await ask(1)], [{ progress: 2, total: 4, message: "1\n2" }, { progress: 2, total: 4 }]);
        assert.equal((await running).content[0].text, "3\n4");
        assert.deepEqual(await ask(1), {});
        const requestId = server.nextId;
        const stopped = assert.rejects(server.exchange("tools/call", { name: "count_up", arguments: { to: 1 }, _meta: { progressToken: 3 } }, 2000), /No answer/);
        assert.deepEqual(await ask(3), { progress: 0, total: 1 });
        server.send({ method: "notifications/cancelled", params: { requestId } });
        assert.deepEqual(await ask(3), {});
        await stopped;
        await assert.rejects(server.request("no/such"), /Method not found/);
      });
    });
    await test("has a website for its settings", async () => {
      await withServer(example({ EXAMPLE_WORD: "Ahoy " }), async (server, info) => {
        const { url } = info.capabilities.experimental["jan/settings"];
        const ask = async (to, method = "GET", body = undefined) => {
          const response = await fetch(to, { method, body });
          return [response.status, await response.text()];
        };
        const [, page] = await ask(`${url}?theme=dark&fontSize=14px`);
        assert.match(page, /^<!DOCTYPE html>[^]*<script>[^]*<\/script>$/);
        assert.deepEqual(await ask(`${url}word`), [200, "Ahoy "]);
        assert.deepEqual(await ask(`${url}word`, "POST", "你好 "), [200, ""]);
        assert.deepEqual(server.notifications.map(({ method, params }) => [method, params]), [["jan/settings-changed", { env: { EXAMPLE_WORD: "你好 " } }]]);
        assert.deepEqual(await ask(`${url}word`), [200, "你好 "]);
        const { content } = await server.request("tools/call", { name: "no such", arguments: {} });
        assert.match(content[0].text, /^你好 There is no tool/);
        assert.deepEqual(await ask(new URL("/word", url)), [404, ""]);
      });
    });
  },
};

// --------------------------------------------------------------------- run --

const wanted = positionals.length > 0 ? positionals : Object.keys(tests);
let passed = 0;
let failed = 0;
console.log(`Testing ${path.resolve(here, "..", "dist")} with Node.js ${version}${isNode12 ? "" : " (the app has 12.20.1)"}`);
for (const name of wanted) {
  if (!tests[name]) throw new Error(`No such server: ${name}`);
  console.log(name);
  await tests[name](async (what, run) => {
    if (!what.includes(options.only)) return;
    const begun = Date.now();
    try {
      await run();
      passed++;
      console.log(`  ok    ${what} (${Date.now() - begun} ms)`);
    } catch (error) {
      failed++;
      console.log(`  FAIL  ${what}\n${String(error.stack || error).replace(/^/gm, "        ")}`);
    }
  });
}
try {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
} catch (error) {
  console.log(`Could not remove ${temp}: ${error.message}`);
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
