use crate::{RagError, MAX_PARSE_FILE_SIZE};
use std::borrow::Cow;
use std::fs;
use std::io::{Cursor, Read};
use std::panic::{catch_unwind, AssertUnwindSafe};
use calamine::{open_workbook_auto, DataType, Reader as _};
use quick_xml::events::Event;
use quick_xml::Reader;
use regex::Regex;
use std::sync::LazyLock;
use zip::read::ZipArchive;

/// Less text than this in a PDF, not counting spaces, means that it is a scan.
pub const PDF_CHARACTERS: usize = 50;

/// How to read a document, as the user has it in the settings.
#[derive(Debug, Clone, Copy)]
pub struct Reading {
    /// Make every CRLF of a text file an LF. Without it, the text is what the file has.
    pub convert_line_endings: bool,
    /// See [`PDF_CHARACTERS`].
    pub pdf_characters: usize,
}

pub fn parse_pdf(file_path: &str, least_characters: usize) -> Result<String, RagError> {
    let metadata = fs::metadata(file_path)?;
    if metadata.len() > MAX_PARSE_FILE_SIZE {
        return Err(RagError::ParseError("File too large (max 200MB)".to_string()));
    }
    let bytes = fs::read(file_path)?;
    // pdf-extract can panic on some malformed PDFs; guard to avoid crashing the app
    let text = match catch_unwind(AssertUnwindSafe(|| pdf_extract::extract_text_from_mem(&bytes))) {
        Ok(Ok(t)) => t,
        Ok(Err(e)) => return Err(RagError::ParseError(format!("PDF parse error: {}", e))),
        Err(payload) => {
            let reason = if let Some(s) = payload.downcast_ref::<&str>() {
                *s
            } else if let Some(s) = payload.downcast_ref::<String>() {
                s.as_str()
            } else {
                "unknown parser panic"
            };
            return Err(RagError::ParseError(format!(
                "PDF parsing failed unexpectedly: {}",
                reason
            )));
        }
    };

    // Validate that the PDF has extractable text (not image-based/scanned)
    // Count meaningful characters (excluding whitespace)
    let meaningful_chars = text.chars()
        .filter(|c| !c.is_whitespace())
        .count();

    // This filters out PDFs that are purely images or scanned documents.
    if meaningful_chars < least_characters {
        return Err(RagError::ParseError(
            "PDF appears to be image-based or scanned. OCR is not supported yet. Please use a text-based PDF.".to_string()
        ));
    }

    Ok(text)
}

/// The text of a file in UTF-8 or UTF-16LE. `convert_line_endings` makes every CRLF in
/// it an LF; without it, the text is what the file has.
pub fn parse_text(file_path: &str, convert_line_endings: bool) -> Result<String, RagError> {
    let text = decode_text(&read_file(file_path)?)
        .ok_or_else(|| RagError::ParseError("Not text in UTF-8 or UTF-16LE".to_string()))?;
    Ok(if convert_line_endings { text.replace("\r\n", "\n") } else { text })
}

pub fn parse_document(
    file_path: &str,
    file_type: &str,
    reading: Reading,
) -> Result<String, RagError> {
    let Reading { convert_line_endings, pdf_characters } = reading;
    match file_type.to_lowercase().as_str() {
        "pdf" | "application/pdf" => parse_pdf(file_path, pdf_characters),
        // Excel family via calamine
        "xlsx"
        | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        | "xls"
        | "application/vnd.ms-excel"
        | "ods"
        | "application/vnd.oasis.opendocument.spreadsheet" => parse_spreadsheet(file_path),
        // PowerPoint
        "pptx"
        | "application/vnd.openxmlformats-officedocument.presentationml.presentation" => parse_pptx(file_path),
        // HTML
        "html" | "htm" | "text/html" => parse_html(file_path, convert_line_endings),
        "docx"
        | "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => {
            parse_docx(file_path)
        }
        // Text, whatever it is called.
        _ if is_text_file(file_path)? => parse_text(file_path, convert_line_endings),
        other => {
            // Try MIME sniffing when extension or MIME is unknown
            match infer::get_from_path(file_path) {
                Ok(Some(k)) => {
                    let mime = k.mime_type();
                    // Guard against infinite recursion if mime matches the unknown extension
                    if mime != other {
                        return parse_document(file_path, mime, reading);
                    }
                    Err(RagError::UnsupportedFileType(other.to_string()))
                }
                // Neither known nor text, which this says.
                _ => parse_text(file_path, convert_line_endings),
            }
        }
    }
}

