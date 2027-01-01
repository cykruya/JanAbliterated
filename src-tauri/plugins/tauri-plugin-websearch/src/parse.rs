//! Turns a search response into [`SearchResult`]s, as the configuration says.

use crate::config::{ResponseFormat, SearchConfig};
use crate::SearchResult;
use base64::Engine as _;
use scraper::{ElementRef, Html, Selector};
use serde_json::Value;
use url::Url;

/// `body` is the decoded response, `base` the address it came from.
pub(crate) fn parse_results(
    config: &SearchConfig,
    body: &str,
    base: &Url,
    count: usize,
    snippet_characters: usize,
) -> Result<Vec<SearchResult>, String> {
    let most = if snippet_characters == 0 { usize::MAX } else { snippet_characters };
    let nested;
    let document = if config.payload.trim().is_empty() {
        body
    } else {
        nested = extract_payload(body, config.payload.trim())?;
        &nested
    };
    let rows = match config.format {
        ResponseFormat::Json => json_rows(config, document)?,
        ResponseFormat::Html => html_rows(config, document)?,
        ResponseFormat::Xml => xml_rows(config, document)?,
        ResponseFormat::Regex => regex_rows(config, document)?,
    };
    let (_, param) = split_param(&config.link);
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            Some(SearchResult {
                url: resolve_link(&row.link, param, base)?,
                title: squash(&row.title),
                snippet: clip(&squash(&row.snippet), most),
                published_at: Some(squash(&row.date)).filter(|d| !d.is_empty()),
            })
        })
        .take(count)
        .collect())
}

/// Located text of one result, before clean-up.
struct Row {
    title: String,
    link: String,
    snippet: String,
    date: String,
}

impl Row {
    fn locate(config: &SearchConfig, get: impl Fn(&str) -> Option<String>) -> Self {
        let first = |locator: &str| {
            locator
                .split("||")
                .map(str::trim)
                .filter(|one| !one.is_empty())
                .find_map(|one| get(one).filter(|text| !text.trim().is_empty()))
                .unwrap_or_default()
        };
        Self {
            title: first(&config.title),
            link: first(split_param(&config.link).0),
            snippet: first(&config.snippet),
            date: first(&config.date),
        }
    }
}

/// `a.result@href?uddg` -> (`a.result@href`, Some(`uddg`)).
fn split_param(link: &str) -> (&str, Option<&str>) {
    match link.rsplit_once('?') {
        Some((locator, param))
            if !param.is_empty()
                && param
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "_-.".contains(c)) =>
        {
            (locator, Some(param))
        }
        _ => (link, None),
    }
}

/// `h2 a@href` -> (`h2 a`, Some(`href`)). An `@` inside `[...]` is the
/// selector's own.
fn split_attribute(locator: &str) -> (&str, Option<&str>) {
    match locator.rsplit_once('@') {
        Some((element, attribute)) if !attribute.contains([']', '"', '\'']) => {
            (element.trim(), Some(attribute.trim()))
        }
        _ => (locator, None),
    }
}

fn resolve_link(link: &str, param: Option<&str>, base: &Url) -> Option<String> {
    let link = link.trim();
    if link.is_empty() {
        return None;
    }
    let url = base.join(link).ok()?;
    let target = param
        .and_then(|name| {
            let (_, value) = url.query_pairs().find(|(key, _)| key == name)?;
            Url::parse(&value).ok()
        })
        .unwrap_or(url);
    matches!(target.scheme(), "http" | "https").then(|| target.to_string())
}

// --- JSON -------------------------------------------------------------------

/// Reads JSON, also when it arrives as a server-sent event stream: the last
/// event carrying JSON is the answer, earlier ones report progress.
fn parse_json(text: &str) -> Result<Value, String> {
    let text = text.trim().trim_start_matches('\u{feff}');
    match serde_json::from_str(text) {
        Ok(value) => Ok(value),
        Err(error) => text
            .lines()
            .filter_map(|line| line.strip_prefix("data:"))
            .filter_map(|data| serde_json::from_str(data.trim()).ok())
            .next_back()
            .ok_or_else(|| {
                // It may be a sentence that says what is wrong.
                let begin = clip(&squash(text), 300);
                format!("The search response is not valid JSON ({error}). It starts with: {begin}")
            }),
    }
}

fn json_at<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    path.split('.')
        .filter(|key| !key.is_empty())
        .try_fold(value, |value, key| match value {
            Value::Array(items) => items.get(key.parse::<usize>().ok()?),
            _ => value.get(key),
        })
}

fn json_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Array(items) => Some(
            items
                .iter()
                .filter_map(json_text)
                .collect::<Vec<_>>()
                .join(" "),
        ),
        _ => None,
    }
}

fn extract_payload(body: &str, path: &str) -> Result<String, String> {
    let envelope = parse_json(body)?;
    let text = json_at(&envelope, path)
        .and_then(Value::as_str)
        .ok_or_else(|| missing(&format!("payload '{path}'"), body))?;
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok());
    Ok(decoded.unwrap_or_else(|| text.to_string()))
}

