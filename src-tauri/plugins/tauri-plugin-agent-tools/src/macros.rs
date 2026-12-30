//! What stands for something else in the texts the user can edit: `$(NAME)`, written as in
//! Visual Studio 2019, in upper or lower case. This is the only notation there is, in the
//! form of the shell as in the notes and prompts.
//!
//! Anything else in brackets, such as `$(cat x)`, is no macro and stays as it is, and
//! `%24(` stands for a `$(` that is not to be one.

/// What `text` has as `$(name)`, with the place where that begins and ends.
pub fn macros(text: &str) -> impl Iterator<Item = (usize, usize, &str)> {
    let mut from = 0;
    std::iter::from_fn(move || loop {
        let start = from + text[from..].find("$(")?;
        let name = start + 2;
        let is_name = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
        let mut end = name + text[name..].find(|c| !is_name(c)).unwrap_or(text.len() - name);
        from = name;
        if end == name || text.as_bytes()[name].is_ascii_digit() {
            continue;
        }
        // The one name with brackets: `ProgramFiles(x86)`.
        if text[end..].to_ascii_lowercase().starts_with("(x86)") {
            end += "(x86)".len();
        }
        if text[end..].starts_with(')') {
            from = end + 1;
            return Some((start, from, &text[name..end]));
        }
    })
}

/// Whether `text` has this macro.
pub fn mentions(text: &str, name: &str) -> bool {
    macros(text).any(|(_, _, found)| found.eq_ignore_ascii_case(name))
}

/// A part of a text without macros, as it is meant.
pub fn plain(text: &str) -> String {
    text.replace("%24(", "$(")
}

/// `text` with the macros replaced by what `value` has for them. One it has nothing for
/// stays as it is written.
pub fn fill(text: &str, value: impl Fn(&str) -> Option<String>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut from = 0;
    for (start, end, name) in macros(text) {
        out.push_str(&plain(&text[from..start]));
        out.push_str(&value(name).unwrap_or_else(|| text[start..end].to_string()));
        from = end;
    }
    out.push_str(&plain(&text[from..]));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn show(text: &str) -> String {
        fill(text, |name| match name.to_ascii_uppercase().as_str() {
            "RNG" => Some("123".to_string()),
            "GONE" => Some(String::new()),
            "PROGRAMFILES(X86)" => Some("C:\\x86".to_string()),
            _ => None,
        })
    }

    #[test]
    fn macros_are_replaced_as_visual_studio_does() {
        assert_eq!(show("echo $(RNG)$(rng) $(Rng)"), "echo 123123 123");
        assert_eq!(show("[$(Gone)] [$(NoSuchMacro)]"), "[] [$(NoSuchMacro)]");
        assert_eq!(show("a %24(RNG) b"), "a $(RNG) b");
        assert_eq!(show("$(RNG"), "$(RNG");
        assert_eq!(show("$ (RNG) $RNG ( $( ) $() %24"), "$ (RNG) $RNG ( $( ) $() %24");
        assert_eq!(show("$(ProgramFiles(x86))\\x"), "C:\\x86\\x");
        assert!(mentions("a $(rng) b", "RNG") && !mentions("a %24(RNG) $(rng2)", "RNG"));
    }

    /// Shells use the same brackets.
    #[test]
    fn what_is_no_macro_stays() {
        for text in ["$(cat <<'x'", "$( RNG )", "$((1 + 2))", "$(2)", "$(Get-Date).Year()x$(a b)"] {
            assert_eq!(show(text), text);
        }
        assert_eq!(show("$(cat <<'$(RNG)'\né中$(RNG)"), "$(cat <<'123'\né中123");
    }
}
