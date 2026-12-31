//! Where the requests of the API server go, and how, and the tools of the MCP servers.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::Client;
use rmcp::model::{CallToolRequestParams, CallToolResult};
use serde_json::Value;
use tauri_plugin_agent_tools::tools::{calls::running_call, RUNNING_CALL_TOOL};
use tauri_plugin_llamacpp::state::LlamacppState;
use tokio::sync::Mutex;

use crate::core::openai_schema::{
    http_status_indicates_api_key_retry, normalize_openai_tool_parameters_schema,
};
use crate::core::server::converters::{is_anthropic, Anthropic, ANTHROPIC_PATH, ANTHROPIC_VERSION};
use crate::core::server::proxy::engine_upstream;
use crate::core::{
    mcp::calls::{call_tool, list_tools, Caller, Limits},
    mcp::models::McpSettings,
    state::{ProviderConfig, ProviderCustomHeader, SharedMcpServers},
};

/// Where the requests for a model go, and how: what the user has set for the provider.
#[derive(Debug, Clone)]
pub(crate) struct Upstream {
    /// To which the path is added.
    base_url: String,
    /// Each is tried until one is accepted.
    keys: Vec<String>,
    custom_headers: Vec<ProviderCustomHeader>,
    extra_fields: serde_json::Map<String, Value>,
    default_max_tokens: Option<u64>,
    /// The name of the model there.
    pub model: String,
    /// It takes Anthropic's format, and not that of OpenAI.
    pub anthropic: bool,
    /// It is the own engine, which takes both.
    pub engine: bool,
}

/// What of a client's request belongs to the connection with this server only.
const OF_THE_CONNECTION: &[&str] = &[
    "host",
    "authorization",
    "x-api-key",
    "content-length",
    "transfer-encoding",
    "content-type",
    "accept-encoding",
    "connection",
    "origin",
    "referer",
];

impl Upstream {
    /// The headers of a request: those of the client, then what the format needs, and
    /// above all what the user has set.
    fn headers(&self, client: &HeaderMap, key: Option<&str>) -> HeaderMap {
        let mut headers = client.clone();
        for name in OF_THE_CONNECTION {
            headers.remove(*name);
        }
        let mut set = |name: &str, value: &str| {
            let name = HeaderName::from_bytes(name.as_bytes());
            match (name, HeaderValue::from_str(value)) {
                (Ok(name), Ok(value)) => drop(headers.insert(name, value)),
                _ => log::warn!("A header of the provider is none that can be sent"),
            }
        };
        set("content-type", "application/json");
        // The answer may have to be read here.
        set("accept-encoding", "identity");
        if self.anthropic {
            let (name, value) = ANTHROPIC_VERSION;
            set(name, value);
        }
        match key {
            Some(key) if self.anthropic => set("x-api-key", key),
            Some(key) => set("authorization", &format!("Bearer {key}")),
            None => {}
        }
        for ProviderCustomHeader { header, value } in &self.custom_headers {
            set(header, value);
        }
        headers
    }

    /// The request for a chat with the limit the user has set, if it has none itself.
    pub fn limited(&self, mut body: Value) -> Value {
        let has_limit = ["max_tokens", "max_completion_tokens"].iter().any(|name| !body[*name].is_null());
        if let Some(limit) = self.default_max_tokens.filter(|_| !has_limit) {
            body["max_tokens"] = limit.into();
        }
        body
    }

    /// What is sent for `body`: also the fields the user has set for chats.
    fn body(&self, path: &str, body: &Value) -> String {
        let mut body = body.clone();
        let is_chat = ["/chat/completions", ANTHROPIC_PATH].contains(&path);
        if let Some(fields) = body.as_object_mut().filter(|_| is_chat) {
            for (name, value) in &self.extra_fields {
                match value {
                    Value::Null => drop(fields.remove(name)),
                    value => drop(fields.insert(name.clone(), value.clone())),
                }
            }
        }
        body.to_string()
    }

    /// Sends `body` to `path`, with the next key as long as one is not accepted.
    pub async fn send(
        &self,
        client: &Client,
        path: &str,
        body: &Value,
        headers: &HeaderMap,
    ) -> Result<reqwest::Response, String> {
        let url = format!("{}{path}", self.base_url.trim_end_matches('/'));
        let mut keys = self.keys.iter().map(|key| Some(key.as_str())).collect::<Vec<_>>();
        if keys.is_empty() {
            keys.push(None);
        }
        let last = keys.len() - 1;
        let body = self.body(path, body);
        for (i, key) in keys.into_iter().enumerate() {
            let request = client.post(&url).headers(self.headers(headers, key));
            let answer = send_with_one_retry(request.body(body.clone())).await?;
            if i == last || !http_status_indicates_api_key_retry(answer.status()) {
                return Ok(answer);
            }
            log::warn!("HTTP {} with API key {}, trying the next one", answer.status(), i + 1);
        }
        unreachable!("the last key returns")
    }

