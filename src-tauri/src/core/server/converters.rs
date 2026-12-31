//! The API server takes OpenAI's chat/completions, and a provider may want Anthropic's
//! `/v1/messages`, which is one of its settings. Then the request and the answer are
//! translated here.

use crate::core::sse::Event;
use serde_json::{json, Value};
use std::collections::HashMap;

/// Whether what the user has set for a provider is Anthropic's format.
pub fn is_anthropic(api_type: Option<&str>) -> bool {
    api_type == Some("anthropic")
}

/// Per-stream translation state threaded across `convert_stream_event` calls.
#[derive(Debug, Default)]
pub struct StreamState {
    pub id: String,
    pub model: String,
    pub created: i64,
    pub role_sent: bool,
    pub saw_tool_call: bool,
    /// native item/call id -> chat tool_calls array index.
    pub tool_index: HashMap<String, usize>,
    pub next_tool_index: usize,
    pub finished: bool,
    /// Prompt tokens captured early (Anthropic sends them in `message_start`).
    pub input_tokens: i64,
    /// Cache read/write tokens, also in `message_start`. Kept beside
    /// `input_tokens` so the terminal `message_delta` can fold them into the
    /// chat-shaped usage. `None` when the upstream has said nothing about
    /// caching so far, `Some(0)` when it reported a cold prefix: the console's
    /// cache readout alarms on that zero, so the two must not collapse here.
    pub cache_read_tokens: Option<i64>,
    pub cache_write_tokens: Option<i64>,
}

/// An image carried by an OpenAI `image_url` content part, in the two forms
/// every native API distinguishes: inline bytes, or a URL the provider fetches.
#[derive(Debug, PartialEq)]
enum ImageSource<'a> {
    Base64 { mime: &'a str, data: &'a str },
    Url(&'a str),
}

/// The images of a chat message `content`, in order. A malformed part is
/// skipped, the same way [`message_text`] skips any part it cannot read.
fn message_images(content: &Value) -> Vec<ImageSource<'_>> {
    let Value::Array(parts) = content else {
        return Vec::new();
    };
    parts
        .iter()
        .filter(|p| p.get("type").and_then(|t| t.as_str()) == Some("image_url"))
        .filter_map(|p| p.get("image_url")?.get("url")?.as_str())
        .filter_map(|url| match url.strip_prefix("data:") {
            Some(rest) => {
                let (mime, data) = rest.split_once(";base64,")?;
                (!mime.is_empty() && !data.is_empty()).then_some(ImageSource::Base64 { mime, data })
            }
            None => Some(ImageSource::Url(url)),
        })
        .collect()
}

/// Extract plain text from a chat message `content` (string or content-part array).
fn message_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

/// Anthropic requires a `max_tokens`; chat/completions may omit it.
const ANTHROPIC_DEFAULT_MAX_TOKENS: i64 = 4096;

/// Rough lower bound, in characters, on a prefix Anthropic will actually cache
/// (~1024 tokens at 4 chars/token, matching the `estimate_token_count`
/// heuristic used elsewhere). A `cache_control` breakpoint on a block smaller
/// than this is a no-op Anthropic ignores, so the converter skips it -- which
/// also avoids marking the small volatile block promoted to index 0 on a bare
/// child run that has no stable prompt.
const ANTHROPIC_MIN_CACHEABLE_CHARS: usize = 4096;

/// The path behind the base URL, which has the version: `https://api.anthropic.com/v1`.
pub const ANTHROPIC_PATH: &str = "/messages";

/// What every request has to carry, unless the user has set it.
pub const ANTHROPIC_VERSION: (&str, &str) = ("anthropic-version", "2023-06-01");

/// Translates between the two formats.
#[derive(Debug, Default, Clone, Copy)]
pub struct Anthropic;

impl Anthropic {
    /// The `system` field, with a mark behind the first block, where the prompt is that
    /// stays the same, so that it is cached.
    fn system_value(blocks: Vec<String>) -> Value {
        let blocks = blocks.into_iter().enumerate().map(|(i, text)| {
            let mark = i == 0 && text.len() >= ANTHROPIC_MIN_CACHEABLE_CHARS;
            let mut block = json!({ "type": "text", "text": text });
            if mark {
                block["cache_control"] = json!({ "type": "ephemeral" });
            }
            block
        });
        Value::Array(blocks.collect())
    }
}

fn map_anthropic_finish(reason: &str, saw_tool: bool) -> &'static str {
    if saw_tool {
        return "tool_calls";
    }
    match reason {
        "max_tokens" => "length",
        "tool_use" => "tool_calls",
        "refusal" => "content_filter",
        _ => "stop",
    }
}

