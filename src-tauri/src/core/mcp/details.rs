//! What MCP servers say of themselves, and what Settings shows of one: that, its tools, and
//! the page it is set up with, if it has one.
//!
//! A server that has such a page is a website as well, and says where that is with
//! `"experimental": { "jan/settings": { "url": "http://127.0.0.1:1234/key/" } }` in its
//! capabilities. Any server can: nothing here or in the web app goes by a server's name.
//! The page and its server talk as any website does, without the app. If the server wants
//! the app to keep what has been changed, it says so with [`SETTINGS_CHANGED`]; see
//! `McpSettingsPage.tsx` for both.

use std::collections::{BTreeMap, HashMap};
use std::time::{Duration, Instant};

use rmcp::model::{ClientRequest, CustomRequest, ProtocolVersion};
use rmcp::service::{Peer, ServiceError};
use rmcp::RoleClient;
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager, Runtime, State, Url};
use tokio::sync::Mutex;
use tokio::time::{sleep, timeout};

use super::helpers::connect_mcp_server;
use super::models::ToolWithServer;
use crate::core::state::{AppState, RunningMcpService};

/// The capability of a server that has a page for its settings.
const SETTINGS: &str = "jan/settings";

/// What a server says if its settings are to be kept: `env` or `headers`, with the values
/// that have changed, and `null` for those that are gone.
pub const SETTINGS_CHANGED: &str = "jan/settings-changed";

/// What a server is asked with to say so: see [`subscribe_to_settings`].
const SETTINGS_LISTEN: &str = "jan/settings-listen";

/// Servers that are off, but run for as long as their settings are open.
#[derive(Default)]
pub struct OpenSettings(Mutex<HashMap<String, RunningMcpService>>);

/// The name such a server has its process under, so that it is not taken for the server
/// itself if that is turned on meanwhile.
fn id_of(name: &str) -> String {
    format!("{name} (settings)")
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerDetails {
    /// What it tells the model in general, or `""`.
    pub instructions: String,
    pub tools: Vec<ToolWithServer>,
    /// The address of the settings page.
    pub settings_page: Option<String>,
}

/// Asks the server `name` for its tools and settings page. One that is not running is
/// started for that, as `config` says, and runs until [`close_mcp_server_settings`].
#[tauri::command]
pub async fn describe_mcp_server<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    open: State<'_, OpenSettings>,
    name: String,
    config: Value,
) -> Result<McpServerDetails, String> {
    let running = state.mcp_servers.lock().await.get(&name).map(|service| service.peer().clone());
    let limit = state.mcp_settings.lock().await.list_tools_timeout_duration();
    let peer = match running {
        Some(peer) => peer,
        None => {
            let mut open = open.0.lock().await;
            if !open.contains_key(&name) {
                let service = connect_mcp_server(&app, &id_of(&name), &name, &config).await?;
                open.insert(name.clone(), service);
            }
            open[&name].peer().clone()
        }
    };
    let instructions = instructions_of(&peer);
    let offers = peer.peer_info().map(|info| info.capabilities.clone()).unwrap_or_default();
    let tools = match offers.tools {
        Some(_) => list_tools(&peer, limit).await?,
        None => Vec::new(),
    };
    let page = offers.experimental.as_ref().and_then(|all| all.get(SETTINGS)).and_then(|page| {
        let own = config.get("url").and_then(Value::as_str);
        settings_page(page.get("url")?.as_str()?, own)
    });
    Ok(McpServerDetails {
        instructions,
        tools: tools.into_iter().map(|tool| ToolWithServer::new(tool, &name)).collect(),
        settings_page: page.map(String::from),
    })
}

fn instructions_of(peer: &Peer<RoleClient>) -> String {
    let said = peer.peer_info().and_then(|info| info.instructions.clone());
    said.unwrap_or_default().trim().to_string()
}

/// What the servers have said last. As with their tools, one that has lost its connection
/// still counts, so that what the model reads stays the same.
#[derive(Default)]
pub struct LastInstructions(Mutex<BTreeMap<String, String>>);

/// What each server that is turned on tells the model in general, by its name.
#[tauri::command]
pub async fn get_server_instructions(
    state: State<'_, AppState>,
    last: State<'_, LastInstructions>,
) -> Result<BTreeMap<String, String>, String> {
    let mut last = last.0.lock().await;
    let active = state.mcp_active_servers.lock().await;
    last.retain(|name, _| active.contains_key(name));
    for (name, service) in state.mcp_servers.lock().await.iter() {
        if active.contains_key(name) {
            last.insert(name.clone(), instructions_of(service.peer()));
        }
    }
    Ok(last.clone())
}

