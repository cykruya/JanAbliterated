fn main() {
    tauri_plugin::Builder::new(&[
        "parse_document",
        "is_text_file",
    ])
    .build();
}

