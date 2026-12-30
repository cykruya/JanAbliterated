//! What Jan adds to the results of tools: that a command still runs, that a text has
//! been cut, and the like. `notes.json` has them as they come, with the names of the values
//! that each of them gets; the user can change every one, and an empty one is left out.
//!
//! A value stands where its [macro](crate::macros) does, such as `$(SECONDS)`.

use std::collections::HashMap;
use std::sync::{LazyLock, OnceLock};

use regex::Regex;

use crate::macros::{fill, macros, plain};

pub struct Value(String);

macro_rules! values {
    ($($kind:ty),*) => {$(
        impl From<$kind> for Value {
            fn from(value: $kind) -> Self {
                Value(value.to_string())
            }
        }
    )*};
}
values!(i32, u64, usize, &str, String);

#[derive(serde::Deserialize)]
struct Note {
    text: String,
    /// In the order in which [`note`] gets them.
    #[serde(default)]
    values: Vec<String>,
}

static NOTES: LazyLock<HashMap<String, Note>> = LazyLock::new(|| {
    let groups: HashMap<String, HashMap<String, Note>> =
        serde_json::from_str(include_str!("../notes.json")).expect("valid notes");
    groups.into_values().flatten().collect()
});

static CHANGED: OnceLock<fn(&str) -> Option<String>> = OnceLock::new();

/// Where to look for what the user has made of a note. Without it all stay as they come.
pub fn changed_by(user: fn(&str) -> Option<String>) {
    let _ = CHANGED.set(user);
}

fn original(id: &str) -> &'static Note {
    NOTES.get(id).unwrap_or_else(|| panic!("no note {id}"))
}

fn text_of(id: &str) -> String {
    CHANGED.get().and_then(|user| user(id)).unwrap_or_else(|| original(id).text.clone())
}

fn position(names: &[String], name: &str) -> Option<usize> {
    names.iter().position(|known| known.eq_ignore_ascii_case(name))
}

pub fn note(id: &str, values: &[Value]) -> String {
    let names = &original(id).values;
    fill(&text_of(id), |name| Some(values.get(position(names, name)?)?.0.clone()))
}

/// `text`, and `note` in a line of its own after it if it is not empty. The `gap` is
/// the line breaks between them.
pub fn with_note(text: impl Into<String>, gap: &str, note: &str) -> String {
    let mut text = text.into();
    if !text.is_empty() && !note.is_empty() {
        text.push_str(gap);
    }
    text + note
}

/// Finds a note in a text, as it comes and as the user has it now.
fn patterns(id: &str) -> Vec<Regex> {
    let Note { text, values } = original(id);
    let mut texts = vec![text_of(id)];
    if texts[0] != *text {
        texts.push(text.clone());
    }
    texts.iter().filter_map(|text| pattern(text, values)).collect()
}

/// Its group `first` is the first of the `names`. `None` if there is nothing by which to
/// recognise the note.
fn pattern(text: &str, names: &[String]) -> Option<Regex> {
    let mut pattern = String::from("(?m)^");
    let (mut end, mut told, mut has_first) = (0, false, false);
    let mut say = |pattern: &mut String, part: &str| {
        told |= !part.trim().is_empty();
        *pattern += &regex::escape(&plain(part));
    };
    for (start, after, name) in macros(text) {
        let Some(index) = position(names, name) else { continue };
        say(&mut pattern, &text[end..start]);
        pattern += if index == 0 && !has_first { "(?P<first>.*?)" } else { ".*?" };
        has_first |= index == 0;
        end = after;
    }
    say(&mut pattern, &text[end..]);
    pattern += r"\s*$";
    told.then(|| Regex::new(&pattern).ok()).flatten()
}

/// The first value of every such note in `text`.
pub fn numbers_in(text: &str, id: &str) -> Vec<i64> {
    patterns(id)
        .iter()
        .flat_map(|pattern| pattern.captures_iter(text))
        .filter_map(|found| found.name("first")?.as_str().trim().parse().ok())
        .collect()
}

pub fn is_in(text: &str, id: &str) -> bool {
    patterns(id).iter().any(|pattern| pattern.is_match(text))
}

/// `text` without the notes that Jan has put into it.
pub fn without(text: &str, ids: &[&str]) -> String {
    let patterns = ids.iter().flat_map(|id| patterns(id));
    patterns.fold(text.to_string(), |text, pattern| pattern.replace_all(&text, "").into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_note_names_the_values_it_uses() {
        for (id, Note { text, values }) in NOTES.iter() {
            for name in values {
                assert!(name.bytes().all(|b| b.is_ascii_uppercase()), "{id}: {name}");
            }
            for (_, _, name) in macros(text) {
                assert!(values.iter().any(|known| known == name), "{id}: {name}");
            }
            let given: Vec<Value> = (0..values.len()).map(|n| n.into()).collect();
            let text = note(id, &given);
            assert!(!text.contains("$("), "{id}: {text}");
            let known = is_in(&format!("before\n{text}\nafter"), id);
            assert!(known || text.starts_with(' '), "{id}: {text}");
        }
    }

    #[test]
    fn values_go_where_the_user_puts_them() {
        let said = note("callEnded", &[7.into(), "ls $(CALL)".into(), 3u64.into(), "x".into()]);
        assert!(said.starts_with("Call 7 (ls $(CALL)) has ended after 3 seconds."), "{said}");
    }

    #[test]
    fn notes_are_found_again() {
        let text = "one\n[exit 3]\r\n[output truncated at 5 of 9 bytes]";
        assert_eq!(numbers_in(text, "exitCode"), [3]);
        assert!(is_in(text, "outputTruncated") && !is_in(text, "terminated"));
        assert_eq!(without(text, &["outputTruncated", "exitCode"]).trim(), "one");
        let names = ["CODE".to_string(), "KEPT".to_string()];
        assert!(pattern("$(CODE)", &names).is_none() && pattern("", &names).is_none());
        // In another order, twice, and with what is no value of it.
        let mine = pattern("$(kept) of $(CODE), $(Code) %24(CODE) $(OTHER)", &names).unwrap();
        let found = mine.captures("a of 5, 5 $(CODE) $(OTHER)").unwrap();
        assert_eq!(&found["first"], "5");
    }

    #[test]
    fn an_empty_note_leaves_nothing_behind() {
        assert_eq!(with_note("text", "\n\n", ""), "text");
        assert_eq!(with_note("text", "\n\n", "[note]"), "text\n\n[note]");
        assert_eq!(with_note("", "\n\n", "[note]"), "[note]");
    }
}
