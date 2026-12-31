// What this server tells the model, as the user wants it: see ../lib/said.js.
import { saying } from "../lib/said.js";
import table from "./said.json";

export const said = saying("FETCH_TEXT_", table);
