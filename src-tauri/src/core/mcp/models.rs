use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Configuration parameters extracted from MCP server config
#[derive(Debug, Clone)]
pub struct McpServerConfig {
    pub transport_type: Option<String>,
    pub url: Option<String>,
    pub command: String,
    pub args: Vec<Value>,
    pub envs: serde_json::Map<String, Value>,
    pub timeout: Option<Duration>,
    pub headers: serde_json::Map<String, Value>,
}

/// Parse a raw `mcp_config.json` server entry into typed connection params.
pub fn extract_command_args(config: &Value) -> Option<McpServerConfig> {
    let obj = config.as_object()?;
    let url = obj.get("url").and_then(|u| u.as_str()).map(String::from);
    let transport_type = obj.get("type").and_then(|t| t.as_str()).map(String::from);
    let (command, args) = match transport_type.as_deref() {
        Some("http" | "sse") => {
            url.as_ref()?;
            (String::new(), Vec::new())
        }
        _ => (
            obj.get("command")?.as_str()?.to_string(),
            obj.get("args")?.as_array()?.clone(),
        ),
    };
    let timeout = obj
        .get("timeout")
        .and_then(|t| t.as_u64())
        // 0 means no limit, as everywhere in the settings.
        .filter(|seconds| *seconds > 0)
        .map(Duration::from_secs);
    let headers = obj
        .get("headers")
        .unwrap_or(&Value::Object(serde_json::Map::new()))
        .as_object()?
        .clone();
    let envs = obj
        .get("env")
        .unwrap_or(&Value::Object(serde_json::Map::new()))
        .as_object()?
        .clone();
    Some(McpServerConfig {
        timeout,
        transport_type,
        url,
        command,
        args,
        envs,
        headers,
    })
}

pub fn extract_active_status(config: &Value) -> Option<bool> {
    let obj = config.as_object()?;
    let active = obj.get("active")?.as_bool()?;
    Some(active)
}

fn default_tool_call_timeout_seconds() -> u64 {
    super::constants::DEFAULT_MCP_TOOL_CALL_TIMEOUT_SECS
}

fn default_list_tools_timeout_seconds() -> u64 {
    super::constants::DEFAULT_MCP_LIST_TOOLS_TIMEOUT_SECS
}

fn default_upload_timeout_seconds() -> u64 {
    super::constants::DEFAULT_MCP_UPLOAD_TIMEOUT_SECS
}

fn default_health_check_timeout_seconds() -> u64 {
    super::constants::DEFAULT_MCP_HEALTH_CHECK_TIMEOUT_SECS
}

fn default_health_check_interval_seconds() -> u64 {
    super::constants::DEFAULT_MCP_HEALTH_CHECK_INTERVAL_SECS
}

fn default_stop_timeout_seconds() -> u64 {
    super::constants::DEFAULT_MCP_STOP_TIMEOUT_SECS
}

fn default_sign_in_timeout_seconds() -> u64 {
    super::constants::DEFAULT_MCP_SIGN_IN_TIMEOUT_SECS
}

fn default_base_restart_delay_ms() -> u64 {
    super::constants::DEFAULT_MCP_BASE_RESTART_DELAY_MS
}

fn default_max_restart_delay_ms() -> u64 {
    super::constants::DEFAULT_MCP_MAX_RESTART_DELAY_MS
}

fn default_backoff_multiplier() -> f64 {
    super::constants::DEFAULT_MCP_BACKOFF_MULTIPLIER
}

fn default_enable_smart_tool_routing() -> bool {
    true
}

fn default_use_lightweight_router_model() -> bool {
    false
}

fn default_router_model_provider() -> String {
    String::new()
}

fn default_router_model_id() -> String {
    String::new()
}

fn default_max_tool_output_chars() -> u64 {
    super::constants::DEFAULT_MCP_MAX_TOOL_OUTPUT_CHARS
}

fn default_command_replacements() -> String {
    super::constants::DEFAULT_MCP_COMMAND_REPLACEMENTS.to_string()
}

