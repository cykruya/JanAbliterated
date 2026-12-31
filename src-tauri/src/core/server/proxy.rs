use futures_util::StreamExt;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Empty, Full, StreamBody};
use hyper::body::Bytes;
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use jan_utils::{
    is_cors_header, is_same_or_app_origin, is_trusted_origin, is_valid_host, remove_prefix,
};
use reqwest::Client;
use serde_json;
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use tauri_plugin_llamacpp::state::LlamacppState;
use tokio::sync::Mutex;

use crate::core::openai_schema::{
    tools_for_the_engine,
};
use crate::core::server::converters::{Anthropic, StreamState, ANTHROPIC_PATH};
use crate::core::server::tools::WithTools;
use crate::core::server::upstream::upstream_for;
use crate::core::sse::Events;
use crate::core::{
    mcp::models::McpSettings,
    state::{ProviderConfig, ServerHandle, SharedMcpServers},
};

type ResBody = BoxBody<Bytes, Infallible>;

fn full<B: Into<Bytes>>(chunk: B) -> ResBody {
    Full::new(chunk.into()).boxed()
}

fn empty() -> ResBody {
    Empty::<Bytes>::new().boxed()
}

/// hyper 1.0 dropped `Body::channel`; this mpsc-backed `StreamBody` restores a
/// sender handle for the streaming/passthrough paths. `send_data` returns
/// `Result<(), ()>` so existing `.is_err()` disconnect checks compile unchanged.
struct BodySender(tokio::sync::mpsc::Sender<Result<Frame<Bytes>, Infallible>>);

impl BodySender {
    async fn send_data(&mut self, data: Bytes) -> Result<(), ()> {
        self.0.send(Ok(Frame::data(data))).await.map_err(|_| ())
    }
}

fn body_channel() -> (BodySender, ResBody) {
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Frame<Bytes>, Infallible>>(32);
    let body = BodyExt::boxed(StreamBody::new(
        tokio_stream::wrappers::ReceiverStream::new(rx),
    ));
    (BodySender(tx), body)
}

/// Transform Anthropic /messages API body to OpenAI /chat/completions body
pub(crate) fn transform_anthropic_to_openai(body: &serde_json::Value) -> Option<serde_json::Value> {
    let model = body.get("model")?.as_str()?;
    let messages = body.get("messages")?;

    let openai_messages = convert_messages(messages, body.get("system"))?;

    let stream = body
        .get("stream")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let mut result = serde_json::json!({
        "model": model,
        "messages": openai_messages,
        "stream": stream
    });

    // Transform Anthropic tools to OpenAI format
    if let Some(tools) = body.get("tools").and_then(|t| t.as_array()) {
        let openai_tools: Vec<serde_json::Value> = tools
            .iter()
            .filter_map(|tool| {
                let name = tool.get("name")?.as_str()?;
                let description = tool
                    .get("description")
                    .and_then(|d| d.as_str())
                    .unwrap_or("");
                let input_schema = tool
                    .get("input_schema")
                    .cloned()
                    .unwrap_or(serde_json::json!({}));

                Some(serde_json::json!({
                    "type": "function",
                    "function": {
                        "name": name,
                        "description": description,
                        "parameters": input_schema
                    }
                }))
            })
            .collect();

        if !openai_tools.is_empty() {
            result["tools"] = serde_json::Value::Array(openai_tools);
        }
    }

    // Pass through common parameters
    for key in &[
        "max_tokens",
        "temperature",
        "top_p",
        "top_k",
        "frequency_penalty",
        "presence_penalty",
    ] {
        if let Some(val) = body.get(*key) {
            result[*key] = val.clone();
        }
    }
    if let Some(stop) = body.get("stop_sequences") {
        result["stop"] = stop.clone();
    }

    Some(result)
}

