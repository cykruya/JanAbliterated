//! What `carriage::as_shown` makes of the output of a command, against what the console
//! of Windows shows of it.
#![cfg(windows)]

use std::ptr::null;

use tauri_plugin_agent_tools::tools::carriage::as_shown;
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
use windows_sys::Win32::System::Console::*;

/// Wide enough that no line of the tests reaches the end.
const WIDTH: i16 = 400;
const START: COORD = COORD { X: 0, Y: 0 };

struct Console(HANDLE);

impl Console {
    fn new() -> Self {
        unsafe {
            // It fails if there is one already.
            AllocConsole();
            let console = CreateConsoleScreenBuffer(
                GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                null(),
                CONSOLE_TEXTMODE_BUFFER,
                null(),
            );
            assert_ne!(console, INVALID_HANDLE_VALUE, "{}", std::io::Error::last_os_error());
            let console = Console(console);
            console.font("Consolas");
            let size = COORD { X: WIDTH, Y: console.info().dwSize.Y };
            check(SetConsoleScreenBufferSize(console.0, size));
            check(SetConsoleMode(
                console.0,
                ENABLE_PROCESSED_OUTPUT | ENABLE_WRAP_AT_EOL_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING,
            ));
            console
        }
    }

    /// Whether the console has this font.
    fn font(&self, name: &str) -> bool {
        unsafe {
            let mut font: CONSOLE_FONT_INFOEX = std::mem::zeroed();
            font.cbSize = size_of::<CONSOLE_FONT_INFOEX>() as u32;
            font.dwFontSize.Y = 16;
            font.FontFamily = 54;
            font.FontWeight = 400;
            for (to, from) in font.FaceName.iter_mut().zip(name.encode_utf16()) {
                *to = from;
            }
            check(SetCurrentConsoleFontEx(self.0, 0, &font));
            font.FaceName = [0; 32];
            check(GetCurrentConsoleFontEx(self.0, 0, &mut font));
            String::from_utf16_lossy(&font.FaceName).trim_end_matches('\0') == name
        }
    }

    fn info(&self) -> CONSOLE_SCREEN_BUFFER_INFO {
        unsafe {
            let mut info = std::mem::zeroed();
            check(GetConsoleScreenBufferInfo(self.0, &mut info));
            info
        }
    }

    /// Writes at the beginning of the empty first line.
    fn write(&self, text: &str) {
        let text: Vec<u16> = text.encode_utf16().collect();
        let mut count = 0;
        unsafe {
            check(SetConsoleCursorPosition(self.0, START));
            check(FillConsoleOutputCharacterW(self.0, b' ' as u16, WIDTH as u32, START, &mut count));
            check(WriteConsoleW(self.0, text.as_ptr().cast(), text.len() as u32, &mut count, null()));
        }
    }

    fn first_line(&self) -> String {
        unsafe {
            let mut cells: [CHAR_INFO; WIDTH as usize] = std::mem::zeroed();
            let mut area = SMALL_RECT { Left: 0, Top: 0, Right: WIDTH - 1, Bottom: 0 };
            let size = COORD { X: WIDTH, Y: 1 };
            check(ReadConsoleOutputW(self.0, cells.as_mut_ptr(), size, START, &mut area));
            let text: Vec<u16> = cells
                .iter()
                .filter(|cell| cell.Attributes & COMMON_LVB_TRAILING_BYTE as u16 == 0)
                .map(|cell| cell.Char.UnicodeChar)
                .collect();
            String::from_utf16_lossy(&text).trim_end_matches(' ').to_string()
        }
    }

    /// How many columns a character takes.
    fn width(&self, c: char) -> i16 {
        self.write(&c.to_string());
        self.info().dwCursorPosition.X
    }
}

fn check(ok: i32) {
    assert_ne!(ok, 0, "{}", std::io::Error::last_os_error());
}

#[test]
fn output_is_what_the_console_shows() {
    const PARTS: &[&str] = &[
        "a", "b", "c", "1", "%", " ", "  ", "é", "я", "█", "─", "ｱ", "进", "度", "완", "，", "か", "\r", "\r",
        "\r", "\r", "\t", "\x08", "\x08\x08", "\x1b[K", "\x1b[0K", "\x1b[1K", "\x1b[2K", "\x1b[32m",
        "\x1b[0m", "\x1b[D", "\x1b[3D", "\x1b[C", "\x1b[2C", "\x1b[G", "\x1b[5G", "\x1b[X", "\x1b[2X",
        "\x1b]0;title\x07", "\x1b]0;title\x1b\\", "\x1b(B", "\x7f",
    ];
    let console = Console::new();

    // For the record: what the version of Windows makes of the other control characters.
    // Those that mean nothing took a cell of their own until microsoft/terminal#10786.
    let controls = (0..0x20u8).chain(0x7f..0xa0).map(char::from);
    let shown: Vec<_> = controls
        .filter(|c| !matches!(c, '\x07'..='\r' | '\x1b'))
        .map(|c| {
            console.write(&format!("a{c}b"));
            format!("{c:?} {:?}", console.first_line())
        })
        .collect();
    println!("{}", shown.join(", "));
    // And some that take two columns only in the fonts of China or Japan.
    for (codepage, font) in [(936, "NSimSun"), (932, "MS Gothic"), (437, "Consolas")] {
        unsafe { SetConsoleOutputCP(codepage) };
        let there = console.font(font);
        let widths: Vec<_> = "aéяΩא①“█─→ｱ进✅".chars().map(|c| format!("{c} {}", console.width(c))).collect();
        println!("{font} (there: {there}): {}", widths.join(", "));
    }

    let mut random = 1u64;
    let mut next = |below: usize| {
        random ^= random << 13;
        random ^= random >> 7;
        random ^= random << 17;
        (random % below as u64) as usize
    };
    let mut differ = Vec::new();
    for _ in 0..20_000 {
        // Lines in which the cursor does not go back stay as they are.
        let mut line = String::from("\r");
        for _ in 0..1 + next(30) {
            line += PARTS[next(PARTS.len())];
        }
        console.write(&line);
        let (expected, shown) = (console.first_line(), as_shown(&line));
        if shown != expected {
            differ.push((line.chars().count(), format!("{line:?}\n  console {expected:?}\n  here    {shown:?}")));
        }
    }
    differ.sort();
    differ.dedup();
    let shortest: Vec<_> = differ.iter().take(15).map(|(_, text)| text.as_str()).collect();
    assert!(differ.is_empty(), "{} lines differ:\n{}", differ.len(), shortest.join("\n"));
}