fn json_rows(config: &SearchConfig, document: &str) -> Result<Vec<Row>, String> {
    let value = parse_json(document)?;
    let path = config.results.trim();
    let Some(items) = json_at(&value, path).and_then(Value::as_array) else {
        // An engine may leave the list out when nothing matched, but it may also
        // have answered with an error in the same way, so say what it was.
        return Err(missing(&format!("list '{path}'"), document));
    };
    Ok(items
        .iter()
        .map(|item| {
            Row::locate(config, |locator| {
                json_at(item, locator)
                    .and_then(json_text)
                    .map(|text| html_to_plain(&text))
            })
        })
        .collect())
}

/// Engines mark matched words with tags and escape entities, in JSON too.
fn html_to_plain(text: &str) -> String {
    if text.contains(['<', '&']) {
        Html::parse_fragment(text).root_element().text().collect()
    } else {
        text.to_string()
    }
}

// --- HTML -------------------------------------------------------------------

fn selector(css: &str) -> Result<Selector, String> {
    Selector::parse(css).map_err(|e| format!("Invalid CSS selector '{css}': {e}"))
}

fn html_rows(config: &SearchConfig, document: &str) -> Result<Vec<Row>, String> {
    let results = selector(config.results.trim())?;
    let page = Html::parse_document(document);
    let rows: Vec<Row> = page
        .select(&results)
        .map(|item| Row::locate(config, |locator| html_field(item, locator)))
        .collect();
    if rows.is_empty() && page.select(&selector("title")?).next().is_none() {
        return Err(missing(
            &format!("element '{}'", config.results.trim()),
            document,
        ));
    }
    Ok(rows)
}

fn html_field(item: ElementRef, locator: &str) -> Option<String> {
    let (css, attribute) = split_attribute(locator);
    let element = if css.is_empty() {
        item
    } else {
        item.select(&Selector::parse(css).ok()?).next()?
    };
    match attribute {
        Some(name) => element.attr(name).map(str::to_string),
        None => Some(element.text().collect()),
    }
}

// --- XML --------------------------------------------------------------------

fn xml_rows(config: &SearchConfig, document: &str) -> Result<Vec<Row>, String> {
    let options = roxmltree::ParsingOptions {
        allow_dtd: true,
        ..Default::default()
    };
    let tree = roxmltree::Document::parse_with_options(
        document.trim_start_matches('\u{feff}').trim_start(),
        options,
    )
    .map_err(|e| format!("The search response is not valid XML: {e}"))?;
    let name = config.results.trim();
    let rows: Vec<Row> = tree
        .descendants()
        .filter(|node| node.has_tag_name_ignoring_namespace(name))
        .map(|item| {
            Row::locate(config, |locator| {
                let (element, attribute) = split_attribute(locator);
                let node = item.descendants().find(|node| {
                    element.is_empty() || node.has_tag_name_ignoring_namespace(element)
                })?;
                match attribute {
                    Some(attribute) => node.attribute(attribute).map(str::to_string),
                    None => {
                        let text: String = node
                            .descendants()
                            .filter(|n| n.is_text())
                            .filter_map(|n| n.text())
                            .collect();
                        Some(html_to_plain(&text))
                    }
                }
            })
        })
        .collect();
    if rows.is_empty() {
        if let Some(error) = tree
            .descendants()
            .find(|n| n.has_tag_name_ignoring_namespace("error"))
        {
            return Err(format!(
                "The search engine answered: {}",
                error.text().unwrap_or("error")
            ));
        }
    }
    Ok(rows)
}

trait NodeExt {
    fn has_tag_name_ignoring_namespace(&self, name: &str) -> bool;
}

impl NodeExt for roxmltree::Node<'_, '_> {
    fn has_tag_name_ignoring_namespace(&self, name: &str) -> bool {
        self.is_element() && self.tag_name().name().eq_ignore_ascii_case(name)
    }
}

// --- Regular expression -----------------------------------------------------

fn regex_rows(config: &SearchConfig, document: &str) -> Result<Vec<Row>, String> {
    let pattern = regex::Regex::new(config.results.trim())
        .map_err(|e| format!("Invalid regular expression: {e}"))?;
    let rows: Vec<Row> = pattern
        .captures_iter(document)
        .map(|captures| {
            Row::locate(config, |group| {
                let found = match group.parse::<usize>() {
                    Ok(index) => captures.get(index),
                    Err(_) => captures.name(group),
                };
                found.map(|text| html_to_plain(text.as_str()))
            })
        })
        .collect();
    if rows.is_empty() && !document.trim().is_empty() {
        // It may say that there is nothing, or what is wrong.
        return Err(missing("match of the regular expression", document));
    }
    Ok(rows)
}

// --- Text -------------------------------------------------------------------

fn missing(what: &str, document: &str) -> String {
    format!(
        "The search response has no {what}. It starts with: {}",
        clip(&squash(document), 300)
    )
}

fn squash(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn clip(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}
