//! What the web tools need from the user's settings: the search engine described
//! in Settings > Web Search, its API key, and the proxy.

use crate::core::server::provider_secrets::load_provider_keys;
use serde::Deserialize;
use tauri_plugin_websearch::{ProxyConfig, SearchConfig, WebAccess};

/// Names shared with the web app (`constants/localStorage.ts`,
/// `hooks/useWebSearchConfig.ts`).
const SEARCH_SETTING: &str = "setting-web-search";
const PROXY_SETTING: &str = "setting-proxy-config";
const API_KEY_SECRET: &str = "web-search-api-key";

/// How a web app store is persisted.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Persisted<T> {
    state: T,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct SearchState {
    engine: SearchConfig,
    timeout_seconds: u64,
}

impl Default for SearchState {
    fn default() -> Self {
        let WebAccess { search: engine, timeout_seconds, .. } = WebAccess::default();
        Self { engine, timeout_seconds }
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ProxyState {
    proxy_enabled: bool,
    proxy_url: String,
    proxy_username: String,
    proxy_password: String,
    #[serde(rename = "proxyIgnoreSSL")]
    proxy_ignore_ssl: bool,
    no_proxy: String,
}

/// Lets the web tools read the settings, in the app and in the CLI.
pub fn install() {
    tauri_plugin_websearch::set_resolver(std::sync::Arc::new(|| {
        let mut access = from_settings(setting);
        // Only when it goes somewhere: reading it can prompt for the keyring.
        if !access.search.url.trim().is_empty() {
            access.search.api_key = load_provider_keys(API_KEY_SECRET)
                .into_iter()
                .next()
                .unwrap_or_default();
        }
        access
    }));
}

/// The app holds the settings file in memory; the CLI has only the file.
#[cfg(not(feature = "cli"))]
pub(super) fn setting(key: &str) -> Option<String> {
    super::settings_store::settings_get(key.to_string())
}

#[cfg(feature = "cli")]
pub(super) fn setting(key: &str) -> Option<String> {
    let path =
        super::commands::resolve_jan_data_folder().join(super::constants::CONFIGURATION_FILE_NAME);
    let body = std::fs::read_to_string(path).ok()?;
    let mut settings: std::collections::HashMap<String, serde_json::Value> =
        serde_json::from_str(&body).ok()?;
    match settings.remove(key)? {
        serde_json::Value::String(blob) => Some(blob),
        _ => None,
    }
}

fn from_settings(read: impl Fn(&str) -> Option<String>) -> WebAccess {
    let search: SearchState = parse(read(SEARCH_SETTING));
    let proxy: ProxyState = parse(read(PROXY_SETTING));
    let use_proxy = proxy.proxy_enabled && !proxy.proxy_url.trim().is_empty();
    WebAccess {
        search: search.engine,
        timeout_seconds: search.timeout_seconds,
        proxy: use_proxy.then(|| ProxyConfig {
            url: proxy.proxy_url,
            username: proxy.proxy_username,
            password: proxy.proxy_password,
            bypass: proxy
                .no_proxy
                .split(',')
                .map(|h| h.trim().to_string())
                .collect(),
            ignore_ssl: proxy.proxy_ignore_ssl,
        }),
    }
}

fn parse<T: Default + for<'de> Deserialize<'de>>(blob: Option<String>) -> T {
    let Some(blob) = blob else {
        return T::default();
    };
    match serde_json::from_str::<Persisted<T>>(&blob) {
        Ok(persisted) => persisted.state,
        Err(e) => {
            log::warn!("Ignoring unreadable web settings: {e}");
            T::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_the_web_app_stores() {
        let access = from_settings(|key| {
            Some(match key {
                SEARCH_SETTING => r#"{"state":{"webSearchEnabled":true,"engine":{"url":"http://localhost:8090/?q=$(QUERY)","method":"GET","format":"xml","results":"item","link":"link"},"timeoutSeconds":90},"version":0}"#.into(),
                _ => r#"{"state":{"proxyEnabled":true,"proxyUrl":"http://proxy:3128","proxyIgnoreSSL":true,"noProxy":"localhost, .local","verifyHostSSL":true},"version":0}"#.to_string(),
            })
        });
        assert_eq!(access.search.url, "http://localhost:8090/?q=$(QUERY)");
        assert_eq!(access.timeout_seconds, 90);
        assert_eq!(
            access.search.format,
            tauri_plugin_websearch::ResponseFormat::Xml
        );
        let proxy = access.proxy.unwrap();
        assert_eq!(proxy.bypass, ["localhost", ".local"]);
        assert!(proxy.ignore_ssl);
    }

    #[test]
    fn nothing_is_set_up_by_default() {
        assert_eq!(from_settings(|_| None), WebAccess::default());
        assert_eq!(from_settings(|_| Some("{".into())), WebAccess::default());
        // Stored by a release that chose among built-in engines.
        let old = r#"{"state":{"webSearchEnabled":true,"searchProvider":"exa","endpoints":{}},"version":0}"#;
        assert_eq!(from_settings(|_| Some(old.into())), WebAccess::default());
    }

    #[test]
    fn a_disabled_proxy_is_not_used() {
        let off = r#"{"state":{"proxyEnabled":false,"proxyUrl":"http://proxy:3128"}}"#;
        assert_eq!(from_settings(|_| Some(off.into())).proxy, None);
    }
}