/// Runtime MCP settings that can be adjusted via UI
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSettings {
    /// See [`Self::tool_call_wait`].
    #[serde(default = "default_tool_call_timeout_seconds")]
    pub tool_call_timeout_seconds: u64,
    /// See [`Self::list_tools_timeout_duration`].
    #[serde(default = "default_list_tools_timeout_seconds")]
    pub list_tools_timeout_seconds: u64,
    /// See [`Self::upload_timeout_duration`].
    #[serde(default = "default_upload_timeout_seconds")]
    pub upload_timeout_seconds: u64,
    /// See [`Self::health_check_timeout_duration`].
    #[serde(default = "default_health_check_timeout_seconds")]
    pub health_check_timeout_seconds: u64,
    /// See [`Self::health_check_interval`].
    #[serde(default = "default_health_check_interval_seconds")]
    pub health_check_interval_seconds: u64,
    /// See [`Self::stop_timeout_duration`].
    #[serde(default = "default_stop_timeout_seconds")]
    pub stop_timeout_seconds: u64,
    /// See [`Self::sign_in_timeout_duration`].
    #[serde(default = "default_sign_in_timeout_seconds")]
    pub sign_in_timeout_seconds: u64,
    #[serde(default = "default_base_restart_delay_ms")]
    pub base_restart_delay_ms: u64,
    #[serde(default = "default_max_restart_delay_ms")]
    pub max_restart_delay_ms: u64,
    #[serde(default = "default_backoff_multiplier")]
    pub backoff_multiplier: f64,
    #[serde(default = "default_enable_smart_tool_routing")]
    pub enable_smart_tool_routing: bool,
    #[serde(default = "default_use_lightweight_router_model")]
    pub use_lightweight_router_model: bool,
    #[serde(default = "default_router_model_provider")]
    pub router_model_provider: String,
    #[serde(default = "default_router_model_id")]
    pub router_model_id: String,
    /// Per-tool-result character cap; `0` disables it.
    #[serde(default = "default_max_tool_output_chars")]
    pub max_tool_output_chars: u64,
    /// What to run instead of a command. See `program::program`.
    #[serde(default = "default_command_replacements")]
    pub command_replacements: String,
}

impl Default for McpSettings {
    fn default() -> Self {
        Self {
            tool_call_timeout_seconds: super::constants::DEFAULT_MCP_TOOL_CALL_TIMEOUT_SECS,
            list_tools_timeout_seconds: super::constants::DEFAULT_MCP_LIST_TOOLS_TIMEOUT_SECS,
            upload_timeout_seconds: super::constants::DEFAULT_MCP_UPLOAD_TIMEOUT_SECS,
            health_check_timeout_seconds:
                super::constants::DEFAULT_MCP_HEALTH_CHECK_TIMEOUT_SECS,
            health_check_interval_seconds:
                super::constants::DEFAULT_MCP_HEALTH_CHECK_INTERVAL_SECS,
            stop_timeout_seconds: super::constants::DEFAULT_MCP_STOP_TIMEOUT_SECS,
            sign_in_timeout_seconds: super::constants::DEFAULT_MCP_SIGN_IN_TIMEOUT_SECS,
            base_restart_delay_ms: super::constants::DEFAULT_MCP_BASE_RESTART_DELAY_MS,
            max_restart_delay_ms: super::constants::DEFAULT_MCP_MAX_RESTART_DELAY_MS,
            backoff_multiplier: super::constants::DEFAULT_MCP_BACKOFF_MULTIPLIER,
            enable_smart_tool_routing: true,
            use_lightweight_router_model: false,
            router_model_provider: String::new(),
            router_model_id: String::new(),
            max_tool_output_chars: super::constants::DEFAULT_MCP_MAX_TOOL_OUTPUT_CHARS,
            command_replacements: default_command_replacements(),
        }
    }
}

/// A limit of the settings, where `0` means that there is none.
fn limit(seconds: u64) -> Duration {
    match seconds {
        0 => Duration::MAX,
        seconds => Duration::from_secs(seconds),
    }
}

