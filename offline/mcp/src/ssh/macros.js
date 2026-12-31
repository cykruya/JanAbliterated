// $(NAME) in the forms, as in Visual Studio 2019. The one name with brackets is ProgramFiles(x86).
const MACRO = /\$\(((?!\d)[\w-]+(?:\(x86\))?)\)/gi;

/** The names in it, in capitals. */
export const macros = (text) => [...text.matchAll(MACRO)].map(([, name]) => name.toUpperCase());
/** Whether the text has that one in it. */
export const macro = (text, name) => macros(text).includes(name);

/** `text` with every macro replaced by its value: one of `own`, or one of the `environment`. */
export function expand(text, own, environment = {}) {
  const plain = (part) => part.split("%24(").join("$(");
  let result = "";
  let from = 0;
  for (const { 0: all, 1: name, index } of text.matchAll(MACRO)) {
    const key = name.toUpperCase();
    const value = own[key] !== undefined ? own[key] : environment[key];
    result += plain(text.slice(from, index)) + (value === undefined ? "" : value);
    from = index + all.length;
  }
  return result + plain(text.slice(from));
}
/** The same with something else for all of them. */
export const replaced = (text, by) => text.replace(MACRO, by);