fn anthropic_usage(
    input_tokens: i64,
    cache_read: Option<i64>,
    cache_write: Option<i64>,
    output_tokens: i64,
) -> Value {
    // Anthropic's `input_tokens` excludes both cache figures, whereas
    // chat/completions `prompt_tokens` includes them (genai normalises the same
    // way). Without this the prompt count silently shrinks by the cached prefix
    // the moment caching is enabled, and the cache read/write never reach
    // `Usage`.
    //
    // Emission is keyed on the upstream *having reported* the counter, not on it
    // being non-zero: `cache_read_input_tokens: 0` is a cold prefix -- the state
    // the console's cache readout draws in red -- and folding it into the same
    // "no field" branch as a provider that never mentions caching is what made
    // that alarm invisible. A response with no cache fields still emits none, so
    // a no-cache provider stays byte-identical to before.
    let prompt = input_tokens + cache_read.unwrap_or(0) + cache_write.unwrap_or(0);
    let mut usage = json!({
        "prompt_tokens": prompt,
        "completion_tokens": output_tokens,
        "total_tokens": prompt + output_tokens,
    });
    if let Some(read) = cache_read {
        usage["prompt_tokens_details"] = json!({ "cached_tokens": read });
    }
    if let Some(write) = cache_write {
        usage["cache_creation_input_tokens"] = json!(write);
    }
    usage
}

/// Read Anthropic's two cache counters from a `usage` object (`message_start`
/// for the stream, the top-level `usage` for a non-stream response). `None` when
/// the field is absent -- keep that apart from a reported `0`, which the
/// readout needs to tell a cold prefix from a silent provider. A negative count
/// is not a report, so it reads as absent and leaves the prompt sum untouched.
fn anthropic_cache_tokens(usage: Option<&Value>) -> (Option<i64>, Option<i64>) {
    let counter = |key: &str| {
        usage
            .and_then(|u| u.get(key))
            .and_then(|v| v.as_i64())
            .filter(|v| *v >= 0)
    };
    (
        counter("cache_read_input_tokens"),
        counter("cache_creation_input_tokens"),
    )
}

/// A content-part array as Anthropic blocks: the text first, then each image.
fn anthropic_blocks(content: &Value, images: Vec<ImageSource<'_>>) -> Vec<Value> {
    let text = message_text(content);
    let mut blocks = Vec::with_capacity(images.len() + 1);
    if !text.is_empty() {
        blocks.push(json!({"type": "text", "text": text}));
    }
    blocks.extend(images.into_iter().map(|image| match image {
        ImageSource::Base64 { mime, data } => json!({
            "type": "image",
            "source": {"type": "base64", "media_type": mime, "data": data},
        }),
        ImageSource::Url(url) => json!({
            "type": "image",
            "source": {"type": "url", "url": url},
        }),
    }));
    blocks
}

/// Append `blocks` to the last message when it shares `role`, else start a new
/// one. Anthropic rejects consecutive same-role messages, so tool results and
/// adjacent turns must be merged.
fn push_merged(messages: &mut Vec<Value>, role: &str, blocks: Vec<Value>) {
    if blocks.is_empty() {
        return;
    }
    if let Some(last) = messages.last_mut() {
        if last.get("role").and_then(|r| r.as_str()) == Some(role) {
            if let Some(arr) = last.get_mut("content").and_then(|c| c.as_array_mut()) {
                arr.extend(blocks);
                return;
            }
        }
    }
    messages.push(json!({"role": role, "content": blocks}));
}

