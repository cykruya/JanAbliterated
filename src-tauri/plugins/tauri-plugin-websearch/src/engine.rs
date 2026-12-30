//! Sends the configured search request and reads pages.

use crate::config::{ProxyConfig, SearchConfig, WebAccess};
use crate::{page, parse, FetchedPage, SearchResult};
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use regex::{Captures, Regex};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE, USER_AGENT};
use std::sync::LazyLock;
use std::time::Duration;
use url::Url;

pub const FETCH_MAX_CHARS: usize = 40_000;
const SEARCH_DEFAULT_COUNT: u32 = 5;
const SEARCH_MAX_COUNT: u32 = 20;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Far above any page worth reading, low enough not to exhaust memory.
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

/// Many sites turn away clients that do not look like a browser. The user can
/// override it with a `User-Agent` line in the search headers.
const DEFAULT_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
     (KHTML, like Gecko) Chrome/96.0.4664.110 Safari/537.36";

pub fn clamp_count(requested: Option<u64>) -> u32 {
    match requested {
        Some(0) | None => SEARCH_DEFAULT_COUNT,
        Some(n) => n.min(SEARCH_MAX_COUNT.into()) as u32,
    }
}

/// Searches with the engine the user set up.
pub async fn search(query: &str, count: u32) -> Result<Vec<SearchResult>, String> {
    let WebAccess { search, proxy } = crate::config::current();
    search_with(&search, proxy.as_ref(), query, count).await
}

/// Reads a page directly from its site.
pub async fn fetch(url: &str) -> Result<FetchedPage, String> {
    let WebAccess { proxy, .. } = crate::config::current();
    let client = http_client(proxy.as_ref())?;
    let url = Url::parse(url).map_err(|e| format!("Invalid URL '{url}': {e}"))?;
    let response = send(client.get(url).header(USER_AGENT, DEFAULT_USER_AGENT)).await?;
    let kind = response.content_type.to_ascii_lowercase();
    let html =
        kind.contains("html") || (kind.is_empty() && response.text.trim_start().starts_with('<'));
    let is_text = html
        || kind.is_empty()
        || kind.starts_with("text/")
        || ["json", "xml", "javascript"]
            .iter()
            .any(|t| kind.contains(t));
    if !is_text {
        return Err(format!("{} is not a readable page ({kind}).", response.url));
    }
    let (title, content) = if html {
        page::readable(&response.text)
    } else {
        (String::new(), response.text)
    };
    let truncated = content.chars().nth(FETCH_MAX_CHARS).is_some();
    Ok(FetchedPage {
        url: response.url.to_string(),
        title,
        content: parse::clip(&content, FETCH_MAX_CHARS),
        truncated,
    })
}

async fn search_with(
    config: &SearchConfig,
    proxy: Option<&ProxyConfig>,
    query: &str,
    count: u32,
) -> Result<Vec<SearchResult>, String> {
    if config.url.trim().is_empty() {
        return Err("No search engine is set up. Add one in Settings > Web Search.".to_string());
    }
    let request = build_request(&http_client(proxy)?, config, query, count)?;
    let response = send(request).await?;
    parse::parse_results(config, &response.text, &response.url, count as usize)
}

// --- Request ----------------------------------------------------------------

const UNRESERVED: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

fn percent(text: &str) -> String {
    utf8_percent_encode(text, UNRESERVED).to_string()
}

/// For use between the quotes of a JSON string.
fn json_escape(text: &str) -> String {
    let quoted = serde_json::Value::from(text).to_string();
    quoted[1..quoted.len() - 1].to_string()
}

