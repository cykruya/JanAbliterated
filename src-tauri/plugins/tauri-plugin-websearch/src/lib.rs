//! The `web_search` and `web_fetch` tools.
//!
//! There is one search engine: the one the user described in Settings (see
//! [`SearchConfig`]). The presets offered there only prefill that description, so
//! nothing in this crate knows any engine by name. Pages are read directly.

#[cfg(feature = "tauri")]
mod commands;
mod config;
mod engine;
mod page;
mod parse;

pub use config::{set_resolver, ProxyConfig, ResponseFormat, SearchConfig, WebAccess};
pub use engine::{clamp_count, fetch, search, FETCH_MAX_CHARS};

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SearchResult {
    pub title: String,
    pub url: String,
    pub snippet: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct FetchedPage {
    pub url: String,
    pub title: String,
    pub content: String,
    pub truncated: bool,
}

/// Initializes the web search plugin.
#[cfg(feature = "tauri")]
pub fn init<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("websearch")
        .invoke_handler(tauri::generate_handler![
            commands::web_search,
            commands::web_fetch
        ])
        .build()
}
