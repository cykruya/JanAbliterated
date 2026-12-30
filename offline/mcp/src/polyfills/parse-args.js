// util.parseArgs() (Node.js 18.3): the implementation it was made from.
import util from "util";
import { parseArgs } from "@pkgjs/parseargs";

if (typeof util.parseArgs !== "function") util.parseArgs = parseArgs;