/// The macros of a request, written as everywhere in Jan (`tauri-plugin-agent-tools`,
/// `macros.rs`). `%24(` stands for a `$(` that is not to be one.
static MACRO: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)%24\(|\$\((query|count|apikey)\)").unwrap());

fn uses_key(text: &str) -> bool {
    let is_key = |found: Captures| found.get(1).is_some_and(|m| m.as_str().eq_ignore_ascii_case("apikey"));
    MACRO.captures_iter(text).any(is_key)
}

fn fill(
    template: &str,
    escape: impl Fn(&str) -> String,
    config: &SearchConfig,
    query: &str,
    count: u32,
) -> String {
    let value = |found: &Captures| match found.get(1).map(|name| name.as_str().to_ascii_lowercase()) {
        None => "$(".to_string(),
        Some(name) if name == "query" => escape(query),
        Some(name) if name == "count" => count.to_string(),
        Some(_) => escape(config.api_key.trim()),
    };
    MACRO.replace_all(template, value).into_owned()
}

fn build_request(
    client: &reqwest::Client,
    config: &SearchConfig,
    query: &str,
    count: u32,
) -> Result<reqwest::RequestBuilder, String> {
    let url = fill(config.url.trim(), percent, config, query, count);
    let url = Url::parse(&url)
        .ok()
        .filter(|url| matches!(url.scheme(), "http" | "https"))
        .ok_or("The search URL must be a full http(s) address.")?;

    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, HeaderValue::from_static(DEFAULT_USER_AGENT));
    for line in config
        .headers
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
    {
        if config.api_key.trim().is_empty() && uses_key(line) {
            continue;
        }
        let (name, value) = line
            .split_once(':')
            .ok_or_else(|| format!("Invalid header line '{line}', expected 'Name: value'."))?;
        let value = fill(value.trim(), str::to_string, config, query, count);
        headers.insert(
            HeaderName::from_bytes(name.trim().as_bytes())
                .map_err(|_| format!("Invalid header name '{}'.", name.trim()))?,
            HeaderValue::from_str(&value)
                .map_err(|_| format!("Invalid value for header '{}'.", name.trim()))?,
        );
    }

    if !config.method.trim().eq_ignore_ascii_case("post") {
        return Ok(client.get(url).headers(headers));
    }
    let template = config.body.trim();
    if !headers.contains_key(CONTENT_TYPE) {
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static(if template.starts_with(['{', '[']) {
                "application/json"
            } else {
                "application/x-www-form-urlencoded"
            }),
        );
    }
    let json = headers[CONTENT_TYPE]
        .to_str()
        .is_ok_and(|kind| kind.contains("json"));
    let body = fill(
        template,
        if json { json_escape } else { percent },
        config,
        query,
        count,
    );
    Ok(client.post(url).headers(headers).body(body))
}

fn http_client(proxy: Option<&ProxyConfig>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .use_rustls_tls()
        .timeout(REQUEST_TIMEOUT);
    if let Some(config) = proxy {
        let mut proxy = reqwest::Proxy::all(config.url.trim())
            .map_err(|_| format!("Invalid proxy URL '{}'.", config.url))?;
        if !config.username.is_empty() {
            proxy = proxy.basic_auth(&config.username, &config.password);
        }
        let bypass: Vec<&str> = config
            .bypass
            .iter()
            .map(|host| host.trim().trim_start_matches("*."))
            .chain(["localhost", "127.0.0.1", "::1"])
            .filter(|host| !host.is_empty())
            .collect();
        proxy = proxy.no_proxy(reqwest::NoProxy::from_string(&bypass.join(",")));
        builder = builder
            .proxy(proxy)
            .danger_accept_invalid_certs(config.ignore_ssl);
    }
    builder
        .build()
        .map_err(|e| format!("Could not set up the HTTP client: {e}"))
}

// --- Response ---------------------------------------------------------------

struct Response {
    /// Where the answer came from, after redirects.
    url: Url,
    content_type: String,
    text: String,
}

async fn send(request: reqwest::RequestBuilder) -> Result<Response, String> {
    // The address may carry an API key, so it stays out of error messages.
    let failed = |e: reqwest::Error| format!("Request failed: {}", describe(&e.without_url()));
    let mut response = request.send().await.map_err(failed)?;
    let status = response.status();
    let url = response.url().clone();
    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(failed)? {
        bytes.extend_from_slice(&chunk);
        if bytes.len() > MAX_BODY_BYTES {
            return Err("The response is too large.".to_string());
        }
    }
    let text = page::decode(&bytes, &content_type);
    // Engines answer 202 with a page asking to prove one is not a robot.
    if status != reqwest::StatusCode::OK {
        let detail = if content_type.contains("html") {
            page::readable(&text).1
        } else {
            text
        };
        let host = url.host_str().unwrap_or_default();
        return Err(format!(
            "{host} answered HTTP {}: {}",
            status.as_u16(),
            parse::clip(detail.trim(), 400)
        ));
    }
    Ok(Response {
        url,
        content_type,
        text,
    })
}

/// The cause ("connection refused") sits below reqwest's own message.
fn describe(error: &reqwest::Error) -> String {
    let mut text = error.to_string();
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        text = format!("{text}: {cause}");
        source = cause.source();
    }
    text
}

#[cfg(test)]
mod tests;
