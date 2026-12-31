//! Uses the tools like a model that works with one shell at a time. It opens another one once
//! that has ended, or if the next command needs another kind of shell.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use tauri_plugin_agent_tools::tools::{session, shell, shell::ShellContext};

/// By conversation: the shell, and what kind it is.
static LAST: Mutex<Option<HashMap<String, (u64, String)>>> = Mutex::new(None);

fn last(thread: &str) -> Option<(u64, String)> {
    LAST.lock().unwrap().as_ref()?.get(thread).cloned()
}

pub async fn open(ctx: &ShellContext<'_>) -> Result<u64, String> {
    let said = shell::use_tool("NewShell", &json!({}), ctx).await.text;
    let handle = said.strip_prefix("Shell ").and_then(|rest| rest.strip_suffix(" is open.")?.parse().ok());
    handle.ok_or(said)
}

/// Runs the command in `args`. If that needs a new shell that stays, the output starts with
/// `[new shell]`.
pub async fn run(mut args: Value, ctx: &ShellContext<'_>) -> String {
    let kind = format!("{ctx:?}");
    let open_ones = session::list(ctx.thread);
    let last = last(ctx.thread).filter(|(shell, is)| *is == kind && open_ones.contains(&format!("[Shell {shell} ")));
    let (shell, new) = match last {
        Some((shell, _)) => (shell, ""),
        None => match open(ctx).await {
            Ok(shell) => (shell, if ctx.terminal.terminator.is_empty() { "" } else { "[new shell]\n" }),
            Err(e) => return e,
        },
    };
    LAST.lock().unwrap().get_or_insert_default().insert(ctx.thread.to_string(), (shell, kind));
    args["shell"] = shell.into();
    format!("{new}{}", shell::use_tool("RunCommand", &args, ctx).await.text)
}

/// The rest of the output of the last command, after Ctrl+C if `stop`.
pub async fn rest(thread: &str, stop: bool, seconds: u64) -> String {
    let (shell, _) = last(thread).expect("a shell");
    let limit = std::time::Duration::from_secs(seconds);
    session::status(thread, shell, stop, Some(limit)).await.map_or_else(|e| e, |outcome| outcome.text)
}
