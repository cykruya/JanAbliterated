//! What Jan adds to the results of tools: that a command still runs, that a text has
//! been cut, and the like. `notes.json` has them as they come, with the values that
//! each of them gets; the user can change every one, and an empty one is left out.
//!
//! They are formats for `printf`, as in C++. The user writes them, so nothing in one can
//! go wrong: what does not fit the values stays as it is written.

use std::collections::HashMap;
use std::sync::{LazyLock, OnceLock};

use regex::{Captures, Regex};

pub enum Value {
    Number(i64),
    Text(String),
}

macro_rules! numbers {
    ($($number:ty),*) => {$(
        impl From<$number> for Value {
            fn from(number: $number) -> Self {
                Value::Number(number as i64)
            }
        }
    )*};
}
numbers!(i32, u64, usize);

impl From<&str> for Value {
    fn from(text: &str) -> Self {
        Value::Text(text.to_string())
    }
}

impl From<String> for Value {
    fn from(text: String) -> Self {
        Value::Text(text)
    }
}

static DEFAULTS: LazyLock<HashMap<String, String>> = LazyLock::new(|| {
    #[derive(serde::Deserialize)]
    struct Note {
        text: String,
    }
    let groups: HashMap<String, HashMap<String, Note>> =
        serde_json::from_str(include_str!("../notes.json")).expect("valid notes");
    groups.into_values().flatten().map(|(id, note)| (id, note.text)).collect()
});

static CHANGED: OnceLock<fn(&str) -> Option<String>> = OnceLock::new();

/// Where to look for what the user has made of a note. Without it all stay as they come.
pub fn changed_by(user: fn(&str) -> Option<String>) {
    let _ = CHANGED.set(user);
}

fn original(id: &str) -> &'static str {
    DEFAULTS.get(id).unwrap_or_else(|| panic!("no note {id}"))
}

fn format(id: &str) -> String {
    CHANGED.get().and_then(|user| user(id)).unwrap_or_else(|| original(id).to_string())
}