    /// Asks for a completion that comes in one piece. `body` is one of chat/completions.
    pub async fn complete(
        &self,
        client: &Client,
        body: &Value,
        headers: &HeaderMap,
    ) -> Result<Value, String> {
        let body = &self.limited(body.clone());
        let answer = match self.anthropic {
            true => {
                let body = Anthropic.convert_request(body);
                self.send(client, ANTHROPIC_PATH, &body, headers).await?
            }
            false => self.send(client, "/chat/completions", body, headers).await?,
        };
        let status = answer.status();
        let text = answer.text().await.map_err(|e| describe_request_error(&e))?;
        if !status.is_success() {
            return Err(format!("The provider answered with HTTP {status}: {text}"));
        }
        let value: Value = serde_json::from_str(&text)
            .map_err(|e| format!("The provider's answer is no JSON: {e}. It is: {text}"))?;
        Ok(if self.anthropic { Anthropic.convert_response(&value) } else { value })
    }
}

/// The provider for `model`, and the name of the model there: one that has it, or the one
/// that is named in front of it, as in `provider/model`, for a model several have. Without
/// that, it is the first of them in alphabetical order, so that it is always the same.
fn provider_for<'a>(
    model: &str,
    providers: &'a HashMap<String, ProviderConfig>,
) -> Option<(&'a ProviderConfig, String)> {
    let mut names: Vec<_> = providers.keys().collect();
    names.sort();
    let with = |model: &str| {
        let mut all = names.iter().map(|name| &providers[*name]);
        all.find(|provider| provider.models.iter().any(|m| m == model))
    };
    with(model).map(|provider| (provider, model.to_string())).or_else(|| {
        let (name, model) = model.split_once('/')?;
        Some((providers.get(name)?, model.to_string()))
    })
}

/// Where requests for `model` go: to a provider that has it, or else to the own engine,
/// which is `None` if it is not running.
pub(crate) async fn upstream_for(
    model: &str,
    providers: &Mutex<HashMap<String, ProviderConfig>>,
    engine: &LlamacppState,
) -> Option<Upstream> {
    if let Some((provider, model)) = provider_for(model, &*providers.lock().await) {
        return Some(Upstream {
            base_url: provider.base_url.clone().unwrap_or_default(),
            keys: provider.bearer_key_chain(),
            custom_headers: provider.custom_headers.clone(),
            extra_fields: provider.extra_fields.clone(),
            default_max_tokens: provider.default_max_tokens,
            model,
            anthropic: is_anthropic(provider.api_type.as_deref()),
            engine: false,
        });
    }
    let (base_url, key) = engine_upstream(engine, "").await?;
    Some(Upstream {
        base_url,
        keys: vec![key],
        custom_headers: Vec::new(),
        extra_fields: Default::default(),
        default_max_tokens: None,
        model: model.to_string(),
        anthropic: false,
        engine: true,
    })
}

/// Assistant ids are generated by the app (`jan`, or a short base36 string),
/// so anything outside `[A-Za-z0-9_-]` is not an id this app wrote. Rejecting
/// it keeps a caller-supplied id from naming a path outside `assistants/`.
pub(crate) fn is_valid_assistant_id(assistant_id: &str) -> bool {
    !assistant_id.is_empty()
        && assistant_id.len() <= 128
        && assistant_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Resolves `<data>/assistants/<id>/assistant.json`, refusing ids that are not
/// plain names and any resolved file (e.g. via a symlink) outside the
/// assistants directory. Errors never include the filesystem path.
pub(crate) fn assistant_json_path(
    jan_data_folder: &str,
    assistant_id: &str,
) -> Result<PathBuf, String> {
    if !is_valid_assistant_id(assistant_id) {
        return Err("Invalid assistant_id".to_string());
    }
    let assistants_dir = PathBuf::from(jan_data_folder).join("assistants");
    let path = assistants_dir.join(assistant_id).join("assistant.json");
    let not_found = || format!("Assistant not found: {assistant_id}");
    let root = assistants_dir.canonicalize().map_err(|_| not_found())?;
    let resolved = path.canonicalize().map_err(|_| not_found())?;
    if !resolved.starts_with(&root) {
        return Err(not_found());
    }
    Ok(resolved)
}

pub(crate) fn load_assistant_config(
    jan_data_folder: &str,
    assistant_id: &str,
) -> Result<(Option<String>, Option<String>), String> {
    let assistant_path = assistant_json_path(jan_data_folder, assistant_id)?;
    let raw = fs::read_to_string(&assistant_path).map_err(|e| {
        log::warn!("Failed to read assistant.json for {assistant_id}: {e}");
        format!("Failed to read assistant config: {assistant_id}")
    })?;

    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid assistant.json ({assistant_id}): {e}"))?;

    let instructions = parsed
        .get("instructions")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let model = parsed
        .get("model")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    Ok((instructions, model))
}

/// Puts the instructions of an assistant in the place of what the client has as such.
pub(crate) fn replace_system_prompt(messages: &mut Vec<Value>, system_prompt: &str) {
    messages.retain(|m| m["role"] != "system");
    messages.insert(0, serde_json::json!({ "role": "system", "content": system_prompt }));
}

pub(crate) fn extract_tool_calls(response: &Value) -> Vec<Value> {
    response
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|choices| choices.first())
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("tool_calls"))
        .and_then(|tc| tc.as_array())
        .map(|arr| arr.to_vec())
        .unwrap_or_default()
}