impl Anthropic {
    /// A request to chat/completions as one to `/messages`.
    pub fn convert_request(&self, body: &Value) -> Value {
        let mut out = json!({});
        if let Some(model) = body.get("model") {
            out["model"] = model.clone();
        }
        let max_tokens = body
            .get("max_tokens")
            .or_else(|| body.get("max_completion_tokens"))
            .and_then(|v| v.as_i64())
            .unwrap_or(ANTHROPIC_DEFAULT_MAX_TOKENS);
        out["max_tokens"] = json!(max_tokens);
        for key in ["temperature", "top_p", "top_k", "stream"] {
            if let Some(v) = body.get(key) {
                out[key] = v.clone();
            }
        }
        match body.get("stop") {
            Some(Value::String(one)) => out["stop_sequences"] = json!([one]),
            Some(Value::Array(all)) => out["stop_sequences"] = json!(all),
            _ => {}
        }

        let mut system: Vec<String> = Vec::new();
        let mut messages: Vec<Value> = Vec::new();
        if let Some(msgs) = body.get("messages").and_then(|m| m.as_array()) {
            for msg in msgs {
                let role = msg.get("role").and_then(|r| r.as_str()).unwrap_or("user");
                let content = msg.get("content").cloned().unwrap_or(Value::Null);
                match role {
                    "system" | "developer" => system.push(message_text(&content)),
                    "assistant" => {
                        let mut blocks: Vec<Value> = Vec::new();
                        let text = message_text(&content);
                        if !text.is_empty() {
                            blocks.push(json!({"type": "text", "text": text}));
                        }
                        if let Some(calls) = msg.get("tool_calls").and_then(|c| c.as_array()) {
                            for call in calls {
                                let func = call.get("function");
                                let args_str = func
                                    .and_then(|f| f.get("arguments"))
                                    .and_then(|a| a.as_str())
                                    .unwrap_or("{}");
                                let input: Value = serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
                                blocks.push(json!({
                                    "type": "tool_use",
                                    "id": call.get("id").cloned().unwrap_or(Value::Null),
                                    "name": func.and_then(|f| f.get("name")).cloned().unwrap_or(Value::Null),
                                    "input": input,
                                }));
                            }
                        }
                        push_merged(&mut messages, "assistant", blocks);
                    }
                    "tool" => {
                        // A result with images uses the block-list form of
                        // `tool_result.content`, which is where Anthropic reads
                        // a tool's media; a text-only one stays a string.
                        let images = message_images(&content);
                        let result = if images.is_empty() {
                            json!(message_text(&content))
                        } else {
                            Value::Array(anthropic_blocks(&content, images))
                        };
                        push_merged(
                            &mut messages,
                            "user",
                            vec![json!({
                                "type": "tool_result",
                                "tool_use_id": msg.get("tool_call_id").cloned().unwrap_or(Value::Null),
                                "content": result,
                            })],
                        );
                    }
                    _ => {
                        let images = message_images(&content);
                        let blocks = if images.is_empty() {
                            vec![json!({"type": "text", "text": message_text(&content)})]
                        } else {
                            anthropic_blocks(&content, images)
                        };
                        push_merged(&mut messages, "user", blocks);
                    }
                }
            }
        }
        out["messages"] = json!(messages);
        if !system.is_empty() {
            out["system"] = Self::system_value(system);
        }

        if let Some(tools) = body.get("tools").and_then(|t| t.as_array()) {
            let mut mapped: Vec<Value> = tools
                .iter()
                .filter_map(|t| {
                    let func = t.get("function")?;
                    Some(json!({
                        "name": func.get("name").cloned().unwrap_or(Value::Null),
                        "description": func.get("description").cloned().unwrap_or(Value::Null),
                        "input_schema": func.get("parameters").cloned().unwrap_or(json!({"type": "object"})),
                    }))
                })
                .collect();
            if !mapped.is_empty() {
                // Tools sit at the head of Anthropic's cache prefix and are
                // stable for the whole session, so a breakpoint on the last one
                // caches the entire tool schema.
                if let Some(last) = mapped.last_mut() {
                    last["cache_control"] = json!({ "type": "ephemeral" });
                }
                out["tools"] = json!(mapped);
            }
        }
        if let Some(tc) = body.get("tool_choice") {
            out["tool_choice"] = match tc.as_str() {
                Some("none") => json!({"type": "none"}),
                Some("required") => json!({"type": "any"}),
                Some("auto") => json!({"type": "auto"}),
                _ => {
                    // {"type":"function","function":{"name":...}} -> {"type":"tool","name":...}
                    match tc.get("function").and_then(|f| f.get("name")) {
                        Some(name) => json!({"type": "tool", "name": name}),
                        None => json!({"type": "auto"}),
                    }
                }
            };
        }

        out
    }