fn parse_docx(file_path: &str) -> Result<String, RagError> {
    let metadata = std::fs::metadata(file_path)?;
    if metadata.len() > MAX_PARSE_FILE_SIZE {
        return Err(RagError::ParseError("File too large (max 200MB)".to_string()));
    }
    let file = std::fs::File::open(file_path)?;
    let mut zip = ZipArchive::new(file).map_err(|e| RagError::ParseError(e.to_string()))?;

    // Standard DOCX stores document text at word/document.xml
    let mut doc_xml = match zip.by_name("word/document.xml") {
        Ok(f) => f,
        Err(_) => return Err(RagError::ParseError("document.xml not found".into())),
    };
    let mut xml_content = String::new();
    doc_xml
        .read_to_string(&mut xml_content)
        .map_err(|e| RagError::ParseError(e.to_string()))?;

    // Parse XML and extract text from w:t nodes; add newlines on w:p boundaries
    let mut reader = Reader::from_str(&xml_content);
    reader.trim_text(true);
    let mut buf = Vec::new();
    let mut result = String::new();
    let mut in_text = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name: String = reader
                    .decoder()
                    .decode(e.name().as_ref())
                    .unwrap_or(Cow::Borrowed(""))
                    .into_owned();
                if name.ends_with(":t") || name == "w:t" || name == "t" {
                    in_text = true;
                }
            }
            Ok(Event::End(e)) => {
                let name: String = reader
                    .decoder()
                    .decode(e.name().as_ref())
                    .unwrap_or(Cow::Borrowed(""))
                    .into_owned();
                if name.ends_with(":t") || name == "w:t" || name == "t" {
                    in_text = false;
                    result.push(' ');
                }
                if name.ends_with(":p") || name == "w:p" || name == "p" {
                    // Paragraph end – add newline
                    result.push_str("\n\n");
                }
            }
            Ok(Event::Text(t)) => {
                if in_text {
                    let text = t.unescape().unwrap_or_default();
                    result.push_str(&text);
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(RagError::ParseError(e.to_string())),
            _ => {}
        }
    }

    // Normalize whitespace
    let normalized = result
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    Ok(normalized)
}

const SECS_PER_DAY: i64 = 86_400;

/// Largest serial Excel accepts (9999-12-31); anything past it is not a date.
const MAX_EXCEL_SERIAL: f64 = 2_958_466.0;

/// Renders a cell for the model. Date cells arrive as Excel serial numbers,
/// which a model cannot read as dates, so they become ISO 8601 text.
fn format_cell(cell: &DataType) -> String {
    match cell {
        DataType::DateTime(serial) => excel_serial_to_iso(*serial),
        DataType::Duration(days) => excel_duration(*days),
        other => other.to_string(),
    }
}

/// Converts a 1900-system serial. calamine 0.23 already shifts 1904-system
/// workbooks onto this system (`format_excel_f64_ref` adds 1462 days when
/// xlsx `date1904`, xls record 0x0022 or the xlsb flag is set), and ods dates
/// arrive as `DateTimeIso`, so no epoch detection is needed here.
fn excel_serial_to_iso(serial: f64) -> String {
    if !serial.is_finite() || !(0.0..MAX_EXCEL_SERIAL).contains(&serial) {
        return serial.to_string();
    }
    let total_secs = (serial * SECS_PER_DAY as f64).round() as i64;
    let serial_days = total_secs.div_euclid(SECS_PER_DAY);
    let secs_of_day = total_secs.rem_euclid(SECS_PER_DAY);
    let time = format!(
        "{:02}:{:02}:{:02}",
        secs_of_day / 3600,
        secs_of_day % 3600 / 60,
        secs_of_day % 60
    );
    // Serial 0 is Excel's "1900-01-00": the cell holds only a time of day.
    if serial_days == 0 {
        return time;
    }
    // Serial 60 is the 1900-02-29 Excel shows but no calendar has; spell it
    // out so it does not collide with serial 59.
    let date = if serial_days == 60 {
        "1900-02-29".to_string()
    } else {
        excel_days_to_iso(serial_days)
    };
    if secs_of_day == 0 {
        date
    } else {
        format!("{}T{}", date, time)
    }
}

fn excel_days_to_iso(serial_days: i64) -> String {
    // Excel counts a 1900-02-29 that never existed (serial 60), so serials
    // before it are one day behind the 1899-12-30 epoch used for later ones.
    let days_since_epoch = if serial_days < 60 { serial_days + 1 } else { serial_days };
    // 1899-12-30 is 25569 days before 1970-01-01.
    let (y, m, d) = civil_from_days(days_since_epoch - 25_569);
    format!("{:04}-{:02}-{:02}", y, m, d)
}