pub(crate) fn extract_choice_message(response: &Value) -> Option<&Value> {
    response
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|choices| choices.first())
        .and_then(|c| c.get("message"))
}

fn mcp_call_result_to_string(result: &CallToolResult) -> String {
    let parts: Vec<String> = result
        .content
        .iter()
        .filter_map(|c| c.as_text())
        .map(|t| t.text.clone())
        .collect();

    if result.is_error == Some(true) {
        if parts.is_empty() {
            "ERROR".to_string()
        } else {
            format!("ERROR: {}", parts.join("\n"))
        }
    } else {
        parts.join("\n")
    }
}

/// One MCP tool already rendered into the OpenAI `function` shape, paired with
/// what its server calls it.
pub(crate) type RenderedTool = (String, Value);

/// Ordering key for the advertised tool array: `(server name, tool name)`.
///
/// The tool array is part of the request *prefix*, and providers cache prefixes
/// on bytes, so its order has to be a function of configuration alone. Emission
/// used to follow `servers.iter()`, and that walks a `HashMap` whose iteration
/// order is randomized per process - so every app restart advertised the same
/// tools in a different order and paid a cold cache for an otherwise identical
/// session. Keying on the pair keeps one server's tools contiguous and stays
/// stable when the same tool name is exposed by two servers.
fn tool_sort_key<'a>(server_name: &'a str, tool_name: &'a str) -> (&'a str, &'a str) {
    (server_name, tool_name)
}

/// Last successful listing per MCP server, for the lifetime of the process.
fn last_good_listings() -> &'static std::sync::Mutex<HashMap<String, Vec<RenderedTool>>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<String, Vec<RenderedTool>>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// Resolve each server's listing attempt against the last-known-good one.
///
/// A server that fails or times out reuses its previous listing rather than
/// dropping out of the array: a transient MCP hiccup would otherwise shrink the
/// advertised tools mid-session, invalidating the cached prefix on that turn and
/// again on the turn the server comes back. A server that has never listed
/// successfully is still omitted - there is nothing to reuse.
///
/// `listings` is assumed to cover every configured server (every caller probes
/// the whole `SharedMcpServers` map and filters afterwards), so a server absent
/// from it has been removed and its cached listing is dropped. That keeps the
/// cache from growing across a long session, and means removing a server changes
/// the array exactly once, at the point of the change.
pub(crate) fn reuse_last_good_listings(
    cache: &mut HashMap<String, Vec<RenderedTool>>,
    listings: Vec<(String, Option<Vec<RenderedTool>>)>,
) -> Vec<(String, Vec<RenderedTool>)> {
    let probed: std::collections::HashSet<String> =
        listings.iter().map(|(name, _)| name.clone()).collect();
    cache.retain(|name, _| probed.contains(name));

    let mut resolved = Vec::with_capacity(listings.len());

    for (server_name, tools) in listings {
        match tools {
            Some(tools) => {
                cache.insert(server_name.clone(), tools.clone());
                resolved.push((server_name, tools));
            }
            None => match cache.get(&server_name) {
                Some(tools) => {
                    log::warn!(
                        "Reusing last known tool listing for MCP server {} ({} tools)",
                        server_name,
                        tools.len()
                    );
                    resolved.push((server_name, tools.clone()));
                }
                None => {
                    log::warn!(
                        "MCP server {} has no known tool listing; omitting it from this request",
                        server_name
                    );
                }
            },
        }
    }

    resolved
}

/// The server that has a tool, and what the server calls it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ToolOf {
    pub server: String,
    pub tool: String,
}

/// The name of a tool that another one has, too: with that of its server. The interface
/// does the same (`mcpToolNames.ts`), with what every provider takes: 64 letters, digits,
/// `_` and `-`.
fn with_server(server: &str, tool: &str) -> String {
    let server: String = server
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' })
        .take(63usize.saturating_sub(tool.chars().count()).max(1))
        .collect();
    format!("{server}_{tool}")
}