    /// An answer as one of chat/completions.
    pub fn convert_response(&self, upstream: &Value) -> Value {
        let mut content = String::new();
        let mut reasoning = String::new();
        let mut tool_calls: Vec<Value> = Vec::new();

        if let Some(blocks) = upstream.get("content").and_then(|c| c.as_array()) {
            for block in blocks {
                match block.get("type").and_then(|t| t.as_str()) {
                    Some("text") => {
                        if let Some(t) = block.get("text").and_then(|t| t.as_str()) {
                            content.push_str(t);
                        }
                    }
                    Some("thinking") => {
                        if let Some(t) = block.get("thinking").and_then(|t| t.as_str()) {
                            reasoning.push_str(t);
                        }
                    }
                    Some("tool_use") => {
                        let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
                        tool_calls.push(json!({
                            "id": block.get("id").cloned().unwrap_or(Value::Null),
                            "type": "function",
                            "function": {
                                "name": block.get("name").cloned().unwrap_or(Value::Null),
                                "arguments": serde_json::to_string(&input).unwrap_or_default(),
                            }
                        }));
                    }
                    _ => {}
                }
            }
        }

        let mut message = json!({"role": "assistant"});
        let saw_tool = !tool_calls.is_empty();
        message["content"] = if content.is_empty() && saw_tool {
            Value::Null
        } else {
            json!(content)
        };
        if !reasoning.is_empty() {
            message["reasoning_content"] = json!(reasoning);
        }
        if saw_tool {
            message["tool_calls"] = json!(tool_calls);
        }
        let finish_reason = map_anthropic_finish(
            upstream.get("stop_reason").and_then(|r| r.as_str()).unwrap_or("end_turn"),
            saw_tool,
        );
        let usage = upstream.get("usage");
        let input_tokens = usage.and_then(|u| u.get("input_tokens")).and_then(|v| v.as_i64()).unwrap_or(0);
        let output_tokens = usage.and_then(|u| u.get("output_tokens")).and_then(|v| v.as_i64()).unwrap_or(0);
        let (cache_read, cache_write) = anthropic_cache_tokens(usage);

        json!({
            "id": upstream.get("id").cloned().unwrap_or_else(|| json!("chatcmpl-proxy")),
            "object": "chat.completion",
            "created": 0,
            "model": upstream.get("model").cloned().unwrap_or(Value::Null),
            "choices": [{
                "index": 0,
                "message": message,
                "finish_reason": finish_reason,
            }],
            "usage": anthropic_usage(input_tokens, cache_read, cache_write, output_tokens),
        })
    }

