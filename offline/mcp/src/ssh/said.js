// What this server tells the model, as the user wants it: see ../lib/said.js.
import { saying } from "../lib/said.js";
import table from "./said.json";

export const PREFIX = "SSH_REMOTE_MCP_TEXT_";
export const said = saying(PREFIX, table);
