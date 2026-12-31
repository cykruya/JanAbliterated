// What a server tells the model outside the descriptions of its tools: notes in results, and
// what to do about an error. As with Jan's own (notes.json of tauri-plugin-agent-tools), the
// user can change each of them, here with an environment variable, and one that is empty is
// left out. A value stands where its macro does, such as `$(SECONDS)`.

/** The variable with the user's text: `prefix` and the name of the text, in capitals. */
export const variableOf = (prefix, id) => `${prefix}${id.replace(/[A-Z]/g, "_$&").toUpperCase()}`;

/** Gives the texts of `table` by their names, with `values` filled in, as the user wants them. */
export const saying = (prefix, table) => (id, values = {}) => {
  const own = process.env[variableOf(prefix, id)];
  return (own === undefined ? table[id] : own).replace(/%24\(|\$\((\w+)\)/g, (all, name) => {
    if (!name) return "$(";
    const value = values[name.toUpperCase()];
    return value === undefined ? all : String(value);
  });
};

/** `text`, and `note` after it with the `gap` in between, unless one of them is empty. */
export const withNote = (text, note, gap = " ") => [text, note].filter(Boolean).join(gap);
