//! Bytes to text, and an HTML page to the text a model should read.

use encoding_rs::Encoding;
use scraper::{Html, Node};

/// Decodes a response body: by the charset the server names, the one the document
/// names, or UTF-8.
pub(crate) fn decode(bytes: &[u8], content_type: &str) -> String {
    let encoding = charset_in(content_type)
        .or_else(|| {
            let head = &bytes[..bytes.len().min(2048)];
            let head: String = head.iter().map(|&b| b as char).collect();
            charset_in(&head).or_else(|| {
                // <?xml version="1.0" encoding="gbk"?>
                let rest = head.trim_start().strip_prefix("<?xml")?;
                let rest = &rest[..rest.find("?>")?];
                label_after(rest, "encoding=")
            })
        })
        .unwrap_or(encoding_rs::UTF_8);
    encoding.decode(bytes).0.into_owned()
}

fn charset_in(text: &str) -> Option<&'static Encoding> {
    label_after(text, "charset=")
}

fn label_after(text: &str, key: &str) -> Option<&'static Encoding> {
    let lower = text.to_ascii_lowercase();
    let rest = &lower[lower.find(key)? + key.len()..];
    let label: String = rest
        .trim_start_matches(['"', '\'', ' '])
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || "-_:.".contains(*c))
        .collect();
    Encoding::for_label(label.as_bytes())
}

/// Elements that hold no readable content.
const SKIPPED: &[&str] = &[
    "script", "style", "noscript", "template", "svg", "canvas", "iframe", "object", "head", "nav",
    "footer", "aside", "form", "button", "select", "dialog",
];

/// Elements that start on a line of their own.
const BLOCKS: &[&str] = &[
    "address",
    "article",
    "blockquote",
    "br",
    "dd",
    "div",
    "dl",
    "dt",
    "figcaption",
    "figure",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hr",
    "li",
    "main",
    "ol",
    "p",
    "pre",
    "section",
    "table",
    "tr",
    "ul",
];

/// The title and readable text of a page.
pub(crate) fn readable(html: &str) -> (String, String) {
    let page = Html::parse_document(html);
    let find = |css: &str| {
        let selector = scraper::Selector::parse(css).expect("a constant selector");
        page.select(&selector).next()
    };
    let title = find("title")
        .map(|t| t.text().collect::<String>())
        .unwrap_or_default()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut content = String::new();
    // A page that marks its main content has told us what to read, unless that
    // element turns out to be a stub filled in by script.
    for css in ["main", "[role=main]", "article", "body"] {
        let Some(root) = find(css) else { continue };
        let mut text = Text::default();
        text.walk(*root);
        content = text.finish();
        if content.chars().count() >= 200 {
            break;
        }
    }
    (title, content)
}

#[derive(Default)]
struct Text {
    out: String,
    /// Whitespace owed before the next word.
    space: bool,
    newlines: usize,
    preformatted: usize,
}

impl Text {
    fn walk(&mut self, node: ego_tree::NodeRef<Node>) {
        match node.value() {
            Node::Text(text) => self.push(text),
            Node::Element(element) => {
                let name = element.name();
                if SKIPPED.contains(&name) || element.attr("hidden").is_some() {
                    return;
                }
                let block = BLOCKS.contains(&name);
                if block {
                    self.break_line(match name {
                        "br" | "li" | "tr" | "div" | "dt" | "dd" => 1,
                        _ => 2,
                    });
                }
                match name {
                    "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                        let level = name.as_bytes()[1] - b'0';
                        self.push(&"#".repeat(level.into()));
                        self.space = true;
                    }
                    "li" => {
                        self.push("-");
                        self.space = true;
                    }
                    "td" | "th" => {
                        if !self.out.is_empty() && self.newlines == 0 {
                            self.push(" | ");
                        }
                    }
                    _ => {}
                }
                self.preformatted += usize::from(name == "pre");
                for child in node.children() {
                    self.walk(child);
                }
                self.preformatted -= usize::from(name == "pre");
                if block && name != "br" {
                    self.break_line(if name == "li" || name == "tr" { 1 } else { 2 });
                }
            }
            _ => {
                for child in node.children() {
                    self.walk(child);
                }
            }
        }
    }

    fn break_line(&mut self, lines: usize) {
        if !self.out.is_empty() {
            self.newlines = self.newlines.max(lines);
        }
        self.space = false;
    }

    fn flush(&mut self) {
        if self.newlines > 0 {
            self.out.push_str(&"\n".repeat(self.newlines));
        } else if self.space && !self.out.is_empty() {
            self.out.push(' ');
        }
        self.newlines = 0;
        self.space = false;
    }

    fn push(&mut self, text: &str) {
        if self.preformatted > 0 {
            if !text.is_empty() {
                self.flush();
                self.out.push_str(text);
            }
            return;
        }
        self.space |= text.starts_with(char::is_whitespace);
        for word in text.split_whitespace() {
            self.flush();
            self.out.push_str(word);
            self.space = true;
        }
        if !text.trim().is_empty() {
            self.space = text.ends_with(char::is_whitespace);
        }
    }

    fn finish(self) -> String {
        self.out.trim().to_string()
    }
}