/// Has a server tell what is to be kept of its settings, if it needs to be asked for that:
/// with the protocol of July 2026, it may only send what a client has subscribed to. The
/// subscription of the protocol itself has no place for anything else, and the libraries for
/// servers send nothing else on it. So this is one of our own, which works in the same way: a
/// request that stays open. What the server sends before it answers comes as from any other,
/// to `JanClientHandler`. It gets what it has said of its page, as there are no sessions by
/// which it could tell whose settings these are.
pub(super) fn subscribe_to_settings<R: Runtime>(app: AppHandle<R>, name: String, peer: Peer<RoleClient>) {
    let Some(info) = peer.peer_info() else { return };
    let experimental = info.capabilities.experimental.as_ref();
    let Some(page) = experimental.and_then(|all| all.get(SETTINGS)).cloned() else { return };
    if info.protocol_version < ProtocolVersion::V_2026_07_28 {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let mut failures = 0;
        loop {
            let began = Instant::now();
            let request = CustomRequest::new(SETTINGS_LISTEN, Some(Value::Object(page.clone())));
            let ended = peer.send_request(ClientRequest::CustomRequest(request)).await;
            if peer.is_transport_closed() {
                return;
            }
            if let Err(ServiceError::McpError(e)) = &ended {
                log::info!("MCP server {name} keeps its settings itself: {e}");
                return;
            }
            // It may have been started anew, or something in between does not like to wait.
            let settings = app.state::<AppState>().mcp_settings.lock().await.clone();
            if began.elapsed() > Duration::from_millis(settings.max_restart_delay_ms) {
                failures = 0;
            }
            let wait = settings.restart_delay(failures);
            failures += 1;
            log::debug!("MCP server {name} has ended the subscription to its settings");
            // Not without any wait, whatever the user has set: it may end at once every time.
            sleep(wait.max(Duration::from_secs(1))).await;
        }
    });
}

/// The settings have changed: `configs` has those of all servers, by their names. What runs
/// finds its headers in the next request, and what Jan has to start again gets its new
/// environment. The server itself already knows, or gets to know once it is started again.
pub async fn use_configs<R: Runtime>(app: &AppHandle<R>, configs: &Value) {
    let headers_of = |name| configs.get(name)?.get("headers")?.as_object();
    let state = app.state::<AppState>();
    for (name, config) in state.mcp_active_servers.lock().await.iter_mut() {
        if let Some(now) = configs.get(name) {
            config.clone_from(now);
        }
    }
    let running = state.mcp_servers.lock().await;
    let open = app.state::<OpenSettings>();
    let open = open.0.lock().await;
    for (name, service) in running.iter().chain(open.iter()) {
        if configs.get(name).is_some() {
            let headers = &service.service().headers;
            headers.set(headers_of(name).unwrap_or(&serde_json::Map::new()));
        }
    }
}

/// The settings are closed: ends a server that runs for them alone.
#[tauri::command]
pub async fn close_mcp_server_settings(
    state: State<'_, AppState>,
    open: State<'_, OpenSettings>,
    name: String,
) -> Result<(), String> {
    let service = open.0.lock().await.remove(&name);
    if let Some(service) = service {
        let _ = service.cancel().await;
        state.mcp_server_pids.lock().await.remove(&id_of(&name));
    }
    Ok(())
}

async fn list_tools(peer: &Peer<RoleClient>, limit: Duration) -> Result<Vec<rmcp::model::Tool>, String> {
    timeout(limit, peer.list_all_tools())
        .await
        .map_err(|_| "The server did not list its tools in time".to_string())?
        .map_err(|e| e.to_string())
}

/// The address of the page. That of a server on the network, whose own address is `own`,
/// may be relative to it: the server need not know under which name it is reached.
fn settings_page(url: &str, own: Option<&str>) -> Option<Url> {
    let own = own.and_then(|own| Url::parse(own).ok());
    let page = Url::options().base_url(own.as_ref()).parse(url).ok()?;
    matches!(page.scheme(), "http" | "https").then_some(page)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_page_is_where_the_server_says() {
        let page = |url, own| settings_page(url, own).map(String::from);
        let here = "http://127.0.0.1:1234/key/";
        assert_eq!(page(here, None).as_deref(), Some(here));
        assert_eq!(page(here, Some("https://nas.lan/mcp")).as_deref(), Some(here));
        let there = page("/settings?a=b", Some("https://nas.lan:8443/mcp"));
        assert_eq!(there.as_deref(), Some("https://nas.lan:8443/settings?a=b"));
        for bad in ["/settings", "", "file:///C:/x.html", "javascript:alert(1)", "data:text/html,x"] {
            assert_eq!(page(bad, None), None, "{bad}");
        }
    }
}
