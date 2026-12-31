//! What Jan adds to the results of tools: that a command still runs, that a text has
//! been cut, and the like. `notes.json` has them as they come, with the names of the values
//! that each of them gets; the user can change every one, and an empty one is left out.
//!
//! A value stands where its [macro](crate::macros) does, such as `$(SECONDS)`.

use std::collections::HashMap;
use std::sync::{LazyLock, OnceLock};


use crate::macros::fill;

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::macros::macros;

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
        }
    }

    #[test]
    fn values_go_where_the_user_puts_them() {
        let said = note("callEnded", &[7.into(), "ls $(CALL)".into(), 3u64.into(), "x".into()]);
        assert!(said.starts_with("Call 7 (ls $(CALL)) has ended after 3 seconds."), "{said}");
    }

    #[test]
    fn an_empty_note_leaves_nothing_behind() {
        assert_eq!(with_note("text", "\n\n", ""), "text");
        assert_eq!(with_note("text", "\n\n", "[note]"), "text\n\n[note]");
        assert_eq!(with_note("", "\n\n", "[note]"), "[note]");
    }
}