/// Renders an Excel duration (fractional days) as elapsed `[h]:mm:ss`.
fn excel_duration(days: f64) -> String {
    if !days.is_finite() || days.abs() >= MAX_EXCEL_SERIAL {
        return days.to_string();
    }
    let total_secs = (days * SECS_PER_DAY as f64).round() as i64;
    let sign = if total_secs < 0 { "-" } else { "" };
    let secs = total_secs.abs();
    format!("{}{}:{:02}:{:02}", sign, secs / 3600, secs % 3600 / 60, secs % 60)
}

/// Proleptic Gregorian date for a day count relative to 1970-01-01
/// (Howard Hinnant's civil_from_days), avoiding a date-library dependency.
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    (y, m, d)
}

fn parse_spreadsheet(file_path: &str) -> Result<String, RagError> {
    let metadata = fs::metadata(file_path)?;
    if metadata.len() > MAX_PARSE_FILE_SIZE {
        return Err(RagError::ParseError("File too large (max 200MB)".to_string()));
    }
    let mut workbook = open_workbook_auto(file_path)
        .map_err(|e| RagError::ParseError(e.to_string()))?;
    let mut out = String::new();
    for sheet_name in workbook.sheet_names().to_owned() {
        if let Ok(range) = workbook.worksheet_range(&sheet_name) {
            out.push_str(&format!("# Sheet: {}\n", sheet_name));
            for row in range.rows() {
                let cells = row
                    .iter()
                    .map(format_cell)
                    .collect::<Vec<_>>()
                    .join("\t");
                out.push_str(&cells);
                out.push('\n');
            }
            out.push('\n');
        }
    }
    Ok(out)
}

fn parse_pptx(file_path: &str) -> Result<String, RagError> {
    let metadata = std::fs::metadata(file_path)?;
    if metadata.len() > MAX_PARSE_FILE_SIZE {
        return Err(RagError::ParseError("File too large (max 200MB)".to_string()));
    }
    let file = std::fs::File::open(file_path)?;
    let mut zip = ZipArchive::new(file).map_err(|e| RagError::ParseError(e.to_string()))?;

    // Collect slide files: ppt/slides/slide*.xml
    let mut slides = Vec::new();
    for i in 0..zip.len() {
        let name = zip.by_index(i).map(|f| f.name().to_string()).unwrap_or_default();
        if name.starts_with("ppt/slides/") && name.ends_with(".xml") {
            slides.push(name);
        }
    }
    slides.sort();

    let mut output = String::new();
    for slide_name in slides {
        let mut file = zip.by_name(&slide_name).map_err(|e| RagError::ParseError(e.to_string()))?;
        let mut xml = String::new();
        file.read_to_string(&mut xml).map_err(|e| RagError::ParseError(e.to_string()))?;
        output.push_str(&extract_pptx_text(&xml));
        output.push_str("\n\n");
    }
    Ok(output)
}

fn extract_pptx_text(xml: &str) -> String {
    let mut reader = Reader::from_str(xml);
    reader.trim_text(true);
    let mut buf = Vec::new();
    let mut result = String::new();
    let mut in_text = false;
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name: String = reader
                    .decoder()
                    .decode(e.name().as_ref())
                    .unwrap_or(Cow::Borrowed(""))
                    .into_owned();
                if name.ends_with(":t") || name == "a:t" || name == "t" {
                    in_text = true;
                }
            }
            Ok(Event::End(e)) => {
                let name: String = reader
                    .decoder()
                    .decode(e.name().as_ref())
                    .unwrap_or(Cow::Borrowed(""))
                    .into_owned();
                if name.ends_with(":t") || name == "a:t" || name == "t" {
                    in_text = false;
                    result.push(' ');
                }
            }
            Ok(Event::Text(t)) => {
                if in_text {
                    let text = t.unescape().unwrap_or_default();
                    result.push_str(&text);
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }
    result
}

fn parse_html(file_path: &str, convert_line_endings: bool) -> Result<String, RagError> {
    let html = parse_text(file_path, convert_line_endings)?;
    // 80-column wrap default
    Ok(html2text::from_read(Cursor::new(html), 80))
}

/// What says that a file is no UTF-16LE: control characters, and unless it has
/// the byte order mark also characters that do not exist.
static NOT_TEXT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\x00-\x08\x0e-\x1a\x1c-\x1f]").unwrap());
static UNKNOWN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Co}\p{Cn}]").unwrap());

