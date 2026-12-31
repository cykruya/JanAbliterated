//! What is done at the console of a shell when the model stops a command there. The user chooses
//! that in Settings > Shell, as no way is right for every program: Windows tells those at the
//! console, of Ctrl+C or of Ctrl+Break, or they get whatever keys the user has written down.

use serde::{Deserialize, Serialize};

/// The choice in the form.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BreakEvent {
    /// `GenerateConsoleCtrlEvent(CTRL_C_EVENT)`
    #[default]
    CtrlC,
    /// `GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT)`
    CtrlBreak,
    /// `WriteConsoleInputW`, with the keys of the user.
    Keys,
}

/// The same with all it takes to do it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum Break {
    #[default]
    CtrlC,
    CtrlBreak,
    Keys(Vec<Key>),
}

/// A `KEY_EVENT_RECORD` of Windows. Its names are those the user writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Key {
    pub key_down: u32,
    pub repeat_count: u16,
    pub virtual_key_code: u16,
    pub virtual_scan_code: u16,
    pub unicode_char: u16,
    pub control_key_state: u32,
}

/// One key event a line, such as `bKeyDown=1 UnicodeChar=0x03`. What is not there is 0, but for
/// `wRepeatCount`, which is 1. Gives the first line that is none, if there is one.
pub(super) fn keys(text: &str) -> Result<Vec<Key>, &str> {
    let lines = text.lines().map(str::trim).filter(|line| !line.is_empty());
    lines.map(|line| key(line).ok_or(line)).collect()
}

fn key(line: &str) -> Option<Key> {
    let mut key = Key {
        key_down: 0,
        repeat_count: 1,
        virtual_key_code: 0,
        virtual_scan_code: 0,
        unicode_char: 0,
        control_key_state: 0,
    };
    for part in line.split([' ', '\t', ',']).filter(|part| !part.is_empty()) {
        let (name, value) = part.split_once('=')?;
        let hex = value.strip_prefix("0x").or_else(|| value.strip_prefix("0X"));
        let value = match hex {
            Some(hex) => u32::from_str_radix(hex, 16),
            None => value.parse(),
        }
        .ok()?;
        let short = || u16::try_from(value).ok();
        match &*name.to_ascii_lowercase() {
            "bkeydown" => key.key_down = value,
            "wrepeatcount" => key.repeat_count = short()?,
            "wvirtualkeycode" => key.virtual_key_code = short()?,
            "wvirtualscancode" => key.virtual_scan_code = short()?,
            "unicodechar" => key.unicode_char = short()?,
            "dwcontrolkeystate" => key.control_key_state = value,
            _ => return None,
        }
    }
    Some(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_written_as_windows_calls_their_parts() {
        let found = keys("bKeyDown=1 UnicodeChar=0x03\r\n\n bkeydown=0, wRepeatCount=2, wVirtualKeyCode=0X43, wVirtualScanCode=46, dwControlKeyState=0x8\n");
        let one = Key {
            key_down: 1,
            repeat_count: 1,
            virtual_key_code: 0,
            virtual_scan_code: 0,
            unicode_char: 3,
            control_key_state: 0,
        };
        let other = Key {
            key_down: 0,
            repeat_count: 2,
            virtual_key_code: 0x43,
            virtual_scan_code: 46,
            unicode_char: 0,
            control_key_state: 8,
        };
        assert_eq!(found, Ok(vec![one, other]));
        assert_eq!(keys(" \n"), Ok(vec![]));
    }

    #[test]
    fn what_is_no_key_is_told() {
        for line in ["Ctrl+C", "bKeyDown", "bKeyDown=", "bKeyDown=x", "bKeyDown=0x", "wVirtualKeyCode=0x10000", "bKeyDown=-1", "a=1"] {
            assert_eq!(keys(&format!("bKeyDown=1\n {line} \nzz")), Err(line));
        }
    }
}
