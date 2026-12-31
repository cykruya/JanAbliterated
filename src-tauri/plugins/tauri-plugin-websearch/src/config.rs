//! The one description of a search engine: how to ask it, and where the results
//! are in what it answers. The user fills this in by hand in Settings; a preset
//! only prefills the same fields.

use serde::Deserialize;
use std::sync::{Arc, RwLock};

/// How to read the search response. Decides what [`SearchConfig::results`] and
/// the field locators mean.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResponseFormat {
    /// Dotted paths: `results.web`, `channels.0.items`.
    #[default]
    Json,
    /// CSS selectors, optionally `selector@attribute`.
    Html,
    /// Element names, optionally `name@attribute`. Covers RSS and Atom.
    Xml,
    /// `results` is a regular expression, fields name its capture groups.
    Regex,
}

/// Request templates may hold `$(QUERY)`, `$(COUNT)` and `$(APIKEY)`. Locators may
/// list alternatives separated by `||`; the first that yields text wins.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchConfig {
    pub url: String,
    /// `GET` or `POST`.
    pub method: String,
    /// One `Name: value` per line. A line using `$(APIKEY)` is dropped while no
    /// key is set, so one configuration serves with and without.
    pub headers: String,
    pub body: String,
    pub format: ResponseFormat,
    /// JSON path of a string (plain or base64) inside the response which holds
    /// the document to read. Empty when the response is that document.
    pub payload: String,
    pub results: String,
    pub title: String,
    /// Locator of the link. `?name` at the end takes the address out of that
    /// query parameter, for engines that link through a redirect.
    pub link: String,
    pub snippet: String,
    pub date: String,
    #[serde(skip)]
    pub api_key: String,
}

/// The proxy the user set in Settings.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProxyConfig {
    pub url: String,
    pub username: String,
    pub password: String,
    /// Hosts to reach directly: `host`, `*.domain`, `.domain` or `*`.
    pub bypass: Vec<String>,
    pub ignore_ssl: bool,
}

/// How much there may be of everything. With 0, there is no limit.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WebLimits {
    /// For a search, or for a page.
    pub timeout_seconds: u64,
    /// The results of a search if the model does not say how many it wants.
    pub default_results: u32,
    pub most_results: u32,
    /// The characters of what a result says of its page.
    pub snippet_characters: usize,
    /// How long an answer may be, of a search engine or a site.
    pub page_megabytes: u64,
}

impl Default for WebLimits {
    fn default() -> Self {
        Self { timeout_seconds: 30, default_results: 5, most_results: 20, snippet_characters: 500, page_megabytes: 16 }
    }
}

/// Many sites turn away clients that do not look like a browser.
pub const DEFAULT_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
     (KHTML, like Gecko) Chrome/96.0.4664.110 Safari/537.36";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebAccess {
    pub search: SearchConfig,
    pub proxy: Option<ProxyConfig>,
    pub limits: WebLimits,
    /// What this says it is, unless the headers of the search say something else.
    pub user_agent: String,
}

impl Default for WebAccess {
    fn default() -> Self {
        Self { search: SearchConfig::default(), proxy: None, limits: WebLimits::default(), user_agent: DEFAULT_USER_AGENT.to_string() }
    }
}

type Resolver = Arc<dyn Fn() -> WebAccess + Send + Sync>;

static RESOLVER: RwLock<Option<Resolver>> = RwLock::new(None);

/// This crate owns no settings, so the app and the CLI each hand it a way to read
/// theirs. Called on every request: a change applies to the next search.
pub fn set_resolver(resolver: Resolver) {
    *RESOLVER.write().unwrap_or_else(|e| e.into_inner()) = Some(resolver);
}

pub(crate) fn current() -> WebAccess {
    let resolver = RESOLVER.read().unwrap_or_else(|e| e.into_inner()).clone();
    resolver.map(|read| read()).unwrap_or_default()
}
