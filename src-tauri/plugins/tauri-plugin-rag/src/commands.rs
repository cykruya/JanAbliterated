use crate::{parser, RagError};
use std::panic::{catch_unwind, AssertUnwindSafe};

#[tauri::command]
pub async fn parse_document<R: tauri::Runtime>(
    _app: tauri::AppHandle<R>,
    file_path: String,
    file_type: String,
    convert_line_endings: Option<bool>,
    pdf_characters: Option<usize>,
) -> Result<String, RagError> {
    log::info!("Parsing document: {} (type: {})", file_path, file_type);
    let convert = convert_line_endings.unwrap_or(false);
    let reading = parser::Reading {
        convert_line_endings: convert,
        pdf_characters: pdf_characters.unwrap_or(parser::PDF_CHARACTERS),
    };
    let res = catch_unwind(AssertUnwindSafe(|| {
        parser::parse_document(&file_path, &file_type, reading)
    }));
    match res {
        // Its name may say something else than what is in it.
        Ok(Err(_)) if parser::is_text_file(&file_path).unwrap_or(false) => {
            parser::parse_text(&file_path, convert)
        }
        Ok(result) => result,
        Err(payload) => {
            let reason = if let Some(s) = payload.downcast_ref::<&str>() {
                *s
            } else if let Some(s) = payload.downcast_ref::<String>() {
                s.as_str()
            } else {
                "unknown panic"
            };
            log::error!("Document parsing panicked: {}", reason);
            Err(RagError::ParseError(format!(
                "Document parsing failed unexpectedly: {}",
                reason
            )))
        }
    }
}

/// Whether the file is text in UTF-8 or UTF-16LE, told by its content.
#[tauri::command]
pub async fn is_text_file(file_path: String) -> Result<bool, RagError> {
    parser::is_text_file(&file_path)
}
