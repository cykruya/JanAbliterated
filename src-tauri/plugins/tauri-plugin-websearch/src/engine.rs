//! Sends the configured search request and reads pages.

use crate::config::{SearchConfig, WebAccess, WebLimits, DEFAULT_USER_AGENT};
use crate::{page, parse, FetchedPage, SearchResult};
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use regex::{Captures, Regex};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE, USER_AGENT};
use std::sync::LazyLock;
use std::time::Duration;
use url::Url;

/// How many results there are to be, if the model has asked for so many.
fn count_for(limits: &WebLimits, requested: Option<u64>) -> u32 {
    let most = if limits.most_results == 0 { u32::MAX } else { limits.most_results };
    match requested {
        Some(0) | None => if limits.default_results == 0 { most } else { limits.default_results.min(most) },
        Some(n) => n.min(most.into()) as u32,
    }
}

/// Searches with the engine the user set up.
pub async fn search(query: &str, count: Option<u64>) -> Result<Vec<SearchResult>, String> {
    let access = crate::config::current();
    search_with(&access, query, count_for(&access.limits, count)).await
}

/// Reads a page directly from its site.
pub async fn fetch(url: &str) -> Result<FetchedPage, String> {
    let access = crate::config::current();
    let client = http_client(&access)?;
    let url = Url::parse(url).map_err(|e| format!("Invalid URL '{url}': {e}"))?;
    let response = send(client.get(url).header(USER_AGENT, user_agent(&access)?), &access.limits).await?;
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
    Ok(FetchedPage {
        url: response.url.to_string(),
        title,
        content,
    })
}

async fn search_with(
    access: &WebAccess,
    query: &str,
    count: u32,
) -> Result<Vec<SearchResult>, String> {
    let config = &access.search;
    if config.url.trim().is_empty() {
        return Err("No search engine is set up. Add one in Settings > Web Search.".to_string());
    }
    let request = build_request(&http_client(access)?, access, query, count)?;
    let response = send(request, &access.limits).await?;
    parse::parse_results(config, &response.text, &response.url, count as usize, access.limits.snippet_characters)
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

fn user_agent(access: &WebAccess) -> Result<HeaderValue, String> {
    let given = access.user_agent.trim();
    HeaderValue::from_str(if given.is_empty() { DEFAULT_USER_AGENT } else { given })
        .map_err(|_| "Invalid name of the browser in Settings > Web Search.".to_string())
}

fn build_request(
    client: &reqwest::Client,
    access: &WebAccess,
    query: &str,
    count: u32,
) -> Result<reqwest::RequestBuilder, String> {
    let config = &access.search;
    let url = fill(config.url.trim(), percent, config, query, count);
    let url = Url::parse(&url)
        .ok()
        .filter(|url| matches!(url.scheme(), "http" | "https"))
        .ok_or("The search URL must be a full http(s) address.")?;

    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, user_agent(access)?);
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

fn http_client(access: &WebAccess) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().use_rustls_tls();
    if access.limits.timeout_seconds > 0 {
        builder = builder.timeout(Duration::from_secs(access.limits.timeout_seconds));
    }
    if let Some(config) = &access.proxy {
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

async fn send(request: reqwest::RequestBuilder, limits: &WebLimits) -> Result<Response, String> {
    let most = if limits.page_megabytes == 0 { u64::MAX } else { limits.page_megabytes.saturating_mul(1024 * 1024) };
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
        if bytes.len() as u64 > most {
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