impl McpSettings {
    /// How long the model waits for a call to a tool, which goes on after that, or
    /// `None` for as long as it takes.
    pub fn tool_call_wait(&self) -> Option<Duration> {
        (self.tool_call_timeout_seconds > 0)
            .then(|| Duration::from_secs(self.tool_call_timeout_seconds))
    }

    /// How long a server may take to accept a file of this many bytes.
    pub fn upload_timeout_duration(&self, size: u64) -> Duration {
        /// Which is what a server may do that passes it on over a bad connection.
        const SLOWEST_BYTES_PER_SECOND: u64 = 100 * 1024;
        limit(self.upload_timeout_seconds)
            .saturating_add(Duration::from_secs(size / SLOWEST_BYTES_PER_SECOND))
    }

    /// How long a server may take for any other answer: to list its tools, for which
    /// every message waits, to send its settings page, or to say how far a call is.
    pub fn list_tools_timeout_duration(&self) -> Duration {
        limit(self.list_tools_timeout_seconds)
    }

    /// How long a server may take to show that it still works, after which it is
    /// started again.
    pub fn health_check_timeout_duration(&self) -> Duration {
        limit(self.health_check_timeout_seconds)
    }

    /// How often a server has to do so. With 0, never.
    pub fn health_check_interval(&self) -> Duration {
        limit(self.health_check_interval_seconds)
    }

    /// How long to wait before a server is started or asked again that has failed as many
    /// times before this one.
    pub fn restart_delay(&self, failures: u32) -> Duration {
        let factor = self.backoff_multiplier.powi(failures.min(1000) as i32);
        let delay = (self.base_restart_delay_ms as f64 * factor) as u64;
        Duration::from_millis(delay.min(self.max_restart_delay_ms))
    }

    /// How long a server may take to end when it is told to, before its process is killed.
    pub fn stop_timeout_duration(&self) -> Duration {
        limit(self.stop_timeout_seconds)
    }

    /// How long to wait for the user to sign in to a server in the browser.
    pub fn sign_in_timeout_duration(&self) -> Duration {
        limit(self.sign_in_timeout_seconds)
    }

    /// Effective per-tool-result character cap. `0` means uncapped.
    ///
    /// `override_chars` is the caller's own budget - the desktop chat derives one
    /// from the active model's context window, which the backend cannot see. The
    /// tighter of the two wins. A user setting of `0` disables capping outright,
    /// and an absent or `0` override simply leaves the setting in charge.
    pub fn tool_output_cap(&self, override_chars: Option<u64>) -> u64 {
        if self.max_tool_output_chars == 0 {
            return 0;
        }
        match override_chars {
            Some(o) if o > 0 => o.min(self.max_tool_output_chars),
            _ => self.max_tool_output_chars,
        }
    }
}

/// Tool with server information
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolWithServer {
    pub name: String,
    pub description: Option<String>,
    #[serde(rename = "inputSchema")]
    pub input_schema: serde_json::Value,
    pub server: String,
    /// What the server says of the tool beyond that (`jan/fileUpload`).
    #[serde(rename = "_meta", default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<serde_json::Value>,
}

impl ToolWithServer {
    pub fn new(tool: rmcp::model::Tool, server: &str) -> Self {
        Self {
            name: tool.name.to_string(),
            description: tool.description.as_ref().map(|d| d.to_string()),
            input_schema: serde_json::Value::Object((*tool.input_schema).clone()),
            server: server.to_string(),
            meta: tool.meta.and_then(|meta| serde_json::to_value(meta).ok()),
        }
    }
}

/// Lightweight server metadata used by the frontend orchestrator for tool routing
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerSummary {
    pub name: String,
    pub capabilities: Vec<String>,
    pub description: String,
}

#[cfg(test)]
mod tests {
    use super::{extract_active_status, extract_command_args};
    use std::time::Duration;

