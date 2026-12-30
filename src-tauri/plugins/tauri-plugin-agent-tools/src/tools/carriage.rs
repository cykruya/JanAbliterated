//! Carriage returns in the output of a command.

use std::sync::LazyLock;

use regex::Regex;
use unicode_width::UnicodeWidthChar;

/// `output` as a terminal shows it, where a carriage return leads back to the beginning
/// of the line. Without this, thousands of progress frames (`curl`, `ffmpeg`,
/// `robocopy`) read as one giant line and blow past the byte cap, so that tiny visible
/// output looks truncated.
pub(super) fn as_shown(output: &str) -> String {
    if !output.contains('\r') {
        return output.to_string();
    }
    let mut out = String::with_capacity(output.len());
    for line in output.split_inclusive('\n') {
        let (body, end) = match line.strip_suffix('\n') {
            Some(body) => (body, "\n"),
            None => (line, ""),
        };
        let body = body.trim_end_matches('\r');
        match body.contains('\r') {
            true => out.push_str(&overwritten(body)),
            false => out.push_str(body),
        }
        out.push_str(end);
    }
    out
}

/// A line whose parts are written over each other. Of the escape sequences of a
/// terminal, only those that erase matter here.
///
/// Cyrillic, bars and others take two columns in the console of a Chinese, Japanese or
/// Korean Windows. Here it is one, as the programs count that clear a line with spaces.
fn overwritten(line: &str) -> String {
    static PART: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?s)\x1b\[([0-9;?]*)K|\x1b\[[0-?]*[ -/]*[@-~]|.").unwrap());
    // The second one of a wide character is empty.
    let mut cells: Vec<String> = Vec::new();
    let mut at = 0;
    for part in PART.captures_iter(line) {
        if let Some(erase) = part.get(1) {
            // To the end of the line, unless it says otherwise.
            let (from, to) = match erase.as_str() {
                "1" => (0, at.min(cells.len())),
                "2" => (0, cells.len()),
                _ => (at, cells.len()),
            };
            (from..to).for_each(|cell| blank(&mut cells, cell));
            continue;
        }
        let mut chars = part[0].chars();
        let (Some(c), None) = (chars.next(), chars.next()) else { continue };
        match (c, c.width()) {
            ('\r', _) => at = 0,
            ('\t', _) => at = (at / 8 + 1) * 8,
            (_, None) => {}
            (_, Some(0)) => {
                let before = |n: usize| at.checked_sub(n).filter(|i| cells.get(*i).is_some_and(|c| !c.is_empty()));
                if let Some(last) = before(1).or_else(|| before(2)) {
                    cells[last].push(c);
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
            // A wide character takes two columns, and none is left half.
            ("进度 10%\r完成\r\n", "完成 10%\n"),
            ("进度\ra\r\n", "a 度\n"),
            ("abcd\r进\r\n", "进cd\n"),
            ("ab进\rabc\r\n", "abc\n"),
            ("e\u{301}x\rab\u{301}\r\n", "ab\u{301}\n"),
            ("a\tb\rx\r\n", "x       b\n"),
            ("downloading\r\x1b[Kdone\r\n", "done\n"),
            ("downloading\r\x1b[2K\x1b[32mdone\x1b[0m\r\n", "done\n"),
        ] {
            assert_eq!(as_shown(output), expected, "{output:?}");
        }
    }
}
