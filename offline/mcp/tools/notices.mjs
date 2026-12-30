// The text of dist/THIRD-PARTY-NOTICES.txt: the licence of everything that is
// in the bundles.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** What was ported to JavaScript for src/fetch and src/ssh, or is in src/data. */
const PORTED = [
  {
    title: "mcp-server-fetch 2026.12.25 (Python), ported to JavaScript",
    license: "MIT",
    file: "mcp-server-fetch.txt",
  },
  { title: "markdownify 1.2.4 (Python), ported to JavaScript", license: "MIT", file: "markdownify.txt" },
  { title: "Protego 0.7.0 (Python), partly ported to JavaScript", license: "BSD-3-Clause", file: "protego.txt" },
  {
    title: "Character widths from the Windows Console (microsoft/terminal, commit 2ffefb7)",
    license: "MIT",
    file: "microsoft-terminal.txt",
  },
  {
    title: "Mozilla's CA certificate list, from certifi 2026.11.20, unchanged",
    license: "MPL-2.0",
    text:
      "This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.\n" +
      "If a copy of the MPL was not distributed with this file, You can obtain one at\n" +
      "https://mozilla.org/MPL/2.0/. The source is the list itself, which the bundles hold\n" +
      "as text; it is also at https://github.com/certifi/python-certifi.",
  },
];

const RULE = "=".repeat(78);
const tidy = (text) => text.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
const section = ({ title, license, used, text }) =>
  `${RULE}\n${title}\nLicence: ${license}\n${used ? `In: ${used}\n` : ""}${RULE}\n\n${text}\n`;

/**
 * `packages`: the directory of each bundled package, relative to `root`, with
 * the names of the bundles it is in. `comments`: the licence comments esbuild
 * has taken out of the bundles.
 */
export function notices({ root, packages, comments }) {
  const apache = tidy(readFileSync(path.join(root, "node_modules/@opentelemetry/api/LICENSE"), "utf8"));
  const sections = [...packages].sort(([a], [b]) => (a < b ? -1 : 1)).map(([dir, bundles]) => {
    const { name, version, license, author } = JSON.parse(readFileSync(path.join(root, dir, "package.json"), "utf8"));
    const files = readdirSync(path.join(root, dir)).filter((file) => /^(licen[cs]e|copying|notice|thirdpartynotices)\b/i.test(file));
    let text = files.sort().map((file) => tidy(readFileSync(path.join(root, dir, file), "utf8"))).join(`\n\n${"-".repeat(78)}\n\n`);
    if (!text) {
      if (license !== "Apache-2.0") throw new Error(`${name} has no licence file`);
      const by = typeof author === "string" ? author : author && author.name;
      text = `The package has no licence file of its own${by ? ` (author: ${by})` : ""}. The Apache License 2.0 it declares:\n\n${apache}`;
    }
    return section({ title: `${name} ${version}`, license, used: [...bundles].map((bundle) => `${bundle}.js`).join(", "), text });
  });
  const ported = PORTED.map(({ file, text, ...rest }) =>
    section({ ...rest, text: text || tidy(readFileSync(path.join(root, "src", "licenses", file), "utf8")) }),
  );
  return [
    "Third-party software in the bundled MCP servers\n\n" +
      "The files next to this one are bundles. They hold the packages below, some of them\n" +
      "changed to run on Node.js 12.20.1 (offline/mcp/build.mjs lists the changes).\n",
    ...sections,
    ...ported,
    section({
      title: "Licence comments in the source files",
      license: "as stated in each",
      text: [...comments].sort().map(tidy).join("\n\n"),
    }),
  ].join("\n");
}