/// Convert Anthropic message format to OpenAI format
pub(crate) fn convert_messages(
    anth_messages: &serde_json::Value,
    system_prompt: Option<&serde_json::Value>,
) -> Option<serde_json::Value> {
    let messages_array = anth_messages.as_array()?;
    let mut openai_messages: Vec<serde_json::Value> = Vec::new();

    // Anthropic system prompt is a top-level field, convert to system message
    if let Some(system) = system_prompt {
        if let Some(text) = system.as_str() {
            openai_messages.push(serde_json::json!({
                "role": "system",
                "content": text
            }));
        } else if let Some(blocks) = system.as_array() {
            let text: String = blocks
                .iter()
                .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join("\n");
            if !text.is_empty() {
                openai_messages.push(serde_json::json!({
                    "role": "system",
                    "content": text
                }));
            }
        }
    }

    for msg in messages_array {
        let role = msg.get("role")?.as_str()?;
        let content = msg.get("content")?;

        if content.is_string() {
            let openai_role = match role {
                "user" => "user",
                "assistant" => "assistant",
                "system" => "system",
                "developer" => "developer",
                _ => continue,
            };
            openai_messages.push(serde_json::json!({
                "role": openai_role,
                "content": content
            }));
            continue;
        }

        let content_array = content.as_array()?;

        match role {
            "assistant" => {
                // Split content into text/image parts and tool_calls
                let mut text_parts: Vec<serde_json::Value> = Vec::new();
                let mut tool_calls: Vec<serde_json::Value> = Vec::new();

                for block in content_array {
                    let block_type = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    match block_type {
                        "text" => {
                            if let Some(text) = block.get("text").and_then(|v| v.as_str()) {
                                text_parts.push(serde_json::json!({
                                    "type": "text",
                                    "text": text
                                }));
                            }
                        }
                        "tool_use" => {
                            if let (Some(id), Some(name), Some(input)) = (
                                block.get("id").and_then(|v| v.as_str()),
                                block.get("name").and_then(|v| v.as_str()),
                                block.get("input"),
                            ) {
                                tool_calls.push(serde_json::json!({
                                    "id": id,
                                    "type": "function",
                                    "function": {
                                        "name": name,
                                        "arguments": input.to_string()
                                    }
                                }));
                            }
                        }
                        _ => {
                            convert_media_block(block, &mut text_parts);
                        }
                    }
                }

                let mut msg_obj = serde_json::json!({ "role": "assistant" });

                if tool_calls.is_empty() {
                    // No tool calls: set content normally
                    msg_obj["content"] = text_parts_to_content(&text_parts);
                } else {
                    // Has tool calls: content can be null or text string
                    msg_obj["content"] = if text_parts.is_empty() {
                        serde_json::Value::Null
                    } else {
                        text_parts_to_content(&text_parts)
                    };
                    msg_obj["tool_calls"] = serde_json::Value::Array(tool_calls);
                }

                openai_messages.push(msg_obj);
            }
            "user" => {
                // Separate tool_result blocks from regular content
                let mut text_parts: Vec<serde_json::Value> = Vec::new();
                let mut tool_results: Vec<(String, String)> = Vec::new();

                for block in content_array {
                    let block_type = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    match block_type {
                        "tool_result" => {
                            let tool_use_id = block
                                .get("tool_use_id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let result_content = extract_tool_result_content(block.get("content"));
                            tool_results.push((tool_use_id, result_content));
                        }
                        "text" => {
                            if let Some(text) = block.get("text").and_then(|v| v.as_str()) {
                                text_parts.push(serde_json::json!({
                                    "type": "text",
                                    "text": text
                                }));
                            }
                        }
                        _ => {
                            convert_media_block(block, &mut text_parts);
                        }
                    }
                }

                // Tool results become role:"tool" messages (must come before user text)
                for (tool_call_id, result) in tool_results {
                    openai_messages.push(serde_json::json!({
                        "role": "tool",
                        "tool_call_id": tool_call_id,
                        "content": result
                    }));
                }

                // Remaining user content
                if !text_parts.is_empty() {
                    openai_messages.push(serde_json::json!({
                        "role": "user",
                        "content": text_parts_to_content(&text_parts)
                    }));
                }
            }
            "system" | "developer" => {
                let text: String = content_array
                    .iter()
                    .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                    .collect::<Vec<_>>()
                    .join("\n");
                openai_messages.push(serde_json::json!({
                    "role": role,
                    "content": text
                }));
            }
            _ => continue,
        }
    }

    Some(serde_json::Value::Array(openai_messages))
}

/// Convert text parts to OpenAI content value (string for single text, array for mixed)
pub(crate) fn text_parts_to_content(parts: &[serde_json::Value]) -> serde_json::Value {
    if parts.is_empty() {
        serde_json::Value::String(String::new())
    } else if parts.len() == 1 && parts[0].get("type").and_then(|t| t.as_str()) == Some("text") {
        serde_json::Value::String(
            parts[0]
                .get("text")
                .and_then(|t| t.as_str())
                .unwrap_or("")
                .to_string(),
        )
    } else {
        serde_json::Value::Array(parts.to_vec())
    }
}

/// Convert image/media blocks to OpenAI format
pub(crate) fn convert_media_block(block: &serde_json::Value, parts: &mut Vec<serde_json::Value>) {
    let block_type = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if block_type == "image" {
        if let Some(source) = block.get("source") {
            if let (Some(data), Some(media_type)) = (
                source.get("data").and_then(|v| v.as_str()),
                source
                    .get("media_type")
                    .or(block.get("media_type"))
                    .and_then(|v| v.as_str()),
            ) {
                parts.push(serde_json::json!({
                    "type": "image_url",
                    "image_url": {
                        "url": format!("data:{media_type};base64,{data}")
                    }
                }));
            }
        }
    } else if let Some(text) = block.get("text").and_then(|t| t.as_str()) {
        parts.push(serde_json::json!({
            "type": "text",
            "text": text
        }));
    }
}

/// Extract text content from a tool_result content field
pub(crate) fn extract_tool_result_content(content: Option<&serde_json::Value>) -> String {
    match content {
        Some(c) if c.is_string() => c.as_str().unwrap_or("").to_string(),
        Some(c) if c.is_array() => c
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|b| {
                if b.get("type").and_then(|t| t.as_str()) == Some("text") {
                    b.get("text").and_then(|t| t.as_str())
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Some(c) => c.to_string(),
        None => String::new(),
    }
}

/// Transform OpenAI non-streaming response to Anthropic /messages format
pub(crate) fn transform_openai_response_to_anthropic(
    response: &serde_json::Value,
) -> serde_json::Value {
    let choice = response
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|c| c.first());
    let message = choice.and_then(|c| c.get("message"));

    let mut content_blocks: Vec<serde_json::Value> = Vec::new();

    // Add text content
    if let Some(text) =
        message
            .and_then(|m| m.get("content"))
            .and_then(|c| if c.is_null() { None } else { c.as_str() })
    {
        if !text.is_empty() {
            content_blocks.push(serde_json::json!({
                "type": "text",
                "text": text
            }));
        }
    }

    // Add tool_use blocks from tool_calls
    if let Some(tool_calls) = message
        .and_then(|m| m.get("tool_calls"))
        .and_then(|tc| tc.as_array())
    {
        for tc in tool_calls {
            let id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let name = tc
                .get("function")
                .and_then(|f| f.get("name"))
                .and_then(|n| n.as_str())
                .unwrap_or("");
            let arguments = tc
                .get("function")
                .and_then(|f| f.get("arguments"))
                .and_then(|a| a.as_str())
                .unwrap_or("{}");
            let input: serde_json::Value =
                serde_json::from_str(arguments).unwrap_or(serde_json::json!({}));

            content_blocks.push(serde_json::json!({
                "type": "tool_use",
                "id": id,
                "name": name,
                "input": input
            }));
        }
    }

    let finish_reason = choice
        .and_then(|c| c.get("finish_reason"))
        .and_then(|fr| fr.as_str())
        .unwrap_or("end_turn");

    let stop_reason = match finish_reason {
        "stop" => "end_turn",
        "length" => "max_tokens",
        "tool_calls" => "tool_use",
        _ => finish_reason,
    };

    serde_json::json!({
        "id": response.get("id").unwrap_or(&serde_json::json!("")).clone(),
        "type": "message",
        "role": "assistant",
        "content": content_blocks,
        "model": response.get("model").unwrap_or(&serde_json::json!("")).clone(),
        "stop_reason": stop_reason,
        "stop_sequence": serde_json::Value::Null,
        "usage": response.get("usage").cloned().unwrap_or(serde_json::json!({
            "input_tokens": 0,
            "output_tokens": 0
        }))
    })
}

/// Configuration for the proxy server
#[derive(Clone)]
pub struct ProxyConfig {
    pub prefix: String,
    pub proxy_api_key: String,
    pub trusted_hosts: Vec<Vec<String>>,
    pub host: String,
    pub port: u16,
    pub enable_server_tool_execution: bool,
    /// "Allow cross-origin requests" setting. When off, only the server's own
    /// pages and the app webview may call it from a browser context.
    pub cors_enabled: bool,
}

/// Whether a request carrying this `Origin` may proceed. Requests without an
/// Origin (curl, SDKs, CLI tools, LAN clients) always may; browser requests
/// must come from a trusted origin (see `jan_utils::is_trusted_origin`).
///
/// Runs on every non-preflight request, before auth and body parsing, because
/// a browser sends "simple" cross-origin POSTs (e.g. `text/plain`) without a
/// preflight, so CORS headers alone do not stop the request from executing.
pub(crate) fn origin_allowed(
    origin: &str,
    host_header: &str,
    trusted_hosts: &[Vec<String>],
    cors_enabled: bool,
) -> bool {
    if origin.is_empty() {
        return true;
    }
    // Same-origin trust relies on the Host header naming this server, so only
    // a Host that passes validation counts.
    let host = if is_valid_host(host_header, trusted_hosts) {
        host_header
    } else {
        ""
    };
    if cors_enabled {
        is_trusted_origin(origin, host, trusted_hosts)
    } else {
        is_same_or_app_origin(origin, host)
    }
}

/// The request's `Origin` header, or "" when there is none. None when the
/// header is present but not visible ASCII: such a request must be refused,
/// not treated as one without an origin.
pub(crate) fn request_origin(headers: &hyper::HeaderMap) -> Option<&str> {
    match headers.get(hyper::header::ORIGIN) {
        None => Some(""),
        Some(value) => value.to_str().ok(),
    }
}

/// `/orchestrations` runs MCP tools without per-call approval, so it is only
/// served when the user opted in to server-side tool execution.
pub(crate) fn orchestrations_allowed(config: &ProxyConfig) -> bool {
    config.enable_server_tool_execution
}

/// Determines the final destination path based on the original request path
pub fn get_destination_path(original_path: &str, prefix: &str) -> String {
    remove_prefix(original_path, prefix)
}


/// The loopback endpoint local-model requests are forwarded to: the engine
/// worker's `/v1` surface, or None when no engine is running.
pub(crate) async fn engine_upstream(
    llama_state: &LlamacppState,
    destination_path: &str,
) -> Option<(String, String)> {
    let guard = llama_state.engine.lock().await;
    guard.as_ref().map(|h| {
        (
            format!("http://127.0.0.1:{}/v1{}", h.port, destination_path),
            h.api_key.clone(),
        )
    })
}

pub(crate) async fn engine_list_models(
    llama_state: &LlamacppState,
    client: &Client,
) -> Vec<String> {
    let (url, key) = match engine_upstream(llama_state, "/models").await {
        Some(v) => v,
        None => return Vec::new(),
    };
    let resp = match client
        .get(&url)
        .header("Authorization", format!("Bearer {key}"))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            log::warn!("Failed to query the engine's /v1/models: {e}");
            return Vec::new();
        }
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let json: serde_json::Value = match resp.json().await {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    json.get("data")
        .and_then(|d| d.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("id").and_then(|v| v.as_str()).map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) async fn router_first_model(
    llama_state: &LlamacppState,
    client: &Client,
) -> Option<String> {
    engine_list_models(llama_state, client)
        .await
        .into_iter()
        .next()
}

/// Handles the proxy request logic
#[allow(clippy::too_many_arguments)]
async fn proxy_request(
    req: Request<Incoming>,
    client: Client,
    config: ProxyConfig,
    llama_state: Arc<LlamacppState>,
    provider_configs: Arc<Mutex<HashMap<String, ProviderConfig>>>,
    mcp_servers: SharedMcpServers,
    mcp_settings: Arc<Mutex<McpSettings>>,
    jan_data_folder: String,
) -> Result<Response<ResBody>, hyper::Error> {
    if req.method() == hyper::Method::OPTIONS {
        log::debug!(
            "Handling CORS preflight request from {:?} {:?}",
            req.headers().get(hyper::header::HOST),
            req.headers()
                .get(hyper::header::ACCESS_CONTROL_REQUEST_METHOD)
        );

        let host = req
            .headers()
            .get(hyper::header::HOST)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");

        let origin = req
            .headers()
            .get(hyper::header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");

        let requested_method = req
            .headers()
            .get("Access-Control-Request-Method")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");

        let allowed_methods = ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"];
        let method_allowed = requested_method.is_empty()
            || allowed_methods
                .iter()
                .any(|&method| method.eq_ignore_ascii_case(requested_method));

        if !method_allowed {
            log::warn!("CORS preflight: Method '{requested_method}' not allowed");
            return Ok(Response::builder()
                .status(StatusCode::METHOD_NOT_ALLOWED)
                .body(full("Method not allowed"))
                .unwrap());
        }

        let request_path = req.uri().path();
        let whitelisted_paths = ["/", "/openapi.json", "/favicon.ico"];
        let is_whitelisted_path = whitelisted_paths.contains(&request_path);

        let is_trusted = if is_whitelisted_path {
            log::debug!(
                "CORS preflight: Bypassing host check for whitelisted path: {request_path}"
            );
            true
        } else if !host.is_empty() {
            log::debug!(
                "CORS preflight: Host is '{host}', trusted hosts: {:?}",
                config.trusted_hosts
            );
            is_valid_host(host, &config.trusted_hosts)
        } else {
            log::warn!("CORS preflight: No Host header present");
            false
        };

        if !is_trusted {
            log::warn!("CORS preflight: Host '{host}' not trusted for path '{request_path}'");
            return Ok(Response::builder()
                .status(StatusCode::FORBIDDEN)
                .body(full("Host not allowed"))
                .unwrap());
        }

        let requested_headers = req
            .headers()
            .get("Access-Control-Request-Headers")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");

        let mut response = Response::builder()
            .status(StatusCode::OK)
            .header("Access-Control-Allow-Methods", allowed_methods.join(", "))
            .header("Access-Control-Allow-Headers", requested_headers)
            .header("Access-Control-Max-Age", "86400")
            .header(
                "Vary",
                "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
            );

        if !origin.is_empty() {
            if origin_allowed(origin, host, &config.trusted_hosts, config.cors_enabled) {
                response = response
                    .header("Access-Control-Allow-Origin", origin)
                    .header("Access-Control-Allow-Credentials", "true");
            } else {
                log::warn!(
                    "CORS preflight: Origin '{origin}' is not trusted, not reflecting origin"
                );
            }
        }

        log::debug!("CORS preflight response: host_trusted={is_trusted}, origin='{origin}'");
        return Ok(response.body(empty()).unwrap());
    }

    let (parts, body) = req.into_parts();

    let Some(origin_header) = request_origin(&parts.headers).map(str::to_string) else {
        log::warn!("Rejected request with an Origin header that is not visible ASCII");
        return Ok(Response::builder()
            .status(StatusCode::FORBIDDEN)
            .header("Vary", "Origin")
            .body(full("Origin not allowed"))
            .unwrap());
    };

    let host_header = parts
        .headers
        .get(hyper::header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    if !origin_allowed(
        &origin_header,
        &host_header,
        &config.trusted_hosts,
        config.cors_enabled,
    ) {
        log::warn!("Rejected request from untrusted origin '{origin_header}'");
        return Ok(Response::builder()
            .status(StatusCode::FORBIDDEN)
            .header("Vary", "Origin")
            .body(full("Origin not allowed"))
            .unwrap());
    }

    let original_path = parts.uri.path();
    let headers = parts.headers.clone();

    let path = get_destination_path(original_path, &config.prefix);
    let method = parts.method.clone();

    let whitelisted_paths = [
        "/",
        "/openapi.json",
        "/favicon.ico",
        "/docs/swagger-ui.css",
        "/docs/swagger-ui-bundle.js",
        "/docs/swagger-ui-standalone-preset.js",
    ];
    let is_whitelisted_path = whitelisted_paths.contains(&path.as_str());

    if !is_whitelisted_path {
        if !host_header.is_empty() {
            if !is_valid_host(&host_header, &config.trusted_hosts) {
                let mut error_response = Response::builder().status(StatusCode::FORBIDDEN);
                error_response = add_cors_headers_with_host_and_origin(
                    error_response,
                    &host_header,
                    &origin_header,
                    &config.trusted_hosts,
                );
                return Ok(error_response.body(full("Invalid host header")).unwrap());
            }
        } else {
            let mut error_response = Response::builder().status(StatusCode::BAD_REQUEST);
            error_response = add_cors_headers_with_host_and_origin(
                error_response,
                &host_header,
                &origin_header,
                &config.trusted_hosts,
            );
            return Ok(error_response.body(full("Missing host header")).unwrap());
        }
    } else {
        log::debug!("Bypassing host validation for whitelisted path: {path}");
    }

    if !is_whitelisted_path && !config.proxy_api_key.is_empty() {
        // Check Authorization header (Bearer token)
        let auth_valid = parts
            .headers
            .get(hyper::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|auth_str| auth_str.strip_prefix("Bearer "))
            .map(|token| token == config.proxy_api_key)
            .unwrap_or(false);

        // Check X-Api-Key header
        let api_key_valid = parts
            .headers
            .get("X-Api-Key")
            .and_then(|v| v.to_str().ok())
            .map(|key| key == config.proxy_api_key)
            .unwrap_or(false);

        if !auth_valid && !api_key_valid {
            let mut error_response = Response::builder().status(StatusCode::UNAUTHORIZED);
            error_response = add_cors_headers_with_host_and_origin(
                error_response,
                &host_header,
                &origin_header,
                &config.trusted_hosts,
            );
            return Ok(error_response
                .body(full("Invalid or missing authorization token"))
                .unwrap());
        }
    } else if is_whitelisted_path {
        log::debug!("Bypassing authorization check for whitelisted path: {path}");
    }

    if path.contains("/configs") {
        let mut error_response = Response::builder().status(StatusCode::NOT_FOUND);
        error_response = add_cors_headers_with_host_and_origin(
            error_response,
            &host_header,
            &origin_header,
            &config.trusted_hosts,
        );
        return Ok(error_response.body(full("Not Found")).unwrap());
    }

    let original_path = parts.uri.path();
    let destination_path = get_destination_path(original_path, &config.prefix);

    match (method.clone(), destination_path.as_str()) {
        (
            hyper::Method::POST,
            "/chat/completions" | "/completions" | "/embeddings" | "/messages"
            | "/messages/count_tokens" | "/orchestrations",
        ) => {
            log::info!("Handling POST request to {destination_path}");
            let answer = |status: StatusCode| {
                let builder = Response::builder().status(status);
                add_cors_headers_with_host_and_origin(
                    builder,
                    &host_header,
                    &origin_header,
                    &config.trusted_hosts,
                )
            };
            let refused = |status: StatusCode, text: String| {
                log::warn!("{destination_path}: HTTP {status}: {text}");
                Ok(answer(status).body(full(text)).unwrap())
            };

            let json = match body.collect().await {
                Ok(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes.to_bytes()),
                Err(_) => {
                    let text = "Failed to read request body".to_string();
                    return refused(StatusCode::INTERNAL_SERVER_ERROR, text);
                }
            };
            let mut json = match json {
                Ok(json) => json,
                Err(e) => return refused(StatusCode::BAD_REQUEST, format!("Invalid JSON body: {e}")),
            };
            let stream = json.get("stream").and_then(|v| v.as_bool()).unwrap_or(false);
            let is_messages = destination_path == "/messages";
            let no_messages = || (StatusCode::BAD_REQUEST, "Invalid /messages payload".to_string());

            // The tools of the MCP servers run without anybody being asked, so only where
            // the user has allowed it.
            let orchestrate = destination_path == "/orchestrations";
            if orchestrate && !orchestrations_allowed(&config) {
                let text = "/orchestrations requires server-side tool execution to be enabled in Settings > Local API Server";
                return refused(StatusCode::FORBIDDEN, text.to_string());
            }
            if orchestrate && stream {
                let text = "stream=true is not supported for /orchestrations";
                return refused(StatusCode::BAD_REQUEST, text.to_string());
            }
            let is_chat = is_messages || destination_path == "/chat/completions";
            if orchestrate || (config.enable_server_tool_execution && is_chat && !stream) {
                let with_tools = WithTools {
                    client: &client,
                    providers: &provider_configs,
                    engine: &llama_state,
                    mcp_servers: &mcp_servers,
                    mcp_settings: &mcp_settings,
                    data_folder: &jan_data_folder,
                };
                let request = match is_messages {
                    true => transform_anthropic_to_openai(&json).ok_or_else(no_messages),
                    false => Ok(json),
                };
                let completion = match request {
                    Ok(request) => with_tools.answer(request, &headers).await,
                    Err(refusal) => Err(refusal),
                };
                return match completion {
                    Ok(completion) => {
                        let completion = match is_messages {
                            true => transform_openai_response_to_anthropic(&completion),
                            false => completion,
                        };
                        Ok(answer(StatusCode::OK)
                            .header(hyper::header::CONTENT_TYPE, "application/json")
                            .body(full(completion.to_string()))
                            .unwrap())
                    }
                    Err((status, text)) => refused(status, text),
                };
            }

            let Some(model) = json.get("model").and_then(|v| v.as_str()) else {
                let text = "Request body must contain a 'model' field".to_string();
                return refused(StatusCode::BAD_REQUEST, text);
            };
            let Some(upstream) = upstream_for(model, &provider_configs, &llama_state).await else {
                let text = format!("No provider has the model '{model}', and the engine is not running");
                return refused(StatusCode::SERVICE_UNAVAILABLE, text);
            };
            json["model"] = serde_json::Value::String(upstream.model.clone());
            if upstream.engine {
                tools_for_the_engine(&mut json);
            }
            if is_chat {
                json = upstream.limited(json);
            }

            // The formats of the client and of the provider may not be the same.
            let to_anthropic = upstream.anthropic && destination_path == "/chat/completions";
            let from_anthropic = is_messages && !upstream.anthropic && !upstream.engine;
            let (path, request) = if to_anthropic {
                (ANTHROPIC_PATH, Anthropic.convert_request(&json))
            } else if from_anthropic {
                match transform_anthropic_to_openai(&json) {
                    Some(json) => ("/chat/completions", json),
                    None => {
                        let (status, text) = no_messages();
                        return refused(status, text);
                    }
                }
            } else {
                (destination_path.as_str(), json)
            };

            let response = match upstream.send(&client, path, &request, &headers).await {
                Ok(response) => response,
                Err(e) => return refused(StatusCode::BAD_GATEWAY, e),
            };
            let status = response.status();
            let mut builder = answer(status);
            for (name, value) in response.headers() {
                let of_the_connection = [
                    hyper::header::CONTENT_LENGTH,
                    hyper::header::TRANSFER_ENCODING,
                    hyper::header::CONNECTION,
                ];
                if !is_cors_header(name.as_str()) && !of_the_connection.contains(name) {
                    builder = builder.header(name, value);
                }
            }
            let is_stream = response
                .headers()
                .get(hyper::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|kind| kind.contains("event-stream"));
            let (sender, body) = body_channel();
            tokio::spawn(async move {
                match status.is_success() && (to_anthropic || from_anthropic) {
                    false => forward(response.bytes_stream(), sender).await,
                    true if to_anthropic && is_stream => {
                        forward_converted_stream(response.bytes_stream(), sender).await
                    }
                    true if to_anthropic => {
                        forward_translated(response, sender, |v| Anthropic.convert_response(v)).await
                    }
                    true if is_stream => {
                        transform_and_forward_stream(response.bytes_stream(), sender).await
                    }
                    true => {
                        forward_translated(response, sender, transform_openai_response_to_anthropic)
                            .await
                    }
                }
            });
            Ok(builder.body(body).unwrap())
        }
        (hyper::Method::GET, "/models") => {
            log::debug!("Handling GET /v1/models request");

            let local_models: Vec<_> = engine_list_models(&llama_state, &client)
                .await
                .into_iter()
                .map(|id| {
                    serde_json::json!({
                        "id": id,
                        "object": "model",
                        "created": 1,
                        "owned_by": "llama.cpp"
                    })
                })
                .collect();

            // Get remote provider models
            let pc = provider_configs.lock().await;
            let remote_models: Vec<_> = pc
                .values()
                .flat_map(|provider_cfg| provider_cfg.models.clone())
                .map(|model_id| {
                    serde_json::json!({
                        "id": model_id,
                        "object": "model",
                        "created": 1,
                        "owned_by": "remote"
                    })
                })
                .collect();

            // Store counts before moving
            let local_count = local_models.len();
            let remote_count = remote_models.len();

            // Combine all models
            let mut all_models = Vec::with_capacity(local_count + remote_count);
            all_models.extend(local_models);
            all_models.extend(remote_models);

            let response_json = serde_json::json!({
                "object": "list",
                "data": all_models
            });

            let body_str =
                serde_json::to_string(&response_json).unwrap_or_else(|_| "{}".to_string());

            let mut response_builder = Response::builder()
                .status(StatusCode::OK)
                .header(hyper::header::CONTENT_TYPE, "application/json");

            response_builder = add_cors_headers_with_host_and_origin(
                response_builder,
                &host_header,
                &origin_header,
                &config.trusted_hosts,
            );

            log::debug!(
                "Returning {} models ({} llama.cpp, {} remote)",
                all_models.len(),
                local_count,
                remote_count
            );

            return Ok(response_builder.body(full(body_str)).unwrap());
        }

        (hyper::Method::GET, "/openapi.json") => {
            let static_body = include_str!("../../../static/openapi.json"); // relative to src-tauri/src/
                                                                            // Parse the static OpenAPI JSON and update the server URL with actual host and port
            match serde_json::from_str::<serde_json::Value>(static_body) {
                Ok(mut openapi_spec) => {
                    // Update the servers array with the actual host and port
                    if let Some(servers) = openapi_spec
                        .get_mut("servers")
                        .and_then(|s| s.as_array_mut())
                    {
                        for server in servers {
                            if let Some(server_obj) = server.as_object_mut() {
                                if let Some(url) = server_obj.get_mut("url") {
                                    let base_url = format!(
                                        "http://{}:{}{}",
                                        config.host, config.port, config.prefix
                                    );
                                    *url = serde_json::Value::String(base_url);
                                }
                            }
                        }
                    }
                    let body = serde_json::to_string(&openapi_spec)
                        .unwrap_or_else(|_| static_body.to_string());
                    return Ok(Response::builder()
                        .status(StatusCode::OK)
                        .header(hyper::header::CONTENT_TYPE, "application/json")
                        .body(full(body))
                        .unwrap());
                }
                Err(_) => {
                    // If parsing fails, return the static file as fallback
                    return Ok(Response::builder()
                        .status(StatusCode::OK)
                        .header(hyper::header::CONTENT_TYPE, "application/json")
                        .body(full(static_body))
                        .unwrap());
                }
            }
        }

        // DOCS route
        (hyper::Method::GET, "/") => {
            let html = r#"
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>API Docs</title>
  <link rel="stylesheet" type="text/css" href="/docs/swagger-ui.css">
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="/docs/swagger-ui-bundle.js"></script>
  <script>
  window.onload = () => {
    SwaggerUIBundle({
      url: '/openapi.json',
      dom_id: '#swagger-ui',
    });
  };
  </script>
</body>
</html>
    "#;

            let mut response_builder = Response::builder()
                .status(StatusCode::OK)
                .header(hyper::header::CONTENT_TYPE, "text/html");

            response_builder = add_cors_headers_with_host_and_origin(
                response_builder,
                &host_header,
                &origin_header,
                &config.trusted_hosts,
            );

            return Ok(response_builder.body(full(html)).unwrap());
        }

        (hyper::Method::GET, "/docs/swagger-ui.css") => {
            let css = include_str!("../../../static/swagger-ui/swagger-ui.css");
            return Ok(Response::builder()
                .status(StatusCode::OK)
                .header(hyper::header::CONTENT_TYPE, "text/css")
                .body(full(css))
                .unwrap());
        }

        (hyper::Method::GET, "/docs/swagger-ui-bundle.js") => {
            let js = include_str!("../../../static/swagger-ui/swagger-ui-bundle.js");
            return Ok(Response::builder()
                .status(StatusCode::OK)
                .header(hyper::header::CONTENT_TYPE, "application/javascript")
                .body(full(js))
                .unwrap());
        }

        (hyper::Method::GET, "/favicon.ico") => {
            let icon = include_bytes!("../../../static/swagger-ui/favicon.ico");
            return Ok(Response::builder()
                .status(StatusCode::OK)
                .header(hyper::header::CONTENT_TYPE, "image/x-icon")
                .body(full(icon.as_ref()))
                .unwrap());
        }

        _ => {
            let is_explicitly_whitelisted_get = method == hyper::Method::GET
                && whitelisted_paths.contains(&destination_path.as_str());
            if is_explicitly_whitelisted_get {
                log::debug!("Handled whitelisted GET path: {destination_path}");
                let mut error_response = Response::builder().status(StatusCode::NOT_FOUND);
                error_response = add_cors_headers_with_host_and_origin(
                    error_response,
                    &host_header,
                    &origin_header,
                    &config.trusted_hosts,
                );
                return Ok(error_response.body(full("Not Found")).unwrap());
            } else {
                log::warn!(
                    "Unhandled method/path for dynamic routing: {method} {destination_path}"
                );
                let mut error_response = Response::builder().status(StatusCode::NOT_FOUND);
                error_response = add_cors_headers_with_host_and_origin(
                    error_response,
                    &host_header,
                    &origin_header,
                    &config.trusted_hosts,
                );
                return Ok(error_response.body(full("Not Found")).unwrap());
            }
        }
    }

}

/// True when this bind exposes the API to the network with no authentication:
/// a non-loopback host and an empty API key.
fn is_insecure_public_bind(host: &str, api_key: &str) -> bool {
    let is_loopback = matches!(host, "127.0.0.1" | "localhost" | "::1");
    !is_loopback && api_key.is_empty()
}

/// Convert a TCP bind failure into a user-facing message. Address-in-use
/// (Windows error 10048 / WSAEADDRINUSE, Unix EADDRINUSE) almost always means
/// a leftover Jan process or another service still owns the port after a
/// restart, so name the port and the remedy instead of surfacing a bare OS
/// errno. Any other error is passed through unchanged.
fn map_bind_error(
    addr: SocketAddr,
    err: std::io::Error,
) -> Box<dyn std::error::Error + Send + Sync> {
    if err.kind() == std::io::ErrorKind::AddrInUse {
        let msg = format!(
            "Port {port} ({addr}) is already in use. A previous JanAbliterated process may still be \
             running or another application may be using the port. Close the leftover \
             process and try again, or pick a different port in Settings > Local API Server.",
            port = addr.port()
        );
        return msg.into();
    }
    Box::new(err)
}

pub(crate) fn add_cors_headers_with_host_and_origin(
    builder: hyper::http::response::Builder,
    host: &str,
    origin: &str,
    trusted_hosts: &[Vec<String>],
) -> hyper::http::response::Builder {
    let mut builder = builder;

    // Requests from an origin `origin_allowed` refuses never reach a handler,
    // so this only decides whether to reflect an already-admitted origin.
    let origin_trusted = !origin.is_empty()
        && is_trusted_origin(
            origin,
            if is_valid_host(host, trusted_hosts) { host } else { "" },
            trusted_hosts,
        );

    builder = builder
        .header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS, PATCH")
        .header("Access-Control-Allow-Headers", "Authorization, Content-Type, Host, Accept, Accept-Language, Cache-Control, Connection, DNT, If-Modified-Since, Keep-Alive, Origin, User-Agent, X-Requested-With, X-CSRF-Token, X-Forwarded-For, X-Forwarded-Proto, X-Forwarded-Host, authorization, content-type, x-api-key")
        .header("Vary", "Origin");

    if origin_trusted {
        builder = builder
            .header("Access-Control-Allow-Origin", origin)
            .header("Access-Control-Allow-Credentials", "true");
    } else {
        log::warn!(
            "CORS: Origin '{}' is not trusted, not reflecting origin",
            origin
        );
    }

    builder
}

pub async fn is_server_running(server_handle: Arc<Mutex<Option<ServerHandle>>>) -> bool {
    let handle_guard = server_handle.lock().await;
    handle_guard.is_some()
}

#[allow(clippy::too_many_arguments)]
pub async fn start_server(
    server_handle: Arc<Mutex<Option<ServerHandle>>>,
    llama_state: Arc<LlamacppState>,
    host: String,
    port: u16,
    prefix: String,
    proxy_api_key: String,
    trusted_hosts: Vec<Vec<String>>,
    proxy_timeout: u64,
    provider_configs: Arc<Mutex<HashMap<String, ProviderConfig>>>,
    mcp_servers: SharedMcpServers,
    mcp_settings: Arc<Mutex<McpSettings>>,
    jan_data_folder: String,
    enable_server_tool_execution: bool,
    cors_enabled: bool,
) -> Result<u16, Box<dyn std::error::Error + Send + Sync>> {
    start_server_internal(
        server_handle,
        llama_state,
        host,
        port,
        prefix,
        proxy_api_key,
        trusted_hosts,
        proxy_timeout,
        provider_configs,
        mcp_servers,
        mcp_settings,
        jan_data_folder,
        enable_server_tool_execution,
        cors_enabled,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn start_server_internal(
    server_handle: Arc<Mutex<Option<ServerHandle>>>,
    llama_state: Arc<LlamacppState>,
    host: String,
    port: u16,
    prefix: String,
    proxy_api_key: String,
    trusted_hosts: Vec<Vec<String>>,
    proxy_timeout: u64,
    provider_configs: Arc<Mutex<HashMap<String, ProviderConfig>>>,
    mcp_servers: SharedMcpServers,
    mcp_settings: Arc<Mutex<McpSettings>>,
    jan_data_folder: String,
    enable_server_tool_execution: bool,
    cors_enabled: bool,
) -> Result<u16, Box<dyn std::error::Error + Send + Sync>> {
    let mut handle_guard = server_handle.lock().await;
    if handle_guard.is_some() {
        return Err("Server is already running".into());
    }

    let addr: SocketAddr = format!("{host}:{port}")
        .parse()
        .map_err(|e| format!("Invalid address: {e}"))?;

    // Binding to 0.0.0.0 exposes the server on the LAN, but that must NOT discard
    // the user's Trusted Hosts allowlist. LAN clients connect via http://192.168.x.x:port
    // and send that literal IP as the Host header; is_valid_host now accepts loopback
    // and private-range IP literals, which is safe against DNS rebinding (that sends an
    // attacker *hostname*, not an IP). Hostnames still require an explicit allowlist entry.

    // Calculate this before proxy_api_key is moved into ProxyConfig.
    let insecure_public_bind = is_insecure_public_bind(&host, &proxy_api_key);

    let config = ProxyConfig {
        prefix,
        proxy_api_key,
        trusted_hosts,
        host: host.clone(),
        port,
        enable_server_tool_execution,
        cors_enabled,
    };

    let mut client = Client::builder();
    // As everywhere, 0 is no limit.
    if proxy_timeout > 0 {
        client = client.timeout(std::time::Duration::from_secs(proxy_timeout));
    }
    let client = client
        .pool_max_idle_per_host(10)
        .pool_idle_timeout(std::time::Duration::from_secs(30))
        .build()?;

    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            log::error!("Failed to bind to {addr}: {e}");
            return Err(map_bind_error(addr, e));
        }
    };
    log::info!("JanAbliterated API server started on http://{addr}");

    // Security: binding to a non-loopback interface exposes the OpenAI-compatible
    // API on the network. With no API key set, any reachable host can call it
    // unauthenticated (model inference, model enumeration, and MCP tool execution
    // when enabled). Warn loudly rather than refuse to start, so existing
    // trusted-LAN setups keep working, but the operator is told.
    if insecure_public_bind {
        log::warn!(
            "JanAbliterated API server is bound to a non-loopback address ({host}) with no API key set. \
             The local API is reachable UNAUTHENTICATED by any host that can reach this machine. \
             Set an API key in Settings > Local API Server to require authentication."
        );
    }

    let server_task = tokio::spawn(async move {
        loop {
            let (stream, _) = match listener.accept().await {
                Ok(c) => c,
                Err(e) => {
                    log::error!("Accept error: {e}");
                    continue;
                }
            };
            let io = TokioIo::new(stream);

            let client = client.clone();
            let config = config.clone();
            let llama_state = llama_state.clone();
            let provider_configs = provider_configs.clone();
            let mcp_servers = mcp_servers.clone();
            let mcp_settings = mcp_settings.clone();
            let jan_data_folder = jan_data_folder.clone();

            let svc = service_fn(move |req| {
                proxy_request(
                    req,
                    client.clone(),
                    config.clone(),
                    llama_state.clone(),
                    provider_configs.clone(),
                    mcp_servers.clone(),
                    mcp_settings.clone(),
                    jan_data_folder.clone(),
                )
            });

            tokio::spawn(async move {
                if let Err(e) = http1::Builder::new().serve_connection(io, svc).await {
                    log::debug!("Error serving connection: {e}");
                }
            });
        }
        #[allow(unreachable_code)]
        Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
    });

    *handle_guard = Some(server_task);
    let actual_port = addr.port();
    log::info!("JanAbliterated API server started successfully on port {actual_port}");
    Ok(actual_port)
}

pub async fn stop_server(
    server_handle: Arc<Mutex<Option<ServerHandle>>>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut handle_guard = server_handle.lock().await;

    if let Some(handle) = handle_guard.take() {
        handle.abort();
        *handle_guard = None;
        log::info!("JanAbliterated API server stopped");
    } else {
        log::debug!("Server was not running");
    }

    Ok(())
}

/// Helper to format an Anthropic SSE event with proper event type and delimiters
pub(crate) fn sse_event(data: &serde_json::Value) -> Bytes {
    let event_type = data
        .get("type")
        .and_then(|t| t.as_str())
        .unwrap_or("message");
    Bytes::from(format!("event: {event_type}\ndata: {data}\n\n"))
}

/// Passes an answer on as it is.
async fn forward<S>(mut stream: S, mut sender: BodySender)
where
    S: futures_util::Stream<Item = Result<Bytes, reqwest::Error>> + Unpin,
{
    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(chunk) => {
                if sender.send_data(chunk).await.is_err() {
                    return log::debug!("Client disconnected during streaming");
                }
            }
            Err(e) => return log::error!("Stream error: {e}"),
        }
    }
}

/// Passes an answer that comes in one piece on in the other format.
async fn forward_translated(
    response: reqwest::Response,
    mut sender: BodySender,
    translate: impl Fn(&serde_json::Value) -> serde_json::Value,
) {
    match response.bytes().await {
        Ok(bytes) => {
            let translated = serde_json::from_slice(&bytes).map(|v| translate(&v).to_string());
            let _ = sender.send_data(translated.map(Bytes::from).unwrap_or(bytes)).await;
        }
        Err(e) => log::error!("Failed to get response body: {e}"),
    }
}

/// Passes a stream in Anthropic's format on as one of chat/completions.
async fn forward_converted_stream<S>(mut stream: S, mut sender: BodySender)
where
    S: futures_util::Stream<Item = Result<Bytes, reqwest::Error>> + Unpin,
{
    let mut events = Events::default();
    let mut state = StreamState::default();
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(chunk) => chunk,
            Err(e) => return log::error!("Stream error: {e}"),
        };
        for event in events.add(&chunk) {
            for data in Anthropic.convert_stream_event(&event, &mut state) {
                if sender.send_data(Bytes::from(format!("data: {data}\n\n"))).await.is_err() {
                    return;
                }
            }
        }
    }
}

/// Passes a stream of chat/completions on in Anthropic's format, text and tool calls.
async fn transform_and_forward_stream<S>(
    mut stream: S,
    mut sender: BodySender,
) where
    S: futures_util::Stream<Item = Result<Bytes, reqwest::Error>> + Unpin,
{
    let mut is_first = true;
    let mut accumulated_content = String::new();

    // Track active Anthropic content blocks
    let mut text_block_index: Option<usize> = None;
    let mut tool_blocks: HashMap<usize, usize> = HashMap::new(); // OAI tool index -> Anthropic block index
    let mut next_block_index: usize = 0;

    let mut events = Events::default();
    while let Some(chunk_result) = stream.next().await {
        match chunk_result {
            Ok(chunk) => {
                for event in events.add(&chunk) {
                    // One of another kind is none of chat/completions.
                    if event.kind != "message" {
                        continue;
                    }
                    let data = event.data.trim();

                    if data == "[DONE]" {
                        // Close any remaining open blocks
                        if let Some(idx) = text_block_index.take() {
                            let stop =
                                serde_json::json!({"type": "content_block_stop", "index": idx});
                            if sender.send_data(sse_event(&stop)).await.is_err() {
                                return;
                            }
                        }
                        let mut tool_indices: Vec<usize> = tool_blocks.values().copied().collect();
                        tool_indices.sort();
                        for idx in tool_indices {
                            let stop =
                                serde_json::json!({"type": "content_block_stop", "index": idx});
                            if sender.send_data(sse_event(&stop)).await.is_err() {
                                return;
                            }
                        }

                        let stop_reason = if tool_blocks.is_empty() {
                            "end_turn"
                        } else {
                            "tool_use"
                        };
                        let output_tokens = accumulated_content.split_whitespace().count() as u64;

                        let delta_event = serde_json::json!({
                            "type": "message_delta",
                            "delta": {
                                "stop_reason": stop_reason,
                                "stop_sequence": serde_json::Value::Null
                            },
                            "usage": { "output_tokens": output_tokens }
                        });
                        if sender.send_data(sse_event(&delta_event)).await.is_err() {
                            return;
                        }

                        let final_stop = serde_json::json!({"type": "message_stop"});
                        if sender.send_data(sse_event(&final_stop)).await.is_err() {
                            return;
                        }
                        log::debug!("Sent Anthropic final events");
                        return;
                    }

                    let json_chunk = match serde_json::from_str::<serde_json::Value>(data) {
                        Ok(v) => v,
                        Err(_) => continue,
                    };

                    let choice = json_chunk
                        .get("choices")
                        .and_then(|c| c.as_array())
                        .and_then(|c| c.first());
                    let delta = match choice.and_then(|c| c.get("delta")) {
                        Some(d) => d,
                        None => continue,
                    };
                    let finish_reason = choice.and_then(|c| c.get("finish_reason"));
                    let has_finish = finish_reason.is_some() && !finish_reason.unwrap().is_null();

                    // First chunk: send message_start
                    if is_first {
                        let role = delta
                            .get("role")
                            .and_then(|r| r.as_str())
                            .unwrap_or("assistant");
                        let message_id = json_chunk
                            .get("id")
                            .unwrap_or(&serde_json::json!(""))
                            .clone();
                        let model = json_chunk
                            .get("model")
                            .unwrap_or(&serde_json::json!(""))
                            .clone();

                        let start_event = serde_json::json!({
                            "type": "message_start",
                            "message": {
                                "id": message_id,
                                "type": "message",
                                "role": role,
                                "content": [],
                                "model": model,
                                "stop_reason": serde_json::Value::Null,
                                "stop_sequence": serde_json::Value::Null,
                                "usage": { "input_tokens": 0, "output_tokens": 0 }
                            }
                        });
                        if sender.send_data(sse_event(&start_event)).await.is_err() {
                            return;
                        }
                        is_first = false;
                    }

                    // Handle text content
                    if let Some(text) =
                        delta
                            .get("content")
                            .and_then(|c| if c.is_null() { None } else { c.as_str() })
                    {
                        if !text.is_empty() {
                            // Open text block if needed
                            if text_block_index.is_none() {
                                let idx = next_block_index;
                                next_block_index += 1;
                                text_block_index = Some(idx);

                                let block_start = serde_json::json!({
                                    "type": "content_block_start",
                                    "index": idx,
                                    "content_block": { "type": "text", "text": "" }
                                });
                                if sender.send_data(sse_event(&block_start)).await.is_err() {
                                    return;
                                }
                            }

                            accumulated_content.push_str(text);
                            let delta_event = serde_json::json!({
                                "type": "content_block_delta",
                                "index": text_block_index.unwrap(),
                                "delta": { "type": "text_delta", "text": text }
                            });
                            if sender.send_data(sse_event(&delta_event)).await.is_err() {
                                return;
                            }
                        }
                    }

                    // Handle tool calls
                    if let Some(tool_calls) = delta.get("tool_calls").and_then(|tc| tc.as_array()) {
                        // Close text block before tool blocks
                        if let Some(idx) = text_block_index.take() {
                            let stop = serde_json::json!(
                                {"type": "content_block_stop", "index": idx}
                            );
                            if sender.send_data(sse_event(&stop)).await.is_err() {
                                return;
                            }
                        }

                        for tc in tool_calls {
                            let tc_index =
                                tc.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize;

                            // New tool call (has id + function.name)
                            if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
                                let name = tc
                                    .get("function")
                                    .and_then(|f| f.get("name"))
                                    .and_then(|n| n.as_str())
                                    .unwrap_or("");

                                let idx = next_block_index;
                                next_block_index += 1;
                                tool_blocks.insert(tc_index, idx);

                                let block_start = serde_json::json!({
                                    "type": "content_block_start",
                                    "index": idx,
                                    "content_block": {
                                        "type": "tool_use",
                                        "id": id,
                                        "name": name,
                                        "input": {}
                                    }
                                });
                                if sender.send_data(sse_event(&block_start)).await.is_err() {
                                    return;
                                }
                            }

                            // Argument delta
                            if let Some(args) = tc
                                .get("function")
                                .and_then(|f| f.get("arguments"))
                                .and_then(|a| a.as_str())
                            {
                                if !args.is_empty() {
                                    if let Some(&idx) = tool_blocks.get(&tc_index) {
                                        let delta_event = serde_json::json!({
                                            "type": "content_block_delta",
                                            "index": idx,
                                            "delta": {
                                                "type": "input_json_delta",
                                                "partial_json": args
                                            }
                                        });
                                        if sender.send_data(sse_event(&delta_event)).await.is_err()
                                        {
                                            return;
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Handle finish
                    if has_finish {
                        // Close text block
                        if let Some(idx) = text_block_index.take() {
                            let stop = serde_json::json!(
                                {"type": "content_block_stop", "index": idx}
                            );
                            if sender.send_data(sse_event(&stop)).await.is_err() {
                                return;
                            }
                        }
                        // Close all tool blocks
                        let mut tool_indices: Vec<usize> = tool_blocks.values().copied().collect();
                        tool_indices.sort();
                        for idx in tool_indices {
                            let stop = serde_json::json!(
                                {"type": "content_block_stop", "index": idx}
                            );
                            if sender.send_data(sse_event(&stop)).await.is_err() {
                                return;
                            }
                        }

                        let reason = finish_reason
                            .and_then(|fr| fr.as_str())
                            .unwrap_or("end_turn");
                        let stop_reason = match reason {
                            "stop" => "end_turn",
                            "length" => "max_tokens",
                            "tool_calls" => "tool_use",
                            _ => reason,
                        };
                        let output_tokens = accumulated_content.split_whitespace().count() as u64;

                        let delta_event = serde_json::json!({
                            "type": "message_delta",
                            "delta": {
                                "stop_reason": stop_reason,
                                "stop_sequence": serde_json::Value::Null
                            },
                            "usage": { "output_tokens": output_tokens }
                        });
                        if sender.send_data(sse_event(&delta_event)).await.is_err() {
                            return;
                        }

                        let final_stop = serde_json::json!({"type": "message_stop"});
                        if sender.send_data(sse_event(&final_stop)).await.is_err() {
                            return;
                        }
                        return;
                    }
                }
            }
            Err(e) => {
                log::error!("Stream error: {e}");
                break;
            }
        }
    }
    log::debug!("Streaming complete (Anthropic format)");
}

#[cfg(test)]
mod tests {
    use super::{is_insecure_public_bind, map_bind_error};
    use std::net::SocketAddr;

    #[test]
    fn loopback_never_warns() {
        for host in ["127.0.0.1", "localhost", "::1"] {
            assert!(!is_insecure_public_bind(host, ""), "{host} should be safe");
            assert!(!is_insecure_public_bind(host, "secret"));
        }
    }

    #[test]
    fn public_bind_without_key_warns() {
        assert!(is_insecure_public_bind("0.0.0.0", ""));
        assert!(is_insecure_public_bind("192.168.1.10", ""));
    }

    #[test]
    fn public_bind_with_key_is_ok() {
        assert!(!is_insecure_public_bind("0.0.0.0", "secret"));
        assert!(!is_insecure_public_bind("192.168.1.10", "secret"));
    }

    #[test]
    fn addr_in_use_maps_to_actionable_message() {
        let addr: SocketAddr = "127.0.0.1:1337".parse().unwrap();
        let err = std::io::Error::new(std::io::ErrorKind::AddrInUse, "Address already in use");
        let msg = map_bind_error(addr, err).to_string();
        assert!(msg.contains("1337"), "should name the port: {msg}");
        assert!(
            msg.contains("already in use") && msg.contains("process"),
            "should explain the leftover-process remedy: {msg}"
        );
    }

    #[test]
    fn non_addr_in_use_error_passes_through() {
        let addr: SocketAddr = "127.0.0.1:1337".parse().unwrap();
        let err = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied");
        let msg = map_bind_error(addr, err).to_string();
        assert!(msg.contains("denied"), "should keep the original error: {msg}");
    }
}
