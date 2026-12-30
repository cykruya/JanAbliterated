//! What Settings shows of one MCP server: its tools, and the page it brings
//! along to be set up with, if it has one.
//!
//! A server offers that page as a resource of its own, which `resources/list`
//! marks with `"_meta": { "jan/settings": true }`. Any server can: nothing here
//! or in the web app goes by a server's name. The page is shown in an iframe
//! that comes from the `mcp-ui://` scheme, with neither the network nor the app
//! within its reach; the web app hands it the server's settings and takes its
//! changes (`McpSettingsPage.tsx`). The scheme has it from [`McpPages`], because
//! an `about:srcdoc` frame would be under the app's own policy, which allows no
//! inline script.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use rmcp::model::{ReadResourceRequestParams, ResourceContents};
use rmcp::service::Peer;
use rmcp::RoleClient;
use serde::Serialize;
use serde_json::Value;
use tauri::http::{header, Response, StatusCode};
use tauri::{AppHandle, Runtime, State};
use tokio::time::timeout;

use super::helpers::connect_mcp_server;
use super::models::ToolWithServer;
use crate::core::state::AppState;

pub const PAGE_SCHEME: &str = "mcp-ui";

/// Marks the settings page among a server's resources.
const SETTINGS_META: &str = "jan/settings";

/// `sandbox` also when the page is not in the iframe that says the same.
const PAGE_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; \
    style-src 'unsafe-inline'; img-src data: blob:; font-src data:; \
    media-src data: blob:; form-action 'none'; sandbox allow-scripts allow-forms";

/// The last page of each server, by the id its address has.
#[derive(Default)]
pub struct McpPages(Mutex<HashMap<String, (String, String)>>);

impl McpPages {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, (String, String)>> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Keeps `html` for `server` and returns the path of its address.
    fn put(&self, server: &str, html: String) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        self.lock().insert(server.to_string(), (id.clone(), html));
        id
    }

    pub fn response(&self, path: &str) -> Response<Vec<u8>> {
        let id = path.trim_start_matches('/');
        let page = self
            .lock()
            .values()
            .find(|(page, _)| page == id)
            .map(|(_, html)| html.clone().into_bytes());
        let status = if page.is_some() { StatusCode::OK } else { StatusCode::NOT_FOUND };
        Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .header(header::CONTENT_SECURITY_POLICY, PAGE_CSP)
            .header(header::CACHE_CONTROL, "no-store")
            .body(page.unwrap_or_default())
            .expect("static headers")
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerDetails {
    pub tools: Vec<ToolWithServer>,
    /// The path of the settings page under [`PAGE_SCHEME`].
    pub settings_page: Option<String>,
}

/// Asks the server `name` for its tools and settings page. One that is not
/// running is started for that, as `config` says, and ended again.
#[tauri::command]
pub async fn describe_mcp_server<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    pages: State<'_, McpPages>,
    name: String,
    config: Value,
) -> Result<McpServerDetails, String> {
    let running = state.mcp_servers.lock().await.get(&name).map(|service| service.peer().clone());
    let limit = state.mcp_settings.lock().await.list_tools_timeout_duration();
    let (tools, page) = match running {
        Some(peer) => ask(&peer, limit).await?,
        None => {
            // A name of its own, so that it is not taken for the server itself
            // if that is turned on meanwhile.
            let id = format!("{name} (settings)");
            let service = connect_mcp_server(&app, &id, &name, &config).await?;
            let answer = ask(service.peer(), limit).await;
            let _ = service.cancel().await;
            state.mcp_server_pids.lock().await.remove(&id);
            answer?
        }
    };
    Ok(McpServerDetails {
        tools: tools.into_iter().map(|tool| ToolWithServer::new(tool, &name)).collect(),
        settings_page: page.map(|html| pages.put(&name, html)),
    })
}

async fn ask(
    peer: &Peer<RoleClient>,
    limit: Duration,
) -> Result<(Vec<rmcp::model::Tool>, Option<String>), String> {
    let offers = peer.peer_info().map(|info| info.capabilities.clone()).unwrap_or_default();
    let tools = match offers.tools {
        Some(_) => timeout(limit, peer.list_all_tools())
            .await
            .map_err(|_| "The server did not list its tools in time".to_string())?
            .map_err(|e| e.to_string())?,
        None => Vec::new(),
    };
    let page = match offers.resources {
        Some(_) => timeout(limit, settings_page(peer))
            .await
            .unwrap_or_else(|_| Err("no answer in time".to_string()))
            .unwrap_or_else(|e| {
                log::warn!("Could not read the settings page of an MCP server: {e}");
                None
            }),
        None => None,
    };
    Ok((tools, page))
}

async fn settings_page(peer: &Peer<RoleClient>) -> Result<Option<String>, String> {
    let resources = peer.list_all_resources().await.map_err(|e| e.to_string())?;
    let Some(page) = resources.into_iter().find(is_settings_page) else {
        return Ok(None);
    };
    let read = peer
        .read_resource(ReadResourceRequestParams::new(page.uri))
        .await
        .map_err(|e| e.to_string())?;
    read.contents
        .into_iter()
        .find_map(|content| match content {
            ResourceContents::TextResourceContents { text, .. } => Some(Some(text)),
            _ => None,
        })
        .ok_or_else(|| "it is not text".to_string())
}

fn is_settings_page(resource: &rmcp::model::Resource) -> bool {
    resource
        .meta
        .as_ref()
        .and_then(|meta| meta.get(SETTINGS_META))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_is_served_under_its_own_policy_until_there_is_a_newer_one() {
        let pages = McpPages::default();
        let first = pages.put("ssh", "<p>1</p>".into());
        let other = pages.put("other", "<p>2</p>".into());
        let response = pages.response(&format!("/{first}"));
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.body(), b"<p>1</p>");
        let policy = response.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
        // Nothing but the page itself: not the app's IPC, not the network.
        assert!(policy.starts_with("default-src 'none';"), "{policy}");
        assert!(!policy.contains("http") && !policy.contains("connect-src"), "{policy}");
        assert!(policy.contains("sandbox allow-scripts") && !policy.contains("same-origin"));

        let second = pages.put("ssh", "<p>3</p>".into());
        assert_eq!(pages.response(&format!("/{first}")).status(), StatusCode::NOT_FOUND);
        assert_eq!(pages.response(&format!("/{second}")).body(), b"<p>3</p>");
        assert_eq!(pages.response(&format!("/{other}")).body(), b"<p>2</p>");
        assert_eq!(pages.response("/").status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn only_a_marked_resource_is_the_settings_page() {
        let resource = |value: Value| serde_json::from_value(value).unwrap();
        let marked = |mark: Value| {
            resource(serde_json::json!({ "uri": "ui://x", "name": "x", "_meta": { "jan/settings": mark } }))
        };
        assert!(is_settings_page(&marked(true.into())));
        assert!(!is_settings_page(&marked(false.into())));
        assert!(!is_settings_page(&marked("true".into())));
        assert!(!is_settings_page(&resource(serde_json::json!({ "uri": "ui://x", "name": "settings" }))));
    }
}
