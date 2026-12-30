//! Carriage returns in the output of a command.
//!
//! The rules are those of conhost, the console of Windows, whose source is at
//! <https://github.com/microsoft/terminal>. `tests/console.rs` compares the two.

use std::sync::LazyLock;

use regex::Regex;
use unicode_width::UnicodeWidthChar;

/// The columns of a console, at whose end a program can only ask to go further.
const COLUMNS: usize = 120;

/// `output` as a terminal shows it, where a carriage return leads back to the beginning
/// of the line. Without this, thousands of progress frames (`curl`, `ffmpeg`,
/// `robocopy`) read as one giant line and blow past the byte cap, so that tiny visible
/// output looks truncated.
///
/// Lines in which the cursor does not go back stay exactly as they are.
pub fn as_shown(output: &str) -> String {
    static MOVES: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\r\x08]|\x1b\[[0-9;]*[CDGX`]").unwrap());
    let mut out = String::with_capacity(output.len());
    for line in output.split_inclusive('\n') {
        let (body, end) = match line.strip_suffix('\n') {
            Some(body) => (body, "\n"),
            None => (line, ""),
        };
        let body = body.trim_end_matches('\r');
        match MOVES.is_match(body) {
            true => out.push_str(&overwritten(body)),
            false => out.push_str(body),
        }
        out.push_str(end);
    }
    out
}

/// A line whose parts are written over each other. Of the escape sequences of a
/// terminal, those matter here that erase in the line or move the cursor in it.
///
/// Whether Cyrillic, Greek and others take one column or two, the console leaves to its
/// font. Here it is one, as the programs count that clear a line with spaces.
fn overwritten(line: &str) -> String {
    static PART: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?s)\x1b\[\??([0-9;]*)([CDGKX`])|\x1b\[[0-?]*[ -/]*[@-~]",
            // The title of the window and the like, up to its end.
            r"|\x1b[\]PX^_][^\x07\x1b\r]*(?:\x07|\x1b\\)?|\x1b[ -/]*[0-~]|.",
        ))
        .unwrap()
    });
    // The second one of a wide character is empty.
    let mut cells: Vec<String> = Vec::new();
    let mut at = 0;
    for part in PART.captures_iter(line) {
        if let (Some(numbers), Some(command)) = (part.get(1), part.get(2)) {
            let numbers = numbers.as_str().split(';');
            let count = numbers.clone().next().and_then(|n| n.parse().ok()).unwrap_or(0).max(1);
            let last = cells.len().max(at).max(COLUMNS - 1);
            let mut erase = |from: usize, to: usize| {
                (from..to.min(cells.len())).for_each(|cell| blank(&mut cells, cell));
            };
            match command.as_str() {
                "C" => at = at.saturating_add(count).min(last),
                "D" => at = at.saturating_sub(count),
                "X" => erase(at, at.saturating_add(count)),
                "K" => numbers.for_each(|n| match n {
                    "" | "0" => erase(at, usize::MAX),
                    "1" => erase(0, at + 1),
                    "2" => erase(0, usize::MAX),
                    _ => {}
                }),
                _ => at = (count - 1).min(last),
            }
            continue;
        }
        let mut chars = part[0].chars();
        let (Some(c), None) = (chars.next(), chars.next()) else { continue };
        match (c, c.width()) {
            ('\r', _) => at = 0,
            ('\x08', _) => at = at.saturating_sub(1),
            ('\t', _) => at = (at / 8 + 1) * 8,
            (_, None) => {}
            (_, Some(0)) => {
                // It belongs to the character before, which may be a wide one.
                let mut last = at.saturating_sub(1);
                if cells.get(last).is_some_and(String::is_empty) {
                    last -= 1;
                }
                match cells.get_mut(last) {
                    Some(cell) if at > 0 => cell.push(c),
                    _ => {}
                }
            }
            (_, Some(width)) => {
                if cells.len() < at + width {
                    cells.resize(at + width, " ".into());
                }
                (at..at + width).for_each(|cell| blank(&mut cells, cell));
                cells[at] = c.into();
                cells[at + 1..at + width].iter_mut().for_each(String::clear);
                at += width;
            }
        }
    }
    cells.concat().trim_end_matches(' ').to_string()
}

/// Empties a cell, and the other half of the wide character it belongs to.
fn blank(cells: &mut [String], cell: usize) {
    if cells[cell].is_empty() && cell > 0 {
        cells[cell - 1] = " ".into();
    }
    if cells.get(cell + 1).is_some_and(String::is_empty) {
        cells[cell + 1] = " ".into();
    }
    cells[cell] = " ".into();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same as in `offline/mcp/test/smoke.mjs`, for the output of SSH.
    #[test]
    fn output_is_what_a_terminal_shows() {
        for (output, expected) in [
            ("hello\r\n", "hello\n"),
            ("hello\n", "hello\n"),
            ("a\r\n\r\nb\r\n", "a\n\nb\n"),
            // As wmic ends its lines, and what a progress bar and a new line come to.
            ("hello\r\r\n", "hello\n"),
            ("Hello\r1\r2\r3\r\n", "3ello\n"),
            ("10%\r20%\r30%\r\n", "30%\n"),
            ("10%\r20%\r30%\r", "30%"),
            ("  Working...\r|\r/\r-", "- Working..."),
            ("100 % done\r          \rok\r\n", "ok\n"),
            ("\rx\r\n", "x\n"),
            ("\r\n", "\n"),
            ("Загрузка файла\r              \rok\r\n", "ok\n"),
            ("██████ 60%\rDone      \r\n", "Done\n"),
            ("⏳ 1/2\r✅ 2/2\r\n", "✅ 2/2\n"),
            // A wide character takes two columns, and none is left half.
            ("进度 10%\r完成\r\n", "完成 10%\n"),
            ("进度\ra\r\n", "a 度\n"),
            ("abcd\r进\r\n", "进cd\n"),
            ("ab进\rabc\r\n", "abc\n"),
            ("e\u{301}x\rab\u{301}\r\n", "ab\u{301}\n"),
            ("a\tb\rx\r\n", "x       b\n"),
            ("downloading\r\x1b[Kdone\r\n", "done\n"),
            ("downloading\r\x1b[2K\x1b[32mdone\x1b[0m\r\n", "done\n"),
            ("wait |\x08/\x08-\x08done\r\n", "wait done\n"),
            ("10%\x08\x08\x0820%\r\n", "20%\n"),
            ("\x1b]0;title\x07 10%\r\x1b]0;title\x1b\\ 20%\r\n", " 20%\n"),
            ("Loading\x1b[1G\x1b[0KDone\r\n", "Done\n"),
            ("abcdef\x1b[3D\x1b[1K\r\n", "    ef\n"),
            ("abcdef\r\x1b[2C\x1b[2X\r\n", "ab  ef\n"),
            ("ok\x1b[999C\x1b[3Dend\r\n", "ok                                                                                                                  end\n"),
            ("\x1b[1mbold\x1b[0m\ta\r\n", "\x1b[1mbold\x1b[0m\ta\n"),
        ] {
            assert_eq!(as_shown(output), expected, "{output:?}");
        }
    }
}
