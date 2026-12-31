// The settings of the ssh server as its settings page saves them, for the tests.
import { FIELDS, presets } from "../src/ssh/cases.js";

/** The form of a preset. */
export const preset = (id) => presets.find((one) => one.id === id).form;

const SHELL = ["shell", "parameters", "initialize", "writeToFile", "commandExt", "lineEnd", "prefix", "postfix", "terminator", "breakEvent", "breakKeys", "interrupt", "instructions"];
/** A form in which nothing is said of the shell but for `fields`, on a computer like that of a preset. */
export const formLike = (id, fields) => ({ ...preset(id), ...Object.fromEntries(SHELL.map((field) => [field, ""])), ...fields });

/** The variables for these cases: a form each, and what else there is to a case. */
export const settingsFor = (...cases) => {
  const env = { SSH_REMOTE_MCP_CASES: String(cases.length) };
  cases.forEach(({ name = "", address = "*", isTried = false, ...form }, at) => {
    const own = { NAME: name, ADDRESS: address, TRY: String(isTried) };
    for (const [field, end] of Object.entries(FIELDS)) own[end] = [].concat(form[field] === undefined ? "" : form[field]).join("\n");
    for (const [end, value] of Object.entries(own)) env[`SSH_REMOTE_MCP_CASE_${at + 1}_${end}`] = String(value);
  });
  return env;
};