/// The text of a file in UTF-8 or UTF-16LE, with a byte order mark or without
/// it, as programs of Windows often write it. Whatever is neither is binary.
fn decode_text(bytes: &[u8]) -> Option<String> {
    if !bytes.contains(&0) {
        if let Ok(text) = std::str::from_utf8(bytes) {
            return Some(text.trim_start_matches('\u{feff}').to_string());
        }
    }
    if bytes.len() % 2 != 0 {
        return None;
    }
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|unit| u16::from_le_bytes([unit[0], unit[1]]))
        .collect();
    let text = String::from_utf16(&units).ok()?;
    let marked = text.strip_prefix('\u{feff}');
    if NOT_TEXT.is_match(&text) || (marked.is_none() && UNKNOWN.is_match(&text)) {
        return None;
    }
    Some(marked.map(str::to_string).unwrap_or(text))
}

fn read_file(file_path: &str) -> Result<Vec<u8>, RagError> {
    if fs::metadata(file_path)?.len() > MAX_PARSE_FILE_SIZE {
        return Err(RagError::ParseError("File too large (max 200MB)".to_string()));
    }
    Ok(fs::read(file_path)?)
}

/// Whether a file is text, whatever its name says.
pub fn is_text_file(file_path: &str) -> Result<bool, RagError> {
    Ok(fs::metadata(file_path)?.len() <= MAX_PARSE_FILE_SIZE
        && decode_text(&fs::read(file_path)?).is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reading(convert_line_endings: bool) -> Reading {
        Reading { convert_line_endings, pdf_characters: PDF_CHARACTERS }
    }

    /// A PDF with nothing but this on its page.
    fn pdf(text: &str) -> Vec<u8> {
        let page = format!("BT /F 12 Tf 9 9 Td ({text}) Tj ET");
        let parts = [
            "<</Type/Catalog/Pages 2 0 R>>".to_string(),
            "<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 99 99]>>".to_string(),
            "<</Type/Page/Parent 2 0 R/Contents 4 0 R/Resources<</Font<</F 5 0 R>>>>>>".to_string(),
            format!("<</Length {}>>stream\n{page}\nendstream", page.len()),
            "<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>".to_string(),
        ];
        let mut all = "%PDF-1.4\n".to_string();
        let mut table = "0000000000 65535 f \n".to_string();
        for (n, part) in parts.iter().enumerate() {
            table += &format!("{:010} 00000 n \n", all.len());
            all += &format!("{} 0 obj{part}endobj\n", n + 1);
        }
        let (at, count) = (all.len(), parts.len() + 1);
        all += &format!("xref\n0 {count}\n{table}trailer<</Size {count}/Root 1 0 R>>\nstartxref\n{at}\n%%EOF");
        all.into_bytes()
    }

    #[test]
    fn a_pdf_with_little_text_is_a_scan_unless_the_user_says_otherwise() {
        let file = std::env::temp_dir().join(format!("jan-rag-{}.pdf", std::process::id()));
        let path = file.to_str().unwrap();
        let read = |least| parse_document(path, "pdf", Reading { pdf_characters: least, ..reading(false) });
        std::fs::write(&file, pdf("only a page number: 7")).unwrap();
        assert!(read(PDF_CHARACTERS).unwrap_err().to_string().contains("scanned"));
        assert!(read(18).unwrap_err().to_string().contains("scanned"));
        assert!(read(17).unwrap().contains("page number: 7"));
        std::fs::write(&file, pdf("")).unwrap();
        assert_eq!(read(0).unwrap().trim(), "");
        std::fs::remove_file(&file).unwrap();
    }

    fn utf16le(text: &str) -> Vec<u8> {
        text.encode_utf16().flat_map(u16::to_le_bytes).collect()
    }

    #[test]
    fn text_is_told_by_its_content() {
        for text in ["name=值 😀\r\n", "plain ascii\n", "全是中文没有别的", "\t\u{1b}[0mé", "\u{e000}"] {
            for mark in ["\u{feff}", ""] {
                let marked = format!("{mark}{text}");
                assert_eq!(decode_text(marked.as_bytes()).as_deref(), Some(text), "UTF-8 {marked:?}");
                // A character only its own program knows needs the mark.
                let known = !mark.is_empty() || text != "\u{e000}";
                assert_eq!(decode_text(&utf16le(&marked)).as_deref(), known.then_some(text), "UTF-16LE {marked:?}");
            }
        }
        assert_eq!(decode_text(b"").as_deref(), Some(""));
        for binary in [
            &b"MZ\x90\0\x03\0\0\0"[..],
            b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n",
            b"PK\x03\x04\x14\0\x06\0",
            b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR",
            // "配置文件" in GBK
            b"\xc5\xe4\xd6\xc3\xce\xc4\xbc\xfe",
            // Half of a pair
            b"\xff\xfe\x3d\xd8a\0",
        ] {
            assert_eq!(decode_text(binary), None, "{binary:?}");
        }
    }

    #[test]
    fn files_in_utf_16_are_read_whatever_their_name() {
        for (name, content, expected) in [
            ("a.txt", "一\r\n二", "一\r\n二"),
            ("a.csv", "名,\"值\"\r\n\r\n一,2\r\n", "名,\"值\"\r\n\r\n一,2\r\n"),
            ("a.html", "<p>值 é</p>", "值 é\n"),
            ("a.xyz", "<?xml version=\"1.0\"?><a>值</a>", "<?xml version=\"1.0\"?><a>值</a>"),
        ] {
            let path = std::env::temp_dir().join(format!("jan-rag-utf16-{}-{name}", std::process::id()));
            let path = path.to_str().unwrap();
            fs::write(path, utf16le(content)).unwrap();
            let text = is_text_file(path);
            let parsed = parse_document(path, name.rsplit('.').next().unwrap(), reading(false));
            let _ = fs::remove_file(path);
            assert!(text.unwrap(), "{name}");
            assert_eq!(parsed.unwrap(), expected, "{name}");
        }
    }

    #[test]
    fn line_endings_are_converted_only_if_asked_for() {
        let content = "一\r\n\r\n二\rx\ny\r\r\n";
        for (kind, bytes) in [("UTF-8", content.as_bytes().to_vec()), ("UTF-16LE", utf16le(content))] {
            for name in ["a.log", "a.xyz"] {
                let path = std::env::temp_dir().join(format!("jan-rag-crlf-{}-{kind}-{name}", std::process::id()));
                let path = path.to_str().unwrap();
                fs::write(path, &bytes).unwrap();
                let parsed = [false, true].map(|convert| parse_document(path, &name[2..], reading(convert)).unwrap());
                let _ = fs::remove_file(path);
                assert_eq!(parsed, [content, "一\n\n二\rx\ny\r\n"], "{kind} {name}");
            }
        }
    }

    #[test]
    fn what_is_neither_utf_8_nor_utf_16_is_no_text() {
        for name in ["a.txt", "a.html", "a.xyz"] {
            let path = std::env::temp_dir().join(format!("jan-rag-gbk-{}-{name}", std::process::id()));
            let path = path.to_str().unwrap();
            // "配置文件" in GBK
            fs::write(path, b"\xc5\xe4\xd6\xc3\xce\xc4\xbc\xfe").unwrap();
            let parsed = parse_document(path, &name[2..], reading(true));
            let _ = fs::remove_file(path);
            assert!(parsed.unwrap_err().to_string().contains("Not text in UTF-8 or UTF-16LE"), "{name}");
        }
    }

    #[test]
    fn date_only_serial_renders_as_iso_date() {
        assert_eq!(format_cell(&DataType::DateTime(45123.0)), "2023-07-16");
    }

    #[test]
    fn serial_with_time_renders_as_iso_datetime() {
        assert_eq!(format_cell(&DataType::DateTime(45123.5)), "2023-07-16T12:00:00");
    }

    #[test]
    fn time_only_serial_renders_as_time() {
        assert_eq!(format_cell(&DataType::DateTime(0.75)), "18:00:00");
    }

    #[test]
    fn serials_before_the_phantom_leap_day_are_not_shifted() {
        assert_eq!(format_cell(&DataType::DateTime(1.0)), "1900-01-01");
        assert_eq!(format_cell(&DataType::DateTime(59.0)), "1900-02-28");
        assert_eq!(format_cell(&DataType::DateTime(61.0)), "1900-03-01");
    }

    #[test]
    fn phantom_leap_day_renders_as_excel_shows_it() {
        // Excel displays serial 60 as 1900-02-29; collapsing it onto 02-28
        // would make two different cells read as the same date.
        assert_eq!(format_cell(&DataType::DateTime(60.0)), "1900-02-29");
    }

    #[test]
    fn seconds_round_instead_of_truncating() {
        // 10:00:00 as a float is slightly below the exact value.
        assert_eq!(
            format_cell(&DataType::DateTime(44927.0 + 10.0 / 24.0)),
            "2023-01-01T10:00:00"
        );
    }

    #[test]
    fn durations_render_as_elapsed_time() {
        assert_eq!(format_cell(&DataType::Duration(1.5)), "36:00:00");
    }

    #[test]
    fn iso_variants_pass_through() {
        assert_eq!(
            format_cell(&DataType::DateTimeIso("2024-02-29T08:15:00".into())),
            "2024-02-29T08:15:00"
        );
        assert_eq!(format_cell(&DataType::DurationIso("PT1H".into())), "PT1H");
    }
}