    /// One event as any number of `data:` lines of chat/completions, or `[DONE]`.
    pub(crate) fn convert_stream_event(&self, event: &Event, state: &mut StreamState) -> Vec<String> {
        if event.data == "[DONE]" || state.finished {
            return Vec::new();
        }
        let data: Value = match serde_json::from_str(&event.data) {
            Ok(v) => v,
            Err(_) => return Vec::new(),
        };
        let kind = if event.kind == "message" {
            data.get("type").and_then(|t| t.as_str()).unwrap_or("")
        } else {
            event.kind.as_str()
        };

        let mut out: Vec<String> = Vec::new();
        match kind {
            "message_start" => {
                if let Some(msg) = data.get("message") {
                    if let Some(id) = msg.get("id").and_then(|v| v.as_str()) {
                        state.id = id.to_string();
                    }
                    if let Some(model) = msg.get("model").and_then(|v| v.as_str()) {
                        state.model = model.to_string();
                    }
                    if let Some(t) = msg.get("usage").and_then(|u| u.get("input_tokens")).and_then(|v| v.as_i64()) {
                        state.input_tokens = t;
                    }
                    let (read, write) = anthropic_cache_tokens(msg.get("usage"));
                    state.cache_read_tokens = read;
                    state.cache_write_tokens = write;
                }
            }
            "content_block_start" => {
                let block = data.get("content_block");
                let block_type = block.and_then(|b| b.get("type")).and_then(|t| t.as_str());
                push_role_chunk(state, &mut out);
                if block_type == Some("tool_use") {
                    let block_index = data.get("index").and_then(|v| v.as_i64()).unwrap_or(0).to_string();
                    let idx = state.next_tool_index;
                    state.next_tool_index += 1;
                    state.tool_index.insert(block_index, idx);
                    state.saw_tool_call = true;
                    out.push(chunk_str(
                        state,
                        json!({"tool_calls": [{
                            "index": idx,
                            "id": block.and_then(|b| b.get("id")).cloned().unwrap_or(Value::Null),
                            "type": "function",
                            "function": {
                                "name": block.and_then(|b| b.get("name")).cloned().unwrap_or(Value::Null),
                                "arguments": "",
                            }
                        }]}),
                        None,
                    ));
                }
            }
            "content_block_delta" => {
                let delta = data.get("delta");
                match delta.and_then(|d| d.get("type")).and_then(|t| t.as_str()) {
                    Some("text_delta") => {
                        if let Some(text) = delta.and_then(|d| d.get("text")).and_then(|t| t.as_str()) {
                            push_role_chunk(state, &mut out);
                            out.push(chunk_str(state, json!({"content": text}), None));
                        }
                    }
                    Some("thinking_delta") => {
                        if let Some(text) = delta.and_then(|d| d.get("thinking")).and_then(|t| t.as_str()) {
                            push_role_chunk(state, &mut out);
                            out.push(chunk_str(state, json!({"reasoning_content": text}), None));
                        }
                    }
                    Some("input_json_delta") => {
                        let block_index = data.get("index").and_then(|v| v.as_i64()).unwrap_or(0).to_string();
                        let idx = *state.tool_index.get(&block_index).unwrap_or(&0);
                        if let Some(partial) = delta.and_then(|d| d.get("partial_json")).and_then(|t| t.as_str()) {
                            out.push(chunk_str(
                                state,
                                json!({"tool_calls": [{"index": idx, "function": {"arguments": partial}}]}),
                                None,
                            ));
                        }
                    }
                    _ => {}
                }
            }
            "message_delta" => {
                // Carries the terminal stop_reason + cumulative output tokens.
                let reason = data
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(|r| r.as_str())
                    .unwrap_or("end_turn");
                let finish = map_anthropic_finish(reason, state.saw_tool_call);
                let output_tokens = data
                    .get("usage")
                    .and_then(|u| u.get("output_tokens"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let usage = anthropic_usage(
                    state.input_tokens,
                    state.cache_read_tokens,
                    state.cache_write_tokens,
                    output_tokens,
                );
                out.push(chunk_str_with_usage(state, json!({}), Some(finish), Some(&usage)));
                out.push("[DONE]".to_string());
                state.finished = true;
            }
            _ => {}
        }
        out
    }
}

fn push_role_chunk(state: &mut StreamState, out: &mut Vec<String>) {
    if !state.role_sent {
        state.role_sent = true;
        out.push(chunk_str(state, json!({"role": "assistant"}), None));
    }
}

fn chunk_str(state: &StreamState, delta: Value, finish: Option<&str>) -> String {
    json!({
        "id": non_empty(&state.id, "chatcmpl-proxy"),
        "object": "chat.completion.chunk",
        "created": state.created,
        "model": state.model,
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    })
    .to_string()
}

/// Build a finish chunk. `usage` is already chat-shaped (`prompt_tokens` etc.).
fn chunk_str_with_usage(
    state: &StreamState,
    delta: Value,
    finish: Option<&str>,
    usage: Option<&Value>,
) -> String {
    let mut chunk = json!({
        "id": non_empty(&state.id, "chatcmpl-proxy"),
        "object": "chat.completion.chunk",
        "created": state.created,
        "model": state.model,
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    });
    if let Some(u) = usage {
        chunk["usage"] = u.clone();
    }
    chunk.to_string()
}

fn non_empty(s: &str, fallback: &str) -> String {
    if s.is_empty() {
        fallback.to_string()
    } else {
        s.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_images_reads_inline_and_remote_images_and_skips_the_rest() {
        let content = json!([
            {"type": "text", "text": "a"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
            {"type": "image_url", "image_url": {"url": "https://x.test/a.jpg"}},
            {"type": "image_url", "image_url": {"url": "data:image/png,notbase64"}},
            {"type": "image_url"},
            {"type": "input_audio"}
        ]);
        assert_eq!(
            message_images(&content),
            vec![
                ImageSource::Base64 { mime: "image/png", data: "AAAA" },
                ImageSource::Url("https://x.test/a.jpg"),
            ]
        );
        assert!(message_images(&json!("plain")).is_empty());
    }

}

#[cfg(test)]
mod anthropic_messages_tests {
    use super::*;

    fn conv() -> Anthropic {
        Anthropic
    }

    /// A stable system prompt large enough to clear `ANTHROPIC_MIN_CACHEABLE_CHARS`
    /// so the cache breakpoint is actually placed.
    fn big_system() -> String {
        "S".repeat(ANTHROPIC_MIN_CACHEABLE_CHARS + 100)
    }


    #[test]
    fn request_maps_system_messages_and_default_max_tokens() {
        let body = json!({
            "model": "claude-sonnet-4",
            "messages": [
                {"role": "system", "content": "be brief"},
                {"role": "user", "content": "hi"}
            ]
        });
        let out = conv().convert_request(&body);
        assert_eq!(out["model"], json!("claude-sonnet-4"));
        // A tiny system prompt is below Anthropic's min cacheable size, so it is
        // emitted as a block array with no breakpoint.
        assert_eq!(out["system"], json!([{"type": "text", "text": "be brief"}]));
        assert_eq!(out["max_tokens"], json!(ANTHROPIC_DEFAULT_MAX_TOKENS));
        assert_eq!(
            out["messages"],
            json!([{"role": "user", "content": [{"type": "text", "text": "hi"}]}])
        );
    }

    /// The reviewer's probe, inverted: a tool's image lands inside its
    /// `tool_result`, a user image as an `image` block, and the tool and user
    /// turns still coalesce into one user message.
    #[test]
    fn request_carries_tool_and_user_images() {
        let body = json!({
            "model": "claude-sonnet-4",
            "messages": [
                {"role": "user", "content": "go"},
                {"role": "assistant", "content": "", "tool_calls": [
                    {"id": "call_1", "type": "function", "function": {"name": "host__camera", "arguments": "{}"}}
                ]},
                {"role": "tool", "tool_call_id": "call_1", "content": [
                    {"type": "text", "text": "front camera"},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}
                ]},
                {"role": "user", "content": [
                    {"type": "text", "text": "what is this"},
                    {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,BBBB"}}
                ]}
            ]
        });
        let msgs = conv().convert_request(&body)["messages"].clone();
        assert_eq!(msgs.as_array().unwrap().len(), 3, "{msgs}");
        assert_eq!(
            msgs[2]["content"],
            json!([
                {"type": "tool_result", "tool_use_id": "call_1", "content": [
                    {"type": "text", "text": "front camera"},
                    {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AAAA"}}
                ]},
                {"type": "text", "text": "what is this"},
                {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": "BBBB"}}
            ])
        );
    }

    #[test]
    fn a_remote_image_is_a_url_source() {
        let body = json!({
            "model": "claude-sonnet-4",
            "messages": [{"role": "user", "content": [
                {"type": "image_url", "image_url": {"url": "https://x.test/a.jpg"}}
            ]}]
        });
        let msgs = conv().convert_request(&body)["messages"].clone();
        assert_eq!(
            msgs[0]["content"],
            json!([{"type": "image", "source": {"type": "url", "url": "https://x.test/a.jpg"}}])
        );
    }

    #[test]
    fn request_merges_consecutive_tool_results_into_one_user_message() {
        let body = json!({
            "model": "claude-sonnet-4",
            "max_tokens": 256,
            "messages": [
                {"role": "user", "content": "go"},
                {"role": "assistant", "content": "", "tool_calls": [
                    {"id": "a", "type": "function", "function": {"name": "f1", "arguments": "{\"x\":1}"}},
                    {"id": "b", "type": "function", "function": {"name": "f2", "arguments": "{}"}}
                ]},
                {"role": "tool", "tool_call_id": "a", "content": "r1"},
                {"role": "tool", "tool_call_id": "b", "content": "r2"}
            ]
        });
        let out = conv().convert_request(&body);
        assert_eq!(out["max_tokens"], json!(256));
        let msgs = out["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[1]["role"], json!("assistant"));
        assert_eq!(
            msgs[1]["content"],
            json!([
                {"type": "tool_use", "id": "a", "name": "f1", "input": {"x": 1}},
                {"type": "tool_use", "id": "b", "name": "f2", "input": {}}
            ])
        );
        // Both tool results merged into a single user message.
        assert_eq!(msgs[2]["role"], json!("user"));
        assert_eq!(
            msgs[2]["content"],
            json!([
                {"type": "tool_result", "tool_use_id": "a", "content": "r1"},
                {"type": "tool_result", "tool_use_id": "b", "content": "r2"}
            ])
        );
    }

    #[test]
    fn request_maps_tools_and_tool_choice() {
        let body = json!({
            "model": "c",
            "messages": [],
            "tools": [{"type": "function", "function": {"name": "f", "description": "d", "parameters": {"type": "object"}}}],
            "tool_choice": "required"
        });
        let out = conv().convert_request(&body);
        assert_eq!(
            out["tools"],
            json!([{
                "name": "f",
                "description": "d",
                "input_schema": {"type": "object"},
                "cache_control": {"type": "ephemeral"}
            }])
        );
        assert_eq!(out["tool_choice"], json!({"type": "any"}));
    }

    #[test]
    fn cache_breakpoint_lands_on_the_stable_block_only() {
        // The agent's shape after #340/#343: stable prompt, volatile per-turn
        // block, compaction summary -- all system messages. Only the stable
        // first block may carry the breakpoint; volatile and summary change and
        // must stay uncached.
        let stable = big_system();
        let body = json!({
            "model": "claude-sonnet-4",
            "messages": [
                {"role": "system", "content": stable},
                {"role": "system", "content": "Today's date is 2026-09-16."},
                {"role": "system", "content": "[Summary of earlier conversation, condensed to save context]\n\nx"},
                {"role": "user", "content": "hi"}
            ]
        });
        let sys = conv().convert_request(&body)["system"].as_array().unwrap().clone();
        assert_eq!(sys.len(), 3);
        assert_eq!(sys[0]["text"], json!(stable));
        assert_eq!(sys[0]["cache_control"], json!({"type": "ephemeral"}));
        assert!(sys[1].get("cache_control").is_none());
        assert!(sys[2].get("cache_control").is_none());
    }

    #[test]
    fn anthropic_cached_system_block_is_byte_identical_across_turns() {
        // #344: the cached block (system[0], carrying cache_control) must be
        // byte-for-byte identical across turns for Anthropic's cache to hit,
        // even as the volatile block and conversation change.
        let stable = big_system();
        let turn1 = json!({
            "model": "claude-sonnet-4",
            "messages": [
                {"role": "system", "content": stable},
                {"role": "system", "content": "Today's date is 2026-09-16."},
                {"role": "user", "content": "first"}
            ]
        });
        let turn2 = json!({
            "model": "claude-sonnet-4",
            "messages": [
                {"role": "system", "content": stable},
                {"role": "system", "content": "Today's date is 2026-09-17.\n\nrecalled note"},
                {"role": "user", "content": "first"},
                {"role": "assistant", "content": "reply"},
                {"role": "user", "content": "second"}
            ]
        });
        let block1 = conv().convert_request(&turn1)["system"][0].clone();
        let block2 = conv().convert_request(&turn2)["system"][0].clone();
        assert_eq!(
            serde_json::to_string(&block1).unwrap(),
            serde_json::to_string(&block2).unwrap()
        );
        assert_eq!(block1["cache_control"], json!({"type": "ephemeral"}));
    }

    #[test]
    fn request_maps_named_tool_choice() {
        let body = json!({
            "model": "c",
            "messages": [],
            "tool_choice": {"type": "function", "function": {"name": "pick"}}
        });
        let out = conv().convert_request(&body);
        assert_eq!(out["tool_choice"], json!({"type": "tool", "name": "pick"}));
    }

    #[test]
    fn response_maps_text_thinking_tool_use_and_usage() {
        let upstream = json!({
            "id": "msg_1",
            "model": "claude-sonnet-4",
            "content": [
                {"type": "thinking", "thinking": "hmm"},
                {"type": "text", "text": "hello"},
                {"type": "tool_use", "id": "tu_1", "name": "f", "input": {"a": 1}}
            ],
            "stop_reason": "tool_use",
            "usage": {"input_tokens": 12, "output_tokens": 6}
        });
        let out = conv().convert_response(&upstream);
        let choice = &out["choices"][0];
        assert_eq!(choice["message"]["content"], json!("hello"));
        assert_eq!(choice["message"]["reasoning_content"], json!("hmm"));
        assert_eq!(choice["finish_reason"], json!("tool_calls"));
        let tc = &choice["message"]["tool_calls"][0];
        assert_eq!(tc["id"], json!("tu_1"));
        assert_eq!(tc["function"]["arguments"], json!("{\"a\":1}"));
        assert_eq!(out["usage"], json!({"prompt_tokens": 12, "completion_tokens": 6, "total_tokens": 18}));
    }

    fn ev(kind: &str, data: Value) -> Event {
        Event { kind: kind.to_string(), data: data.to_string() }
    }

    #[test]
    fn stream_full_sequence() {
        let c = conv();
        let mut state = StreamState::default();
        c.convert_stream_event(
            &ev("message_start", json!({"message": {"id": "msg_1", "model": "claude-sonnet-4", "usage": {"input_tokens": 10}}})),
            &mut state,
        );
        let block = c.convert_stream_event(
            &ev("content_block_start", json!({"index": 0, "content_block": {"type": "text"}})),
            &mut state,
        );
        // role chunk on first content block
        assert_eq!(block.len(), 1);
        let role: Value = serde_json::from_str(&block[0]).unwrap();
        assert_eq!(role["choices"][0]["delta"]["role"], json!("assistant"));
        assert_eq!(role["id"], json!("msg_1"));

        let text = c.convert_stream_event(
            &ev("content_block_delta", json!({"index": 0, "delta": {"type": "text_delta", "text": "hi"}})),
            &mut state,
        );
        assert_eq!(text.len(), 1);
        let content: Value = serde_json::from_str(&text[0]).unwrap();
        assert_eq!(content["choices"][0]["delta"]["content"], json!("hi"));

        let reasoning = c.convert_stream_event(
            &ev("content_block_delta", json!({"index": 0, "delta": {"type": "thinking_delta", "thinking": "why"}})),
            &mut state,
        );
        let r: Value = serde_json::from_str(&reasoning[0]).unwrap();
        assert_eq!(r["choices"][0]["delta"]["reasoning_content"], json!("why"));

        let done = c.convert_stream_event(
            &ev("message_delta", json!({"delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 5}})),
            &mut state,
        );
        assert_eq!(done.len(), 2);
        let finish: Value = serde_json::from_str(&done[0]).unwrap();
        assert_eq!(finish["choices"][0]["finish_reason"], json!("stop"));
        assert_eq!(finish["usage"], json!({"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}));
        assert_eq!(done[1], "[DONE]");
        assert!(state.finished);
    }

    #[test]
    fn stream_folds_cache_tokens_into_prompt_tokens() {
        // Anthropic reports cache read/write in message_start, excluded from
        // input_tokens. The chat-shaped usage must add them back into
        // prompt_tokens.
        let c = conv();
        let mut state = StreamState::default();
        c.convert_stream_event(
            &ev(
                "message_start",
                json!({"message": {"id": "m", "model": "claude-sonnet-4", "usage": {
                    "input_tokens": 10,
                    "cache_read_input_tokens": 80,
                    "cache_creation_input_tokens": 40
                }}}),
            ),
            &mut state,
        );
        let done = c.convert_stream_event(
            &ev("message_delta", json!({"delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 5}})),
            &mut state,
        );
        let usage: Value = serde_json::from_str(&done[0]).unwrap();
        let usage = &usage["usage"];
        assert_eq!(usage["prompt_tokens"], json!(130));
        assert_eq!(usage["total_tokens"], json!(135));
        assert_eq!(usage["prompt_tokens_details"]["cached_tokens"], json!(80));
        assert_eq!(usage["cache_creation_input_tokens"], json!(40));

    }

    #[test]
    fn stream_reports_a_cold_prefix_as_a_zero_read() {
        // `cache_read_input_tokens: 0` is Anthropic saying the prefix was not
        // reused. Folded into the "no cache field" branch it rendered as "not
        // reported", hiding the one state the console's readout alarms on.
        let c = conv();
        let mut state = StreamState::default();
        c.convert_stream_event(
            &ev(
                "message_start",
                json!({"message": {"id": "m", "model": "claude-sonnet-4", "usage": {
                    "input_tokens": 100,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 40
                }}}),
            ),
            &mut state,
        );
        let done = c.convert_stream_event(
            &ev("message_delta", json!({"delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 5}})),
            &mut state,
        );
        let usage: Value = serde_json::from_str(&done[0]).unwrap();
        let usage = &usage["usage"];
        assert_eq!(usage["prompt_tokens"], json!(140));
        assert_eq!(usage["prompt_tokens_details"]["cached_tokens"], json!(0));

    }

    #[test]
    fn stream_omits_cache_fields_the_upstream_never_reported() {
        // The other half of the pair: an upstream that says nothing about
        // caching must yield `None`, not a fabricated zero.
        let c = conv();
        let mut state = StreamState::default();
        c.convert_stream_event(
            &ev(
                "message_start",
                json!({"message": {"id": "m", "model": "claude-sonnet-4", "usage": {"input_tokens": 100}}}),
            ),
            &mut state,
        );
        let done = c.convert_stream_event(
            &ev("message_delta", json!({"delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 5}})),
            &mut state,
        );
        let usage: Value = serde_json::from_str(&done[0]).unwrap();
        let usage = &usage["usage"];
        assert_eq!(usage["prompt_tokens"], json!(100), "no cache figures to add back");
        assert!(usage.get("prompt_tokens_details").is_none(), "{usage}");
        assert!(usage.get("cache_creation_input_tokens").is_none(), "{usage}");

    }

    #[test]
    fn stream_tool_use_emits_header_and_argument_deltas() {
        let c = conv();
        let mut state = StreamState::default();
        let start = c.convert_stream_event(
            &ev("content_block_start", json!({"index": 1, "content_block": {"type": "tool_use", "id": "tu_1", "name": "f"}})),
            &mut state,
        );
        // role chunk + tool header
        assert_eq!(start.len(), 2);
        let header: Value = serde_json::from_str(&start[1]).unwrap();
        let tc = &header["choices"][0]["delta"]["tool_calls"][0];
        assert_eq!(tc["index"], json!(0));
        assert_eq!(tc["id"], json!("tu_1"));
        assert_eq!(tc["function"]["name"], json!("f"));

        let arg = c.convert_stream_event(
            &ev("content_block_delta", json!({"index": 1, "delta": {"type": "input_json_delta", "partial_json": "{\"a\""}})),
            &mut state,
        );
        let arg_chunk: Value = serde_json::from_str(&arg[0]).unwrap();
        let atc = &arg_chunk["choices"][0]["delta"]["tool_calls"][0];
        assert_eq!(atc["index"], json!(0));
        assert_eq!(atc["function"]["arguments"], json!("{\"a\""));
    }
}