/// Flatten the per-server listings into the advertised array, ordered by
/// [`tool_sort_key`], and where a call to each of them goes. A tool is offered by its own
/// name, unless another server has one of that name, or it is one of `taken`.
pub(crate) fn assemble_tool_array(
    listings: Vec<(String, Vec<RenderedTool>)>,
    taken: &[&str],
) -> (Vec<Value>, HashMap<String, ToolOf>) {
    let mut flattened: Vec<(String, String, Value)> = listings
        .into_iter()
        .flat_map(|(server_name, tools)| {
            tools
                .into_iter()
                .map(move |(tool_name, tool)| (server_name.clone(), tool_name, tool))
        })
        .collect();

    flattened.sort_by(|(a_server, a_tool, _), (b_server, b_tool, _)| {
        tool_sort_key(a_server, a_tool).cmp(&tool_sort_key(b_server, b_tool))
    });

    let mut count: HashMap<String, usize> = HashMap::new();
    for (_, tool, _) in &flattened {
        *count.entry(tool.clone()).or_default() += 1;
    }
    let mut openai_tools = Vec::with_capacity(flattened.len());
    let mut calls_go_to = HashMap::new();
    for (server, tool, mut rendered) in flattened {
        let name = match count[&tool] == 1 && !taken.contains(&tool.as_str()) {
            true => tool.clone(),
            false => with_server(&server, &tool),
        };
        rendered["function"]["name"] = name.as_str().into();
        calls_go_to.insert(name, ToolOf { server, tool });
        openai_tools.push(rendered);
    }

    (openai_tools, calls_go_to)
}

pub(crate) async fn collect_mcp_openai_tools(
    mcp_servers: &SharedMcpServers,
    mcp_settings: &Arc<Mutex<McpSettings>>,
    taken: &[&str],
) -> Result<(Vec<Value>, HashMap<String, ToolOf>), String> {
    let timeout_duration = mcp_settings.lock().await.list_tools_timeout_duration();
    let servers: Vec<_> = mcp_servers
        .lock()
        .await
        .iter()
        .map(|(name, service)| (name.clone(), service.peer().clone()))
        .collect();

    // Probe every server concurrently so one slow/hanging server can't serialize
    // the whole collection behind its timeout (previously each server waited out
    // the full timeout before the next was contacted).
    let listings =
        futures_util::future::join_all(servers.iter().map(|(server_name, service)| async move {
            let result =
                match list_tools(server_name, service, timeout_duration).await {
                    Ok(Ok(tools)) => Some(
                        tools
                            .iter()
                            .map(|tool| {
                                // Normalize schemas before sending them to strict
                                // OpenAI-compatible providers. The `get_tools` Tauri
                                // command still returns raw schemas; the frontend
                                // normalizes those separately before provider registration.
                                let mut parameters =
                                    Value::Object((*tool.input_schema).clone());
                                normalize_openai_tool_parameters_schema(&mut parameters);
                                let description = tool
                                    .description
                                    .as_ref()
                                    .map(|d| d.to_string())
                                    .unwrap_or_default();

                                (
                                    tool.name.to_string(),
                                    serde_json::json!({
                                        "type": "function",
                                        "function": {
                                            "name": tool.name,
                                            "description": description,
                                            "parameters": parameters
                                        }
                                    }),
                                )
                            })
                            .collect::<Vec<RenderedTool>>(),
                    ),
                    Ok(Err(e)) => {
                        log::warn!("MCP server {} failed to list tools: {}", server_name, e);
                        None
                    }
                    Err(_) => {
                        log::warn!(
                            "Listing MCP tools timed out after {} seconds on server {}",
                            timeout_duration.as_secs(),
                            server_name
                        );
                        None
                    }
                };
            (server_name.clone(), result)
        }))
        .await;

    let resolved = {
        let mut cache = last_good_listings()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        reuse_last_good_listings(&mut cache, listings)
    };

    Ok(assemble_tool_array(resolved, taken))
}

