// Default MCP runtime settings
pub const DEFAULT_MCP_TOOL_CALL_TIMEOUT_SECS: u64 = 15;
pub const DEFAULT_MCP_LIST_TOOLS_TIMEOUT_SECS: u64 = 30;
pub const DEFAULT_MCP_UPLOAD_TIMEOUT_SECS: u64 = 60;
pub const DEFAULT_MCP_HEALTH_CHECK_TIMEOUT_SECS: u64 = 2;
/// Not more often: every check has the server list its tools, which it echoes to stderr.
pub const DEFAULT_MCP_HEALTH_CHECK_INTERVAL_SECS: u64 = 30;
pub const DEFAULT_MCP_STOP_TIMEOUT_SECS: u64 = 2;
pub const DEFAULT_MCP_SIGN_IN_TIMEOUT_SECS: u64 = 300;

/// Per-tool-result character cap applied before the result enters conversation
/// history. A single unbounded result (a full browser page snapshot, say) can
/// otherwise consume the whole model context. Roughly 12k tokens at ~3.5
/// chars/token: large enough for a real page, small enough to leave room for
/// the conversation. `0` disables the cap.
pub const DEFAULT_MCP_MAX_TOOL_OUTPUT_CHARS: u64 = 40_000;

pub const DEFAULT_MCP_BASE_RESTART_DELAY_MS: u64 = 1000; // Start with 1 second
pub const DEFAULT_MCP_MAX_RESTART_DELAY_MS: u64 = 30000; // Cap at 30 seconds
pub const DEFAULT_MCP_BACKOFF_MULTIPLIER: f64 = 2.0; // Double the delay each time

/// What runs instead of the commands that MCP servers are usually started with, which
/// need no Node.js or Python on this computer that way. See `program::replacement`.
pub const DEFAULT_MCP_COMMAND_REPLACEMENTS: &str = "npx = $(BUN) x\nuvx = $(UV) tool run";

pub const DEFAULT_MCP_CONFIG: &str = r#"{
  "mcpServers": {
    "fetch": {
      "command": "$(NODE)",
      "args": ["$(MCPSERVERS)fetch.js"],
      "env": {
        "FETCH_TIMEOUT_MS": "30000",
        "FETCH_ROBOTS_TIMEOUT_MS": "5000",
        "FETCH_EXTRACTION_TIMEOUT_MS": "60000"
      },
      "active": false
    },
    "serper": {
      "command": "$(NODE)",
      "args": ["$(MCPSERVERS)serper.js"],
      "env": { "SERPER_API_KEY": "YOUR_SERPER_API_KEY_HERE" },
      "active": false
    },
    "filesystem": {
      "command": "$(NODE)",
      "args": [
        "$(MCPSERVERS)filesystem.js",
        "/path/to/other/allowed/dir"
      ],
      "env": {},
      "active": false
    },
    "sequential-thinking": {
      "command": "$(NODE)",
      "args": ["$(MCPSERVERS)sequential-thinking.js"],
      "env": {},
      "active": false
    },
    "ssh": {
      "command": "$(NODE)",
      "args": ["$(MCPSERVERS)ssh.js"],
      "env": {
        "SSH_REMOTE_MCP_MODEL_DECIDES": "false",
        "SSH_REMOTE_MCP_HOST": "",
        "SSH_REMOTE_MCP_USER": "",
        "SSH_REMOTE_MCP_PASSWORD": "",
        "SSH_REMOTE_MCP_LOCAL_FOLDERS": ""
      },
      "active": false
    }
  },
  "mcpSettings": {
    "toolCallTimeoutSeconds": 15,
    "baseRestartDelayMs": 1000,
    "maxRestartDelayMs": 30000,
    "backoffMultiplier": 2.0,
    "enableSmartToolRouting": true,
    "useLightweightRouterModel": false,
    "routerModelProvider": "",
    "routerModelId": "",
    "maxToolOutputChars": 40000,
    "commandReplacements": "npx = $(BUN) x\nuvx = $(UV) tool run"
  }
}"#;