    #[test]
    fn test_extract_command_args_minimal_config() {
        let cfg = serde_json::json!({
            "command": "npx",
            "args": ["-y", "server"]
        });
        let parsed = extract_command_args(&cfg).expect("should parse");
        assert_eq!(parsed.command, "npx");
        assert_eq!(parsed.args.len(), 2);
        assert_eq!(parsed.args[0], "-y");
        assert!(parsed.url.is_none());
        assert!(parsed.transport_type.is_none());
        assert!(parsed.timeout.is_none());
        assert!(parsed.envs.is_empty());
        assert!(parsed.headers.is_empty());
    }

    #[test]
    fn test_extract_command_args_full_config() {
        let cfg = serde_json::json!({
            "type": "http",
            "url": "https://mcp.example.com/mcp",
            "timeout": 45,
            "env": {"API_KEY": "abc", "DEBUG": "1"},
            "headers": {"Authorization": "Bearer xyz"}
        });
        let mut unlimited = cfg.clone();
        unlimited["timeout"] = 0.into();
        assert!(extract_command_args(&unlimited).unwrap().timeout.is_none());
        let parsed = extract_command_args(&cfg).expect("should parse");
        assert_eq!(parsed.command, "");
        assert_eq!(parsed.transport_type.as_deref(), Some("http"));
        assert_eq!(parsed.url.as_deref(), Some("https://mcp.example.com/mcp"));
        assert_eq!(parsed.timeout, Some(Duration::from_secs(45)));
        assert_eq!(
            parsed.envs.get("API_KEY").and_then(|v| v.as_str()),
            Some("abc")
        );
        assert_eq!(parsed.envs.get("DEBUG").and_then(|v| v.as_str()), Some("1"));
        assert_eq!(
            parsed.headers.get("Authorization").and_then(|v| v.as_str()),
            Some("Bearer xyz")
        );
    }

    #[test]
    fn test_extract_command_args_returns_none_when_required_fields_missing() {
        // Missing command
        let cfg = serde_json::json!({"args": []});
        assert!(extract_command_args(&cfg).is_none());
        // Missing args
        let cfg = serde_json::json!({"command": "npx"});
        assert!(extract_command_args(&cfg).is_none());
        // Not an object
        let cfg = serde_json::json!(["a", "b"]);
        assert!(extract_command_args(&cfg).is_none());
        // command not a string
        let cfg = serde_json::json!({"command": 123, "args": []});
        assert!(extract_command_args(&cfg).is_none());
        // args not an array
        let cfg = serde_json::json!({"command": "npx", "args": "oops"});
        assert!(extract_command_args(&cfg).is_none());
        // Remote transports require a URL, not a command fallback.
        let cfg = serde_json::json!({"type": "http", "command": "npx", "args": []});
        assert!(extract_command_args(&cfg).is_none());
    }

    #[test]
    fn test_extract_command_args_parses_default_mcp_config_servers() {
        use crate::core::mcp::constants::DEFAULT_MCP_CONFIG;
        let value: serde_json::Value = serde_json::from_str(DEFAULT_MCP_CONFIG).unwrap();
        for (name, cfg) in value["mcpServers"].as_object().unwrap() {
            let parsed = extract_command_args(cfg)
                .unwrap_or_else(|| panic!("default config server '{name}' should parse"));
            // command may be empty for HTTP transports
            if name == "exa" {
                assert_eq!(parsed.transport_type.as_deref(), Some("http"));
                assert!(parsed.url.is_some());
            } else {
                assert!(!parsed.command.is_empty(), "{name} should have a command");
            }
        }
    }

    #[test]
    fn test_extract_active_status_variants() {
        assert_eq!(
            extract_active_status(&serde_json::json!({"active": true})),
            Some(true)
        );
        assert_eq!(
            extract_active_status(&serde_json::json!({"active": false})),
            Some(false)
        );
        // Missing
        assert_eq!(extract_active_status(&serde_json::json!({})), None);
        // Wrong type
        assert_eq!(
            extract_active_status(&serde_json::json!({"active": "yes"})),
            None
        );
        // Not an object
        assert_eq!(extract_active_status(&serde_json::json!(true)), None);
    }
}