pub fn note(id: &str, values: &[Value]) -> String {
    printf(&format(id), values)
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

/// `%[n$][flags][width][.precision][length]type`
static CONVERSION: LazyLock<Regex> = LazyLock::new(|| {
    let length = "hh|h|ll|l|j|z|t|L|I64|I32";
    Regex::new(&format!(
        r"%(?:(\d+)\$)?([-+ #0]*)(\d+)?(?:\.(\d*))?(?:{length})?([diuxXocs%])"
    ))
    .unwrap()
});

/// No conversion makes more than this of a value that has less.
const WIDEST: usize = 1000;

fn printf(format: &str, values: &[Value]) -> String {
    let mut next = 0;
    let convert = |found: &Captures| {
        let kind = &found[5];
        if kind == "%" {
            return "%".to_string();
        }
        let index = match found.get(1) {
            Some(n) => n.as_str().parse::<usize>().unwrap_or(0).wrapping_sub(1),
            None => {
                next += 1;
                next - 1
            }
        };
        let number = |at: usize| {
            let digits = found.get(at)?.as_str();
            Some(digits.parse().unwrap_or(0).min(WIDEST))
        };
        let (width, precision) = (number(3).unwrap_or(0), number(4));
        values
            .get(index)
            .and_then(|value| conversion(value, kind, &found[2], width, precision))
            .unwrap_or_else(|| found[0].to_string())
    };
    CONVERSION.replace_all(format, convert).into_owned()
}

/// `None` if the type is not one for such a value.
fn conversion(
    value: &Value,
    kind: &str,
    flags: &str,
    width: usize,
    precision: Option<usize>,
) -> Option<String> {
    let flag = |flag: char| flags.contains(flag);
    let (sign, digits) = match (value, kind) {
        (Value::Text(text), "s") => {
            (String::new(), text.chars().take(precision.unwrap_or(usize::MAX)).collect())
        }
        (Value::Number(number), "s") => (String::new(), number.to_string()),
        (Value::Number(number), "c") => {
            (String::new(), char::from_u32(u32::try_from(*number).ok()?)?.to_string())
        }
        (Value::Number(number), _) => {
            let (sign, digits) = match kind {
                "d" | "i" if *number < 0 => ("-", number.unsigned_abs().to_string()),
                "d" | "i" if flag('+') => ("+", number.to_string()),
                "d" | "i" if flag(' ') => (" ", number.to_string()),
                "x" => (if flag('#') && *number != 0 { "0x" } else { "" }, format!("{number:x}")),
                "X" => (if flag('#') && *number != 0 { "0X" } else { "" }, format!("{number:X}")),
                "o" => (if flag('#') && *number != 0 { "0" } else { "" }, format!("{number:o}")),
                _ => ("", (*number as u64).to_string()),
            };
            (sign.to_string(), format!("{digits:0>0$}", precision.unwrap_or(1)))
        }
        _ => return None,
    };
    let missing = width.saturating_sub(sign.chars().count() + digits.chars().count());
    let is_digits = !matches!(kind, "s" | "c") && precision.is_none();
    Some(match (flag('-'), flag('0') && is_digits) {
        (true, _) => format!("{sign}{digits}{}", " ".repeat(missing)),
        (_, true) => format!("{sign}{}{digits}", "0".repeat(missing)),
        _ => format!("{}{sign}{digits}", " ".repeat(missing)),
    })
}

/// Finds a note in a text, as it comes and as the user has it now.
fn patterns(id: &str) -> Vec<Regex> {
    let mut formats = vec![format(id)];
    if formats[0] != original(id) {
        formats.push(original(id).to_string());
    }
    formats.iter().filter_map(|format| pattern(format)).collect()
}

/// `None` if there is nothing by which to recognise it.
fn pattern(format: &str) -> Option<Regex> {
    let mut pattern = String::from("(?m)^");
    let (mut end, mut told) = (0, false);
    for found in CONVERSION.captures_iter(format) {
        let conversion = found.get(0)?;
        let between = &format[end..conversion.start()];
        told |= !between.trim().is_empty();
        pattern += &regex::escape(between);
        pattern += if &found[5] == "%" { "%" } else { "(.*?)" };
        end = conversion.end();
    }
    told |= !format[end..].trim().is_empty();
    pattern += &regex::escape(&format[end..]);
    pattern += r"\s*$";
    told.then(|| Regex::new(&pattern).ok()).flatten()
}

/// The first value of every such note in `text`.
pub fn numbers_in(text: &str, id: &str) -> Vec<i64> {
    patterns(id)
        .iter()
        .flat_map(|pattern| pattern.captures_iter(text))
        .filter_map(|found| found.get(1)?.as_str().trim().parse().ok())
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
    fn formats_are_those_of_printf() {
        let values = || [Value::from(15u64), Value::from("a\u{4e2d}c"), Value::from(-255i32)];
        for (format, expected) in [
            ("%d seconds, %s", "15 seconds, a\u{4e2d}c"),
            ("%2$s %1$d %1$03lld", "a\u{4e2d}c 15 015"),
            ("100%% %i%%", "100% 15%"),
            ("[%5d|%-5d]", "[   15|%-5d]"),
            ("[%-5d] [%6.2s]", "[15   ] [    a\u{4e2d}]"),
            ("%+d %1$ d %3$05d %3$.4d", "+15  15 -0255 -0255"),
            ("%x %1$#X %1$#o %1$c %1$u", "f 0XF 017 \u{f} 15"),
            ("%s %s %s %s", "15 a\u{4e2d}c -255 %s"),
            // Neither of these is one for its value, and neither may do any harm.
            ("%d %d %f %n %9$d %0$d %", "15 %d %f %n %9$d %0$d %"),
        ] {
            assert_eq!(printf(format, &values()), expected, "{format}");
        }
        assert_eq!(printf("%99999999999d", &values()).len(), WIDEST);
    }

    #[test]
    fn every_note_names_the_values_it_uses() {
        let groups: serde_json::Value =
            serde_json::from_str(include_str!("../notes.json")).unwrap();
        for (id, note) in groups.as_object().unwrap().values().flat_map(|g| g.as_object().unwrap()) {
            let values: Vec<Value> = note["values"].as_array().into_iter().flatten().map(|value| {
                let value = value.as_str().unwrap();
                assert!(value.len() > 3, "{id}");
                match &value[..3] {
                    "%d " => Value::Number(7),
                    "%s " => Value::from("x"),
                    _ => panic!("{id}: {value}"),
                }
            }).collect();
            let text = super::note(id, &values);
            assert!(!text.contains('%'), "{id}: {text}");
            let known = is_in(&format!("before\n{text}\nafter"), id);
            assert!(known || text.starts_with(' '), "{id}: {text}");
        }
    }

    #[test]
    fn notes_are_found_again() {
        let text = "one\n[exit 3]\r\n[output truncated at 5 of 9 bytes]";
        assert_eq!(numbers_in(text, "exitCode"), [3]);
        assert!(is_in(text, "outputTruncated") && !is_in(text, "terminated"));
        assert_eq!(without(text, &["outputTruncated", "exitCode"]).trim(), "one");
        assert!(pattern("%s").is_none() && pattern("").is_none());
        assert!(pattern("100%% (%d)").unwrap().is_match("100% (5)"));
    }

    #[test]
    fn an_empty_note_leaves_nothing_behind() {
        assert_eq!(with_note("text", "\n\n", ""), "text");
        assert_eq!(with_note("text", "\n\n", "[note]"), "text\n\n[note]");
        assert_eq!(with_note("", "\n\n", "[note]"), "[note]");
    }
}
