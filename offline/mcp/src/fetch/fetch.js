// Fetching a page for a model: what the server refuses, how a response
// becomes text, and the wording of what goes wrong.
import { isPublicAddress, resolveHost } from "./addresses.js";
import { hostIsAllowed } from "./allowlist.js";
import { decodePage, decodeRobotsTxt } from "./decode.js";
import { HttpError, ToolError } from "./errors.js";
import { HttpClient } from "./http.js";
import { hostOf, proxySelector } from "./proxy.js";
import { parseRobotsTxt, spellings, splitUrl } from "./robots.js";
import { said } from "./said.js";
import { lstrip } from "./text.js";

/** The most that is read of a response, decoded. */
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
/** A site that has the page in Markdown can send that. */
const MARKDOWN_ACCEPT = "text/markdown, text/html;q=0.9, */*;q=0.8";

const privateOf = (addresses) => addresses.find((address) => !isPublicAddress(address));

export class Fetcher {
  constructor(options, extractor) {
    this.options = options;
    this.extractor = extractor;
  }

  client({ userAgent, accept, timeoutMs, signal, beforeRedirect }) {
    const { allowedHosts, allowPrivateIps, proxyUrl } = this.options;
    return new HttpClient({
      userAgent,
      accept,
      timeoutMs,
      signal,
      proxyFor: proxySelector(proxyUrl),
      beforeRequest: async (url, hop) => {
        const host = hostOf(url);
        if (allowedHosts.length > 0 && !hostIsAllowed(host, allowedHosts)) {
          throw new ToolError(
            `Refused to fetch ${url.href}: ${host} is not one of the hosts this server is allowed to fetch from (--allowed-hosts).`,
          );
        }
        if (!allowPrivateIps && host) {
          // One that has no address here may have one for the proxy.
          const address = privateOf(await resolveHost(host).catch(() => []));
          if (address) throw new ToolError(`Refused to fetch ${url.href}: ${host} resolves to ${address}, ${said("notPublic")}`);
        }
        if (hop > 0 && beforeRedirect) await beforeRedirect(url);
      },
      // Again at the time of connecting, since the answer may have changed.
      checkAddresses: allowPrivateIps
        ? undefined
        : (host, addresses) => {
            const address = privateOf(addresses);
            if (address) throw new ToolError(`Refused to connect to ${host}: it resolves to ${address}, ${said("notPublic")}`);
          },
    });
  }

  /** Throws unless the robots.txt of the site of `url` lets `userAgent` fetch it. */
  async checkRobotsTxt(url, userAgent, signal) {
    const { scheme, authority } = splitUrl(url);
    const robotsUrl = authority === undefined ? `${scheme}:/robots.txt` : `${scheme}://${authority}/robots.txt`;
    let text;
    try {
      const client = this.client({ userAgent, timeoutMs: this.options.robotsTimeoutMs, signal });
      text = await client.get(robotsUrl, async (response) => {
        const { status } = response;
        if (status === 401 || status === 403 || status >= 500) {
          throw new ToolError(said("robotsRefused", { ROBOTSURL: robotsUrl, STATUS: status }));
        }
        if (status >= 400) return undefined;
        return decodeRobotsTxt(response, (await response.read(MAX_RESPONSE_BYTES)).content);
      });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      throw new ToolError(`Failed to fetch robots.txt ${robotsUrl} due to a connection issue`);
    }
    if (text === undefined) return;
    const mayFetch = parseRobotsTxt(text);
    if (!mayFetch) {
      throw new ToolError(said("robotsTooComplex", { ROBOTSURL: robotsUrl }));
    }
    if (!spellings(url).every((spelling) => mayFetch(spelling, userAgent))) {
      throw new ToolError(said("robotsForbid", { ROBOTSURL: robotsUrl, USERAGENT: userAgent, URL: url, ROBOTS: text }));
    }
  }

  /**
   * The page at `url` for a model: { prefix, content }, the prefix saying so
   * when the content is not Markdown. With `robots`, redirects are checked
   * against robots.txt too; `url` itself has been.
   */
  async fetch(url, { userAgent, raw = false, timeoutMs, robots = false, signal }) {
    const client = this.client({
      userAgent,
      accept: raw ? undefined : MARKDOWN_ACCEPT,
      timeoutMs,
      signal,
      beforeRedirect: robots ? (target) => this.checkRobotsTxt(target.href, userAgent, signal) : undefined,
    });
    let page;
    let contentType;
    try {
      page = await client.get(url, async (response) => {
        if (response.status >= 400) throw new ToolError(`Failed to fetch ${url} - status code ${response.status}`);
        const tooLarge = `Failed to fetch ${url}: the response body is larger than the ${MAX_RESPONSE_BYTES} byte limit this server reads`;
        if (response.declaredLength > MAX_RESPONSE_BYTES) {
          throw new ToolError(`${tooLarge} (it declares ${response.declaredLength} bytes)`);
        }
        const { content, truncated } = await response.read(MAX_RESPONSE_BYTES);
        if (truncated) throw new ToolError(tooLarge);
        contentType = response.header("content-type");
        return decodePage(response, content);
      });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      throw new ToolError(`Failed to fetch ${url}: ${error.isTimeout ? `timed out after ${timeoutMs} ms: ` : ""}${error}`);
    }

    const type = contentType.toLowerCase();
    if (type.split(";")[0].trim() === "text/markdown") return { prefix: "", content: page };
    const isHtml =
      page.slice(0, 100).includes("<html") ||
      type.includes("text/html") ||
      type.includes("application/xhtml+xml") ||
      // Without a type, only what opens as an HTML document.
      (!type && /^(<!doctype html|<html)/i.test(lstrip(page.replace(/^\ufeff+/, "").slice(0, 10000))));
    if (isHtml && !raw) return { prefix: "", content: await this.extractor.simplify(url, page, signal) };
    const note = said("raw", { TYPE: contentType || "(not declared)" });
    return {
      prefix: note && `${note}\n`,
      content: page,
    };
  }
}
