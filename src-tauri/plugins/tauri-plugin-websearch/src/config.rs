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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebAccess {
    pub search: SearchConfig,
    pub proxy: Option<ProxyConfig>,
    /// For a search, or for a page. With 0, there is no limit.
    pub timeout_seconds: u64,
}

impl Default for WebAccess {
    fn default() -> Self {
        Self { search: SearchConfig::default(), proxy: None, timeout_seconds: 30 }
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
