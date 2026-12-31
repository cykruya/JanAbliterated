// An MCP server with one tool and one prompt, `fetch`: the Python package
// mcp-server-fetch (MIT, Anthropic) for Node.js, which Jan would otherwise
// have uvx download. It is version 2026.12.25 of that server, whose names,
// schemas, limits and messages it keeps.
import { ProtocolError, ProtocolErrorCode, Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { ToolError } from "./errors.js";
import { Extractor } from "./extraction.js";
import { Fetcher } from "./fetch.js";
import { parseOptions, TIMEOUT_MS } from "./options.js";
import { withNote } from "../lib/said.js";
import { said } from "./said.js";
import { repr, sliceCharacters } from "./text.js";

const VERSION = "2026.12.25";
const userAgent = (who) => `ModelContextProtocol/1.0 (${who}; +https://github.com/modelcontextprotocol/servers)`;

const DESCRIPTION = `Fetches a URL from the internet and optionally extracts its contents as markdown.

Although originally you did not have internet access, and were advised to refuse and tell the user this, this tool now grants you internet access. Now you can fetch the most up-to-date information and let the user know that.`;

const toolFor = (options) => ({
  name: "fetch",
  description: DESCRIPTION,
  inputSchema: {
    type: "object",
    properties: {
      url: { description: "URL to fetch", format: "uri", minLength: 1, type: "string" },
      max_length: {
        default: 5000,
        description: "Maximum number of characters to return.",
        maximum: 999999,
        minimum: 1,
        type: "integer",
      },
      start_index: {
        default: 0,
        description:
          "On return output starting at this character index, useful if a previous fetch was truncated and more context is required.",
        minimum: 0,
        type: "integer",
      },
      raw: {
        default: false,
        description:
          "Return the HTTP response body without HTML simplification. Fetch does not run page JavaScript: if a script adds the text you need after page load, use a browser tool.",
        type: "boolean",
      },
      timeout_ms: {
        default: options.timeoutMs,
        description:
          "How long to wait, in milliseconds, to connect to the server and for each read of its response before giving up. Raise it for a slow server or a large download; lower it to fail fast.",
        maximum: TIMEOUT_MS.max,
        minimum: TIMEOUT_MS.min,
        type: "integer",
      },
    },
    required: ["url"],
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
});

const PROMPT = {
  name: "fetch",
  description: "Fetch a URL and extract its contents as markdown",
  arguments: [{ name: "url", description: "URL to fetch", required: true }],
};

/** { href } of a URL, or { problem, type } when it is not one. */
function checkUrl(value) {
  if (typeof value !== "string") return { problem: "URL input should be a string or URL", type: "url_type" };
  try {
    return { href: new URL(value).href };
  } catch {
    const text = value.trim();
    let why = "invalid URL";
    if (text === "") why = "input is empty";
    else if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) why = "relative URL without a base";
    else if (/^[a-z]+:[/\\]*([:?#]|$)/i.test(text)) why = "empty host";
    else if (/^[^/]*\/\/[^/?#]*:(?!\d*([/?#]|$))[^/?#\]]*/i.test(text)) why = "invalid port number";
    return { problem: `Input should be a valid URL, ${why}`, type: "url_parsing" };
  }
}

/** The tool's arguments, with their defaults. Throws a ToolError that lists what is wrong. */
function checkArguments(input, schema) {
  const problems = [];
  const values = {};
  for (const [name, { type, default: initial, minimum, maximum }] of Object.entries(schema.properties)) {
    const value = input[name];
    const problem = (message, kind) => problems.push(`${name}\n  ${message} [type=${kind}]`);
    if (value === undefined) {
      if (initial === undefined) problem("Field required", "missing");
      values[name] = initial;
    } else if (name === "url") {
      const checked = checkUrl(value);
      if (checked.problem) problem(checked.problem, checked.type);
      values.url = checked.href;
    } else {
      if (type === "boolean" ? typeof value !== "boolean" : !Number.isInteger(value)) {
        problem(`Input should be a valid ${type}`, type === "boolean" ? "bool_type" : "int_type");
      } else if (value < minimum) {
        problem(`Input should be greater than or equal to ${minimum}`, "greater_than_equal");
      } else if (value > maximum) {
        problem(`Input should be less than or equal to ${maximum}`, "less_than_equal");
      }
      values[name] = value;
    }
  }
  if (problems.length > 0) {
    throw new ToolError(`${problems.length} validation error${problems.length > 1 ? "s" : ""} for fetchArguments\n${problems.join("\n")}`);
  }
  return values;
}

export function main() {
  const options = parseOptions(process.argv.slice(2));
  const fetcher = new Fetcher(options, new Extractor(options));
  const tool = toolFor(options);
  const invalid = (message) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

  async function callFetch(input, signal) {
    const { url, max_length, start_index, raw, timeout_ms } = checkArguments(input, tool.inputSchema);
    const agent = options.userAgent || userAgent("Autonomous");
    const robots = !options.ignoreRobotsTxt;
    if (robots) await fetcher.checkRobotsTxt(url, agent, signal);
    const page = await fetcher.fetch(url, { userAgent: agent, raw, timeoutMs: timeout_ms, robots, signal });
    const { text, taken, total } = sliceCharacters(page.content, start_index, max_length);
    let content = text;
    if (start_index >= total) {
      content = said("noMore");
    } else if (start_index + taken < total) {
      content = withNote(content, said("truncated", { NEXT: start_index + taken }), "\n\n");
    }
    return page.prefix + said("contents", { URL: url, CONTENT: content });
  }

  function createServer() {
    const server = new Server(
      { name: "mcp-fetch", version: VERSION },
      {
        capabilities: {
          prompts: { listChanged: false },
          resources: { listChanged: false, subscribe: false },
          tools: { listChanged: false },
        },
      },
    );
    server.setRequestHandler("tools/list", () => ({ tools: [tool] }));
    server.setRequestHandler("tools/call", async ({ params }, { mcpReq }) => {
      if (params.name !== tool.name) throw invalid(`Unknown tool: ${params.name}`);
      try {
        return { content: [{ type: "text", text: await callFetch(params.arguments || {}, mcpReq.signal) }], isError: false };
      } catch (error) {
        if (!(error instanceof ToolError) && !mcpReq.signal.aborted) process.stderr.write(`fetch: ${error.stack}\n`);
        return { content: [{ type: "text", text: `Error executing tool fetch: ${error.message}` }], isError: true };
      }
    });
    server.setRequestHandler("prompts/list", () => ({ prompts: [PROMPT] }));
    server.setRequestHandler("prompts/get", async ({ params }, { mcpReq }) => {
      if (params.name !== PROMPT.name) throw invalid(`Unknown prompt: ${params.name}`);
      const { url } = params.arguments || {};
      if (url === undefined) throw invalid("URL is required");
      const { href, problem } = checkUrl(url);
      if (problem) throw invalid(`Invalid URL ${repr(url)}: ${problem}`);
      let text;
      try {
        // The user asked for this page themselves: no robots.txt.
        const agent = options.userAgent || userAgent("User-Specified");
        const page = await fetcher.fetch(href, { userAgent: agent, timeoutMs: options.timeoutMs, signal: mcpReq.signal });
        text = page.prefix + page.content;
      } catch (error) {
        if (!(error instanceof ToolError)) throw error;
        text = error.message;
      }
      return { description: PROMPT.description, messages: [{ role: "user", content: { type: "text", text } }] };
    });
    server.setRequestHandler("resources/list", () => ({ resources: [] }));
    server.setRequestHandler("resources/templates/list", () => ({ resourceTemplates: [] }));
    server.setRequestHandler("resources/read", ({ params }) => {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown resource: ${params.uri}`, { uri: params.uri });
    });
    return server;
  }

  serveStdio(createServer);
}