pub(crate) async fn execute_mcp_tool_calls(
    tool_calls: &[Value],
    calls_go_to: &HashMap<String, ToolOf>,
    mcp_servers: &SharedMcpServers,
    mcp_settings: &Arc<Mutex<McpSettings>>,
    caller: Caller<'_>,
) -> Vec<(String, String)> {
    let limits = Limits::of(&*mcp_settings.lock().await, None);
    let mut results = Vec::with_capacity(tool_calls.len());

    for tc in tool_calls {
        let tool_call_id = tc
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let tool_name = tc
            .get("function")
            .and_then(|f| f.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let args_str = tc
            .get("function")
            .and_then(|f| f.get("arguments"))
            .and_then(|v| v.as_str())
            .unwrap_or("{}");

        let args_value: Value =
            serde_json::from_str(args_str).unwrap_or_else(|_| serde_json::json!({}));

        let args_map: serde_json::Map<String, Value> =
            if let Some(obj) = args_value.as_object() {
                obj.clone()
            } else {
                serde_json::Map::new()
            };

        let Some(ToolOf { server: server_name, tool }) = calls_go_to.get(&tool_name) else {
            if tool_name == RUNNING_CALL_TOOL {
                let args = Value::Object(args_map);
                results.push((tool_call_id, running_call(caller.thread, &args).await.text));
                continue;
            }
            results.push((
                tool_call_id,
                format!("ERROR: No MCP server registered for tool '{tool_name}'"),
            ));
            continue;
        };

        // The lock is not held during the call, which may take long.
        let peer = mcp_servers.lock().await.get(server_name).map(|service| service.peer().clone());
        let Some(service) = peer else {
            results.push((
                tool_call_id,
                format!("ERROR: MCP server '{server_name}' not found in runtime state"),
            ));
            continue;
        };

        let params = CallToolRequestParams::new(tool.clone()).with_arguments(args_map);
        let result = call_tool(server_name, &service, params, &limits, caller.clone(), |_| ()).await;
        let tool_result_string = match result {
            Ok(result) => mcp_call_result_to_string(&result),
            Err(e) => format!("ERROR: {e}"),
        };

        results.push((tool_call_id, tool_result_string));
    }

    results
}

/// Every message in an error's `source()` chain, outermost cause first.
/// `reqwest::Error` prints only its own layer -- `error sending request for url
/// (...)` -- so the reason the request never left (DNS failure, refused
/// connection, TLS mismatch, dropped socket) is one or more sources down and is
/// otherwise lost to the user. Consecutive duplicates are collapsed: hyper and
/// its io error often stringify identically.
fn error_source_chain(err: &dyn std::error::Error) -> Vec<String> {
    let mut chain = Vec::new();
    let mut cur = err.source();
    while let Some(e) = cur {
        let msg = e.to_string();
        if !msg.trim().is_empty() && chain.last() != Some(&msg) {
            chain.push(msg);
        }
        cur = e.source();
    }
    chain
}

/// True when a failed send can be retried safely: the connection died before any
/// response arrived, so nothing has been streamed to the caller and no side
/// effect on the upstream is implied. Covers a refused/failed connect and the
/// stale-keep-alive family -- hyper reports a pooled connection the peer had
/// already closed as `connection closed before message completed`, or as an
/// `ECONNRESET`/`EPIPE` io error if the RST lands while the request is going
/// out. A timeout is deliberately excluded: retrying one doubles the wait.
fn is_retryable_send_error(err: &reqwest::Error) -> bool {
    if err.is_timeout() || err.is_body() || err.is_decode() || err.is_builder() {
        return false;
    }
    err.is_connect() || chain_indicates_dropped_connection(&error_source_chain(err))
}

/// Whether an error's cause chain names a connection the peer dropped. Matched
/// on text because the io error is several opaque layers down (hyper's
/// `SendRequest` -> `connection error` -> `std::io::Error`) and its `ErrorKind`
/// is not exposed through `reqwest`.
fn chain_indicates_dropped_connection(chain: &[String]) -> bool {
    const MARKERS: &[&str] = &[
        "connection closed before message completed",
        "connection reset by peer",
        "broken pipe",
        "connection aborted",
        "unexpected eof",
    ];
    chain.iter().any(|msg| {
        let msg = msg.to_lowercase();
        MARKERS.iter().any(|m| msg.contains(m))
    })
}

/// How long to wait before the one retry of a dropped connection. Long enough
/// for a load balancer that just recycled a backend to finish, short enough that
/// the user does not read it as a hang.
const SEND_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(250);

/// Send a request, retrying it once when the connection dropped before any
/// response arrived. This is the failure a long turn invites: while tools run
/// locally no bytes flow, an idle keep-alive connection is reclaimed by the peer
/// or its load balancer, and the next turn's request is written into a socket
/// that is already gone. Retrying is safe precisely because nothing was received
/// -- see [`is_retryable_send_error`].
async fn send_with_one_retry(req: reqwest::RequestBuilder) -> Result<reqwest::Response, String> {
    // `try_clone` returns `None` only for a streaming body; every caller here
    // sends a `String`, so the retry path is always available in practice.
    let retry = req.try_clone();
    let first = match req.send().await {
        Ok(resp) => return Ok(resp),
        Err(e) => e,
    };
    let Some(retry) = retry.filter(|_| is_retryable_send_error(&first)) else {
        return Err(format!(
            "Upstream request failed: {}",
            describe_request_error(&first)
        ));
    };
    log::warn!(
        "upstream: {} -- retrying once",
        describe_request_error(&first)
    );
    tokio::time::sleep(SEND_RETRY_DELAY).await;
    retry.send().await.map_err(|e| {
        format!(
            "Upstream request failed after one retry: {} (first attempt: {})",
            describe_request_error(&e),
            describe_request_error(&first)
        )
    })
}

/// Names the proxy environment variables in force, without their values (they
/// routinely carry credentials). A proxy set in the environment is a common
/// reason a request fails for Jan and for nothing else, and it is invisible in
/// the error itself.
fn proxy_env_hint() -> Option<String> {
    const VARS: &[&str] = &[
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
        "NO_PROXY",
        "no_proxy",
    ];
    let set: Vec<&str> = VARS
        .iter()
        .copied()
        .filter(|name| {
            std::env::var_os(name).is_some_and(|v| !v.to_string_lossy().trim().is_empty())
        })
        .collect();
    (!set.is_empty()).then(|| format!("proxy env set: {}", set.join(", ")))
}

/// A failed HTTP request described well enough to act on: what stage failed, the
/// `reqwest` message, its whole cause chain, and -- for a connect or timeout
/// failure, where the environment is usually the culprit -- which proxy
/// variables are set.
pub(crate) fn describe_request_error(err: &reqwest::Error) -> String {
    let stage = if err.is_timeout() {
        "timed out"
    } else if err.is_connect() {
        "could not connect"
    } else if err.is_redirect() {
        "too many redirects"
    } else if err.is_body() || err.is_decode() {
        "response body failed"
    } else if err.is_builder() {
        "request could not be built"
    } else {
        "send failed"
    };
    let mut msg = format!("{stage}: {err}");
    let chain = error_source_chain(err);
    if !chain.is_empty() {
        msg.push_str(&format!(" (caused by: {})", chain.join(" <- ")));
    }
    if let Some(status) = err.status() {
        msg.push_str(&format!(" [HTTP {status}]"));
    }
    if err.is_connect() || err.is_timeout() {
        if let Some(hint) = proxy_env_hint() {
            msg.push_str(&format!(" [{hint}]"));
        }
    }
    msg
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn assistant_id_charset() {
        for ok in ["jan", "k3x9q2", "my_assistant-2"] {
            assert!(is_valid_assistant_id(ok), "{ok}");
        }
        for bad in [
            "",
            "..",
            "../x",
            "../../etc",
            "/abs",
            "/etc/passwd",
            "\\\\host\\share",
            "C:\\Windows",
            "a/b",
            "a.b",
            "a b",
            "jan\0",
        ] {
            assert!(!is_valid_assistant_id(bad), "{bad:?}");
        }
        assert!(!is_valid_assistant_id(&"a".repeat(129)));
    }

    #[test]
    fn load_assistant_config_rejects_paths_and_hides_data_folder() {
        let data = tempfile::tempdir().unwrap();
        let assistants = data.path().join("assistants");
        fs::create_dir_all(assistants.join("jan")).unwrap();
        fs::write(
            assistants.join("jan").join("assistant.json"),
            r#"{"instructions":"hi","model":"m"}"#,
        )
        .unwrap();
        // A readable assistant.json outside the assistants dir.
        fs::create_dir_all(data.path().join("outside")).unwrap();
        fs::write(
            data.path().join("outside").join("assistant.json"),
            r#"{"instructions":"leak"}"#,
        )
        .unwrap();
        let root = data.path().to_str().unwrap();

        assert_eq!(
            load_assistant_config(root, "jan").unwrap(),
            (Some("hi".to_string()), Some("m".to_string()))
        );

        let outside_abs = data.path().join("outside");
        for bad in [
            "../outside",
            outside_abs.to_str().unwrap(),
            "\\\\host\\share",
            "missing",
        ] {
            let err = load_assistant_config(root, bad).unwrap_err();
            assert!(!err.contains(root), "error leaks the data folder: {err}");
            assert!(!err.contains("leak"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn assistant_symlink_out_of_assistants_dir_is_refused() {
        let data = tempfile::tempdir().unwrap();
        let assistants = data.path().join("assistants");
        fs::create_dir_all(&assistants).unwrap();
        fs::create_dir_all(data.path().join("outside")).unwrap();
        fs::write(
            data.path().join("outside").join("assistant.json"),
            r#"{"instructions":"leak"}"#,
        )
        .unwrap();
        std::os::unix::fs::symlink(data.path().join("outside"), assistants.join("linked"))
            .unwrap();
        let root = data.path().to_str().unwrap();
        assert!(load_assistant_config(root, "linked").is_err());
    }

    fn rendered(tool_name: &str) -> RenderedTool {
        (
            tool_name.to_string(),
            json!({
                "type": "function",
                "function": {
                    "name": tool_name,
                    "description": format!("does {tool_name}"),
                    "parameters": { "type": "object", "properties": {} }
                }
            }),
        )
    }

    fn advertised_names(tools: &[Value]) -> Vec<String> {
        tools
            .iter()
            .map(|t| t["function"]["name"].as_str().unwrap().to_string())
            .collect()
    }

    /// A different process walks `servers.iter()` in a different order, so the
    /// cross-process assertion is made here by feeding the same configuration in
    /// two different orders - within one server too - and requiring the
    /// serialized array to come out byte-identical. In-process `HashMap`
    /// stability is never relied on.
    #[test]
    fn tool_array_is_byte_identical_whatever_order_the_servers_are_walked_in() {
        let one = vec![
            ("fs".to_string(), vec![rendered("write"), rendered("read")]),
            ("git".to_string(), vec![rendered("commit")]),
        ];
        let two = vec![
            ("git".to_string(), vec![rendered("commit")]),
            ("fs".to_string(), vec![rendered("read"), rendered("write")]),
        ];

        let (first, _) = assemble_tool_array(one, &[]);
        let (second, _) = assemble_tool_array(two, &[]);

        assert_eq!(
            serde_json::to_string(&first).unwrap(),
            serde_json::to_string(&second).unwrap()
        );
        // Sorted on (server, tool), not on listing order.
        assert_eq!(advertised_names(&first), ["read", "write", "commit"]);
    }

    fn goes_to(server: &str, tool: &str) -> ToolOf {
        ToolOf { server: server.into(), tool: tool.into() }
    }

    /// Both can be called, whatever order the servers are walked in.
    #[test]
    fn a_tool_whose_name_is_taken_is_offered_with_that_of_its_server() {
        let mut listings = vec![
            ("My files".to_string(), vec![rendered("search"), rendered("read")]),
            ("zed".to_string(), vec![rendered("search"), rendered("mine")]),
        ];
        let (tools, calls_go_to) = assemble_tool_array(listings.clone(), &["mine"]);
        assert_eq!(advertised_names(&tools), ["read", "My_files_search", "zed_mine", "zed_search"]);
        assert_eq!(calls_go_to["read"], goes_to("My files", "read"));
        assert_eq!(calls_go_to["My_files_search"], goes_to("My files", "search"));
        assert_eq!(calls_go_to["zed_search"], goes_to("zed", "search"));
        assert_eq!(calls_go_to["zed_mine"], goes_to("zed", "mine"));
        assert_eq!(calls_go_to.len(), 4);
        listings.reverse();
        assert_eq!(assemble_tool_array(listings, &["mine"]), (tools, calls_go_to));

        let long = "t".repeat(60);
        assert_eq!(with_server("a server", &long), format!("a_s_{long}"));
        assert_eq!(with_server("a server", &"t".repeat(80)).len(), 82);
    }

    #[test]
    fn where_calls_go_stays_consistent_with_the_reordered_array() {
        let (tools, calls_go_to) = assemble_tool_array(
            vec![
                ("git".to_string(), vec![rendered("commit")]),
                ("fs".to_string(), vec![rendered("read")]),
            ],
            &[],
        );

        assert_eq!(advertised_names(&tools), ["read", "commit"]);
        assert_eq!(calls_go_to["read"], goes_to("fs", "read"));
        assert_eq!(calls_go_to["commit"], goes_to("git", "commit"));
        assert_eq!(calls_go_to.len(), tools.len());
    }

    /// A listing timeout must not shrink the advertised array mid-session - the
    /// prefix would go cold on this turn and again when the server recovers.
    #[test]
    fn a_failed_listing_reuses_the_last_known_tools() {
        let mut cache = HashMap::new();
        let good = vec![("fs".to_string(), Some(vec![rendered("read")]))];
        let (before, _) = assemble_tool_array(reuse_last_good_listings(&mut cache, good), &[]);

        let timed_out = vec![("fs".to_string(), None)];
        let (after, mapping) = assemble_tool_array(reuse_last_good_listings(&mut cache, timed_out), &[]);

        assert_eq!(
            serde_json::to_string(&before).unwrap(),
            serde_json::to_string(&after).unwrap()
        );
        assert_eq!(mapping["read"], goes_to("fs", "read"));
    }

    #[test]
    fn a_server_that_never_listed_successfully_is_omitted() {
        let mut cache = HashMap::new();
        let resolved = reuse_last_good_listings(&mut cache, vec![("fs".to_string(), None)]);
        let (tools, mapping) = assemble_tool_array(resolved, &[]);

        assert!(tools.is_empty());
        assert!(mapping.is_empty());
    }

    /// Removing a server changes the array exactly once: its cached listing goes
    /// with it, so re-adding it later can't resurrect a stale set of tools.
    #[test]
    fn removing_a_server_drops_its_cached_listing() {
        let mut cache = HashMap::new();
        reuse_last_good_listings(
            &mut cache,
            vec![
                ("fs".to_string(), Some(vec![rendered("read")])),
                ("git".to_string(), Some(vec![rendered("commit")])),
            ],
        );

        let resolved = reuse_last_good_listings(&mut cache, vec![("fs".to_string(), None)]);
        let (tools, _) = assemble_tool_array(resolved, &[]);

        assert_eq!(advertised_names(&tools), ["read"]);
        assert!(!cache.contains_key("git"));
    }

    /// A server that stops exposing a tool has to stop advertising it, and the
    /// cache must not resurrect it on a later hiccup: a stale cache would keep a
    /// removed tool in the array forever, so every turn would pay for the old
    /// prefix until the process restarted.
    #[test]
    fn a_relisting_replaces_the_cached_tools_instead_of_resurrecting_removed_ones() {
        let mut cache = HashMap::new();
        reuse_last_good_listings(
            &mut cache,
            vec![(
                "fs".to_string(),
                Some(vec![rendered("read"), rendered("write")]),
            )],
        );

        // `write` is no longer exposed by the server.
        let relisted = reuse_last_good_listings(
            &mut cache,
            vec![("fs".to_string(), Some(vec![rendered("read")]))],
        );
        let (tools, mapping) = assemble_tool_array(relisted, &[]);
        assert_eq!(advertised_names(&tools), ["read"]);
        assert!(!mapping.contains_key("write"));

        // A later hiccup reuses that listing, not the pre-removal one.
        let (after_hiccup, _) = assemble_tool_array(reuse_last_good_listings(
            &mut cache,
            vec![("fs".to_string(), None)],
        ), &[]);
        assert_eq!(advertised_names(&after_hiccup), ["read"]);
    }

    /// `reqwest` prints only its own layer, so the cause chain is where the
    /// actual failure lives -- the whole point of `describe_request_error`.
    #[test]
    fn error_source_chain_lists_every_cause_and_collapses_repeats() {
        #[derive(Debug)]
        struct Err2(&'static str, Option<Box<Err2>>);
        impl std::fmt::Display for Err2 {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str(self.0)
            }
        }
        impl std::error::Error for Err2 {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                self.1
                    .as_ref()
                    .map(|e| e.as_ref() as &(dyn std::error::Error + 'static))
            }
        }

        // The outermost message is printed by the caller, so the chain starts at
        // its first source; the repeated innermost layer collapses.
        let inner = Err2("connection refused", None);
        let middle = Err2("connection refused", Some(Box::new(inner)));
        let connect = Err2("tcp connect error", Some(Box::new(middle)));
        let outer = Err2("error sending request", Some(Box::new(connect)));
        assert_eq!(
            error_source_chain(&outer),
            vec![
                "tcp connect error".to_string(),
                "connection refused".to_string()
            ],
            "sources only, consecutive duplicates collapsed"
        );
        assert!(
            error_source_chain(&Err2("alone", None)).is_empty(),
            "no sources -> nothing to add"
        );
    }

    /// The reported error must name the stage and carry the OS-level reason, not
    /// just the URL. Port 1 on loopback refuses without touching the network.
    #[tokio::test]
    async fn describe_request_error_names_the_stage_and_the_os_cause() {
        let err = Client::new()
            .post("http://127.0.0.1:1/v1/chat/completions")
            .body("{}")
            .send()
            .await
            .expect_err("loopback port 1 refuses");
        let msg = describe_request_error(&err);
        assert!(msg.starts_with("could not connect: "), "stage named: {msg}");
        assert!(msg.contains("caused by: "), "cause chain present: {msg}");
        assert!(
            msg.to_lowercase().contains("refused") || msg.to_lowercase().contains("connect"),
            "the OS reason survives: {msg}"
        );
    }

    #[test]
    fn dropped_connection_is_recognised_from_the_cause_chain() {
        assert!(chain_indicates_dropped_connection(&[
            "client error (SendRequest)".to_string(),
            "connection error".to_string(),
            "Connection reset by peer (os error 104)".to_string(),
        ]));
        assert!(chain_indicates_dropped_connection(&[
            "connection closed before message completed".to_string()
        ]));
        assert!(
            !chain_indicates_dropped_connection(&[
                "dns error".to_string(),
                "failed to lookup address information".to_string()
            ]),
            "a name that does not resolve is not a dropped connection"
        );
        assert!(!chain_indicates_dropped_connection(&[]));
    }

    /// A refused connect never reached the peer, so retrying it is safe; a
    /// timeout is excluded on purpose (retrying one doubles the wait).
    #[tokio::test]
    async fn a_refused_connect_is_retryable_but_a_timeout_is_not() {
        let refused = Client::new()
            .post("http://127.0.0.1:1/v1/chat/completions")
            .body("{}")
            .send()
            .await
            .expect_err("loopback port 1 refuses");
        assert!(is_retryable_send_error(&refused), "{refused}");

        // 10.255.255.1 is a reserved address that black-holes rather than
        // refusing, so the connect attempt hits the timeout instead.
        let timed_out = Client::builder()
            .connect_timeout(std::time::Duration::from_millis(50))
            .build()
            .expect("client")
            .post("http://10.255.255.1:81/v1/chat/completions")
            .body("{}")
            .send()
            .await
            .expect_err("black-holed address times out");
        if timed_out.is_timeout() {
            assert!(!is_retryable_send_error(&timed_out), "{timed_out}");
        }
    }

    /// A proxy in the environment breaks Jan and nothing else, and never shows up
    /// in the error. Names only: the values carry credentials.
    #[test]
    fn proxy_env_hint_names_set_variables_without_their_values() {
        static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let prev = std::env::var_os("HTTPS_PROXY");
        std::env::remove_var("HTTPS_PROXY");
        let before = proxy_env_hint();

        std::env::set_var("HTTPS_PROXY", "http://user:secret@proxy.internal:8080");
        let hint = proxy_env_hint().expect("a set proxy is reported");
        assert!(hint.contains("HTTPS_PROXY"), "names the variable: {hint}");
        assert!(!hint.contains("secret"), "never prints the value: {hint}");

        std::env::set_var("HTTPS_PROXY", "   ");
        assert_eq!(proxy_env_hint(), before, "a blank value is not a proxy");

        match prev {
            Some(v) => std::env::set_var("HTTPS_PROXY", v),
            None => std::env::remove_var("HTTPS_PROXY"),
        }
    }
}
