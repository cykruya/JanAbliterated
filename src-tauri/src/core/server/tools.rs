//! Requests to the API server that are answered with the tools of the MCP servers: what the
//! model calls is run here, and it goes on with the results, until it has its answer.

use std::collections::HashMap;
use std::sync::Arc;

use hyper::StatusCode;
use reqwest::header::HeaderMap;
use reqwest::Client;
use serde_json::{json, Value};
use tauri_plugin_agent_tools::tools::{schema::running_call_schema, RUNNING_CALL_TOOL};
use tauri_plugin_llamacpp::state::LlamacppState;
use tokio::sync::Mutex;

use super::proxy::router_first_model;
use super::upstream::{
    collect_mcp_openai_tools, execute_mcp_tool_calls, extract_choice_message, extract_tool_calls,
    load_assistant_config, replace_system_prompt, upstream_for,
};
use crate::core::openai_schema::tools_for_the_engine;
use crate::core::mcp::{calls::Conversation, models::McpSettings};
use crate::core::state::{ProviderConfig, SharedMcpServers};

/// How often the model may call tools for one request that does not say so (`max_turns`).
const USUAL_TURNS: u64 = 8;

/// What the server answers with.
pub(super) struct WithTools<'a> {
    pub client: &'a Client,
    pub providers: &'a Mutex<HashMap<String, ProviderConfig>>,
    pub engine: &'a LlamacppState,
    pub mcp_servers: &'a SharedMcpServers,
    pub mcp_settings: &'a Arc<Mutex<McpSettings>>,
    pub data_folder: &'a str,
}

/// An answer that is none: its status and text.
type Refused = (StatusCode, String);

impl WithTools<'_> {
    /// The completion for `request`, one to chat/completions. All of it reaches the
    /// provider as it is, apart from `assistant_id`, an assistant whose instructions and
    /// model are to be used, and `max_turns`. The tools of the MCP servers are offered
    /// next to those of the client, and if the model calls one of the client's, the
    /// client gets the calls.
    pub async fn answer(&self, mut request: Value, headers: &HeaderMap) -> Result<Value, Refused> {
        let bad = |text: &str| (StatusCode::BAD_REQUEST, text.to_string());
        let body = request.as_object_mut().ok_or_else(|| bad("The body is no JSON object"))?;
        body.remove("stream");
        body.remove("stream_options");
        let turns = body.remove("max_turns").and_then(|v| v.as_u64()).unwrap_or(USUAL_TURNS);
        let assistant = body.remove("assistant_id");
        let Some(Value::Array(mut messages)) = body.remove("messages") else {
            return Err(bad("Missing required field 'messages'"));
        };

        let mut model = body.get("model").and_then(Value::as_str).map(str::to_string);
        if let Some(id) = assistant.as_ref().and_then(Value::as_str).filter(|id| !id.is_empty()) {
            let (instructions, its_model) =
                load_assistant_config(self.data_folder, id).map_err(|e| bad(&e))?;
            if let Some(instructions) = instructions {
                replace_system_prompt(&mut messages, &instructions);
            }
            model = model.or(its_model.filter(|model| !matches!(model.trim(), "" | "*")));
        }
        let model = match model {
            Some(model) => Some(model),
            None => router_first_model(self.engine, self.client).await,
        };
        let not_running = |text: String| (StatusCode::SERVICE_UNAVAILABLE, text);
        let model = model.ok_or_else(|| not_running("No model is running".into()))?;
        let upstream = upstream_for(&model, self.providers, self.engine).await.ok_or_else(|| {
            not_running(format!("No provider has the model '{model}', and the engine is not running"))
        })?;
        body.insert("model".into(), json!(upstream.model));

        // Those of the client keep their names.
        let names = |tools: &Value| -> Vec<String> {
            let name = |tool: &Value| tool["function"]["name"].as_str().map(str::to_string);
            tools.as_array().into_iter().flatten().filter_map(name).collect()
        };
        let theirs = body.get("tools").map(names).unwrap_or_default();
        let taken: Vec<&str> =
            theirs.iter().map(String::as_str).chain([RUNNING_CALL_TOOL]).collect();
        let (tools, calls_go_to) = collect_mcp_openai_tools(self.mcp_servers, self.mcp_settings, &taken)
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
        if !tools.is_empty() {
            let mut all = match body.remove("tools") {
                Some(Value::Array(tools)) => tools,
                _ => Vec::new(),
            };
            all.extend(tools);
            all.push(running_call_schema());
            body.insert("tools".into(), Value::Array(all));
        }

        // A call that takes long goes on until the answer to this request is there.
        let conversation = Conversation::new();
        let mut last = Value::Null;
        for _ in 0..turns.max(1) {
            body.insert("messages".into(), Value::Array(messages.clone()));
            let mut whole = Value::Object(body.clone());
            if upstream.engine {
                tools_for_the_engine(&mut whole);
            }
            let completion = upstream
                .complete(self.client, &whole, headers)
                .await
                .map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
            let calls = extract_tool_calls(&completion);
            let is_own = |call: &Value| {
                let name = call["function"]["name"].as_str().unwrap_or_default();
                name == RUNNING_CALL_TOOL || calls_go_to.contains_key(name)
            };
            if calls.is_empty() || !calls.iter().all(is_own) {
                return Ok(completion);
            }
            let content = extract_choice_message(&completion).map(|m| m["content"].clone());
            messages.push(json!({
                "role": "assistant",
                "content": content.unwrap_or_default(),
                "tool_calls": calls,
            }));
            let results = execute_mcp_tool_calls(
                &calls,
                &calls_go_to,
                self.mcp_servers,
                self.mcp_settings,
                conversation.caller(),
            )
            .await;
            messages.extend(results.into_iter().map(|(id, text)| {
                json!({ "role": "tool", "tool_call_id": id, "content": text })
            }));
            // It has called what it had to.
            if body.get("tool_choice").is_some_and(|choice| choice != "none") {
                body.remove("tool_choice");
            }
            last = completion;
        }
        let error = "max_turns reached while resolving tool calls";
        let answer = json!({ "error": error, "last_response": last });
        Err((StatusCode::UNPROCESSABLE_ENTITY, answer.to_string()))
    }
}
