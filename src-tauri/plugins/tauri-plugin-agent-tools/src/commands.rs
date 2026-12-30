//! Desktop IPC shims over the Tauri-free core.
//!
//! Three surfaces:
//!
//! 1. **Memories** -- CRUD against the permanent store.
//! 2. **Sandbox lifecycle** -- `thread_workspace_{delete,sweep}`. Each thread gets
//!    its own ephemeral sandbox, so scratch files from one conversation are
//!    invisible to the next; the store is never swept.
//! 3. **Tool execution** -- `tool_schemas` + `execute_tool`, for the desktop
//!    chat loop. The desktop drives its tool loop in TypeScript
//!    (`custom-chat-transport.ts`), so unlike the CLI agent -- which calls
//!    `tools::handlers` in process -- it has to reach execution over IPC.
//!
//! `execute_tool` treats the gate as the authority rather than the caller, but it
//! answers one of the gate's prompts structurally instead of by asking: a command
//! runs only when `jail` reports an enforcing OS sandbox, which confines its writes
//! to the thread's ephemeral workspace. With no sandbox it is refused outright rather
//! than run unconfined. The exception is a user who chose a [`ShellMode`] without one
//! in the settings: the frontend then asks before each command.
//!
//! Everything else still refuses. The gate itself is deliberately left untouched,
//! because the CLI agent shares it and *does* want to prompt: there, the root is the
//! user's real project.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::memory;
use crate::notes::{note, with_note};
use crate::permissions::ToolPermissions;
use crate::tools::calls;
use crate::tools::elevated::{ShellMode, UNCONFINED_ENV};
use crate::tools::gate::{self, Decision, PromptKind, SessionGrants};
use crate::tools::jail;
use crate::tools::proc;
use crate::tools::session;
use crate::tools::terminal::{instructions_for, Terminal};
use crate::tools::{
    handlers, lookup, schema, ImageContentPart, ShellLimits, ToolContext, RUNNING_CALL_TOOL,
    SHELL_TOOL,
};
use crate::workspace;

#[derive(Debug, Clone, Serialize, thiserror::Error)]
#[error("AgentToolsError: {message}")]
pub struct AgentToolsError {
    pub message: String,
}

impl From<String> for AgentToolsError {
    /// Strips the core's `ERROR:` tool-protocol prefix; it is meaningful to the
    /// model, but noise in a dialog.
    fn from(message: String) -> Self {
        let message = message
            .strip_prefix("ERROR:")
            .unwrap_or(&message)
            .trim()
            .to_string();
        Self { message }
    }
}

/// Outcome of a built-in tool execution.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResult {
    pub content: String,
    pub is_error: bool,
    /// Images the tool returned, for the caller to put in front of a vision model.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ImageContentPart>,
}

/// `content` plus, on a shell call, a line per hook matcher that still names
/// the shell's old name. The CLI reports hook load notices once at run start;
/// this surface has no run around a call, so they ride on the shell call
/// itself -- exactly the call the stale hook no longer guards.
fn with_renamed_shell_notices(
    tool: &str,
    mut content: String,
    hooks: &crate::tools::hooks::HookSet,
) -> String {
    if tool == SHELL_TOOL {
        for notice in hooks.renamed_shell_notices() {
            content = with_note(content, "\n", &note("hookConfig", &[notice.as_str().into()]));
        }
    }
    content
}

/// The permanent store, which holds the memories.
fn store(data_folder: &str) -> PathBuf {
    workspace::permanent_store(Path::new(&workspace::host_data_folder(data_folder)))
}

/// Ensure the permanent store exists and return its path, so the UI can show
/// where memories live.
#[tauri::command]
pub async fn workspace_path(data_folder: String) -> Result<String, AgentToolsError> {
    let data_folder = workspace::host_data_folder(&data_folder);
    let root = workspace::ensure_permanent_store(Path::new(&data_folder)).await?;
    Ok(root.to_string_lossy().to_string())
}

/// Delete a thread's sandbox. Called when a thread is deleted; memories
/// are untouched.
#[tauri::command]
pub async fn thread_workspace_delete(
    data_folder: String,
    thread_id: String,
) -> Result<(), AgentToolsError> {
    let data_folder = workspace::host_data_folder(&data_folder);
    session::close(Some(&thread_id));
    workspace::remove_thread_workspace(Path::new(&data_folder), &thread_id)
        .await
        .map_err(Into::into)
}

/// Delete every sandbox not belonging to a surviving thread, returning how many
/// were removed. Called once at startup: sandboxes are ephemeral, but a crash or
/// a thread deleted while the app was closed would otherwise leave one behind.
///
/// Abandoned host-temp scratch directories are collected in the same pass. They
/// need their own sweep because they are keyed to ids the caller holds (a run,
/// a thread, a CLI session), so unlike a thread sandbox there is no `keep` list
/// to compare against -- see [`workspace::sweep_stale_scratch_dirs`]. Their
/// count is not added to the return value, which names thread sandboxes.
#[tauri::command]
pub async fn thread_workspace_sweep(
    data_folder: String,
    keep: Vec<String>,
) -> Result<usize, AgentToolsError> {
    let data_folder = workspace::host_data_folder(&data_folder);
    workspace::sweep_stale_scratch_dirs().await;
    workspace::sweep_thread_workspaces(Path::new(&data_folder), &keep)
        .await
        .map_err(Into::into)
}

/// Memory note names (stems), sorted.
#[tauri::command]
pub async fn memory_list(
    data_folder: String,
) -> Result<Vec<String>, AgentToolsError> {
    Ok(memory::list(&store(&data_folder)).await)
}

#[tauri::command]
pub async fn memory_read(
    data_folder: String,
    name: String,
) -> Result<String, AgentToolsError> {
    memory::read(&store(&data_folder), &name)
        .await
        .map_err(Into::into)
}

#[tauri::command]
pub async fn memory_write(
    data_folder: String,
    name: String,
    content: String,
) -> Result<(), AgentToolsError> {
    memory::write(&store(&data_folder), &name, &content)
        .await
        .map(|_| ())
        .map_err(Into::into)
}

/// Name + summary + mtime for every memory note, name-sorted. This is the
/// recall surface: the digest chats begin with is built from it.
#[tauri::command]
pub async fn memory_catalog(
    data_folder: String,
) -> Result<Vec<memory::CatalogEntry>, AgentToolsError> {
    let store = store(&data_folder);
    // `catalog` is sync std::fs by design (the CLI calls it from sync context);
    // keep its directory walk off the async runtime's thread here.
    tokio::task::spawn_blocking(move || memory::catalog(&store))
        .await
        .map_err(|e| AgentToolsError::from(format!("memory catalog failed: {e}")))
}

/// Delete a memory note. Idempotent: a missing note is Ok.
#[tauri::command]
pub async fn memory_delete(
    data_folder: String,
    name: String,
) -> Result<(), AgentToolsError> {
    memory::delete(&store(&data_folder), &name)
        .await
        .map_err(Into::into)
}

/// OpenAI-shaped function schemas for every built-in tool. The frontend picks
/// which subset to advertise; `schema.rs` stays the single source of truth so
/// the schemas are never re-typed in TypeScript. `terminal` is the shell the user has
/// set, in which commands are to be written.
#[tauri::command]
pub fn tool_schemas(
    terminal: Option<Terminal>,
    limits: Option<ShellLimits>,
) -> Vec<serde_json::Value> {
    let limits = limits.unwrap_or_default();
    let (note, stays) = match &terminal {
        Some(terminal) => (terminal.note(), terminal.stays()),
        None => (instructions_for(&proc::shell().program).map(str::to_string), false),
    };
    let mut schemas = schema::builtin_tool_schemas_with(note.as_deref(), stays, limits);
    schema::go_back_with_chat(&mut schemas);
    schemas
}

/// What a shell the user has set turns out to be.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellCheck {
    /// Where its program is, if it was found.
    pub path: Option<String>,
    /// Whether that can start inside the AppContainer.
    pub runs_in_container: bool,
    /// The settings with all macros replaced.
    pub evaluated: Terminal,
    /// The macros that are Jan's own, with an example of what they stand for.
    pub macros: Vec<(&'static str, String)>,
}

/// What comes out of the settings of the shell, for the settings page to show.
#[tauri::command]
pub async fn check_shell(
    data_folder: String,
    terminal: Terminal,
) -> Result<ShellCheck, AgentToolsError> {
    let data_folder = workspace::host_data_folder(&data_folder);
    // The page belongs to no chat.
    let chat = workspace::threads_dir(Path::new(&data_folder)).join("<chat>");
    let program = terminal.program(&chat).ok();
    let (evaluated, macros) = terminal.evaluated(&chat, &std::env::temp_dir());
    Ok(ShellCheck {
        path: program.as_ref().map(|shell| shell.program.to_string_lossy().into_owned()),
        runs_in_container: program.is_some_and(|shell| proc::runs_in_container(&shell)),
        evaluated,
        macros,
    })
}

/// Whether this machine can confine a shell, and with what.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxStatus {
    /// Backend name for display: `bubblewrap`, `seatbelt`, `appcontainer`, `none`.
    pub backend: String,
    pub enforces: bool,
}

/// Report the sandbox backend so the frontend can decide whether to advertise
/// `bash` at all. Offering a tool that `execute_tool` will always refuse wastes a
/// model turn and reads as a bug, so the tool list is built from this.
#[tauri::command]
pub async fn sandbox_status() -> Result<SandboxStatus, AgentToolsError> {
    // The first call probes bubblewrap in a subprocess. Cached afterwards, but
    // keep even that one call off the async runtime's thread.
    let backend = tokio::task::spawn_blocking(jail::backend)
        .await
        .map_err(|e| AgentToolsError::from(format!("sandbox probe failed: {e}")))?;
    Ok(SandboxStatus {
        backend: backend.as_str().to_string(),
        enforces: backend.enforces(),
    })
}

/// Copy a file the user attached to a chat into its workspace, which is where
/// the chat's shell starts and what its app container can reach. Returns the
/// path of the copy.
#[tauri::command]
pub async fn copy_to_workspace(
    data_folder: String,
    thread_id: String,
    source: String,
) -> Result<String, AgentToolsError> {
    let data_folder = workspace::host_data_folder(&data_folder);
    let workspace = workspace::ensure_thread_workspace(&data_folder, &thread_id).await?;
    let copy = tokio::task::spawn_blocking(move || {
        crate::tools::attachments::copy_file(Path::new(&source), &workspace)
    })
    .await
    .map_err(|e| AgentToolsError::from(format!("copying failed: {e}")))??;
    Ok(copy.to_string_lossy().into_owned())
}

/// Kill every `bash` tree this session started, running or backgrounded. Driven
/// by the Stop button: aborting the JS run only discards a tool result, so
/// without this a long or backgrounded shell keeps executing on the host until
/// app shutdown. Scoped to `thread_id`, so a concurrent session's shells are
/// untouched. A chat's shell that is not at a command stays (see [`session`]).
#[tauri::command]
pub async fn cancel_thread_bash(thread_id: String) -> Result<(), AgentToolsError> {
    session::cancel(&thread_id);
    crate::tools::proc::kill_thread(&thread_id);
    calls::close(Some(&thread_id), None);
    Ok(())
}

/// The calls of a chat that go on although the model no longer waits for them.
#[tauri::command]
pub async fn running_calls(thread_id: String) -> Result<Vec<calls::Running>, AgentToolsError> {
    Ok(calls::running(&thread_id))
}

/// Stop one of them, a command as with Ctrl+C. The model is told of its end.
#[tauri::command]
pub async fn stop_call(thread_id: String, id: u64) -> Result<(), AgentToolsError> {
    calls::stop(&thread_id, id);
    Ok(())
}

/// Those that have ended since the last time. [`CALL_ENDED_EVENT`] says when there are any.
#[tauri::command]
pub async fn take_call_reports(thread_id: String) -> Result<Vec<calls::Report>, AgentToolsError> {
    Ok(calls::reports(&thread_id))
}

/// Tells the id of the chat a call has ended in.
pub const CALL_ENDED_EVENT: &str = "agent-call-ended";

/// See [`crate::tools::appcontainer::is_localhost_allowed`].
#[tauri::command]
pub async fn is_localhost_allowed() -> Result<bool, AgentToolsError> {
    Ok(crate::tools::appcontainer::is_localhost_allowed()?)
}

/// See [`crate::tools::appcontainer::allow_localhost`]. Waits for the user, so not in the async runtime.
#[tauri::command]
pub async fn allow_localhost() -> Result<bool, AgentToolsError> {
    tokio::task::spawn_blocking(crate::tools::appcontainer::allow_localhost)
        .await
        .map_err(|e| e.to_string())?
        .map_err(AgentToolsError::from)
}

/// See [`crate::tools::appcontainer::is_git_allowed`].
#[tauri::command]
pub async fn is_git_allowed() -> Result<bool, AgentToolsError> {
    Ok(crate::tools::appcontainer::is_git_allowed()?)
}

/// See [`crate::tools::appcontainer::allow_git`]. Waits for the user, too.
#[tauri::command]
pub async fn allow_git() -> Result<bool, AgentToolsError> {
    tokio::task::spawn_blocking(crate::tools::appcontainer::allow_git)
        .await
        .map_err(|e| e.to_string())?
        .map_err(AgentToolsError::from)
}

/// End the shell of a chat, or those of all chats, with the command it is at. The
/// next command starts another one, which brings up the UAC prompt again if the
/// shell is to have more rights than Jan.
#[tauri::command]
pub async fn close_shell(thread_id: Option<String>) -> Result<(), AgentToolsError> {
    session::close(thread_id.as_deref());
    Ok(())
}

/// What chats have of the built-in tools, besides those of other plugins.
const CHAT_TOOLS: [&str; 2] = [SHELL_TOOL, RUNNING_CALL_TOOL];

/// Execute one of the [`CHAT_TOOLS`], in the workspace of a thread.
///
/// The gate decides, not the caller. A command runs only under an enforcing sandbox,
/// unless the user chose a mode without one (see the module docs). `allow_network`
/// lets it reach the internet from in there, `allow_local_network` the user's own
/// network and what listens on this computer, and `allow_git` lets Git work there.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn execute_tool(
    data_folder: String,
    thread_id: String,
    name: String,
    args: serde_json::Value,
    shell_mode: Option<ShellMode>,
    allow_network: Option<bool>,
    allow_local_network: Option<bool>,
    allow_git: Option<bool>,
    terminal: Option<Terminal>,
    omit_cr: Option<bool>,
    limits: Option<ShellLimits>,
) -> Result<ToolResult, AgentToolsError> {
    let tool = lookup(&name)
        .filter(|tool| CHAT_TOOLS.contains(&tool.name))
        .ok_or_else(|| AgentToolsError::from(format!("unknown built-in tool '{name}'")))?;
    let shell_mode = shell_mode.filter(|_| tool.name == SHELL_TOOL).unwrap_or_default();
    if shell_mode == ShellMode::Disabled {
        return Err(format!("tool '{name}' is turned off in the settings").into());
    }
    let unconfined = shell_mode.unconfined();

    let data_folder = workspace::host_data_folder(&data_folder);
    // Created here rather than trusted to exist: nothing else does before the first
    // call of a thread.
    let root = workspace::ensure_thread_workspace(Path::new(&data_folder), &thread_id).await?;
    let scratch = workspace::ensure_scratch_dir(&thread_id).await?;
    let store = workspace::permanent_store(Path::new(&data_folder));
    let hidden = workspace::hidden_root(!unconfined);

    match gate::resolve_decision(
        tool,
        &args,
        &gate::GateContext {
            project_root: &root,
            scratch: Some(&scratch),
            read_roots: &[],
            write_roots: &[],
            hidden_root: hidden.as_deref(),
        },
        &ToolPermissions::default(),
        &SessionGrants::default(),
    ) {
        Decision::Allow => {}
        Decision::HardDeny(gate::DenyReason::Policy) => {
            return Err(format!("tool '{name}' is denied by policy").into());
        }
        Decision::HardDeny(gate::DenyReason::Hidden) => {
            return Err(format!("tool '{name}' is denied: the Jan home (~/.jan) is hidden").into());
        }
        Decision::Prompt(PromptKind::Exec | PromptKind::Escalate) if unconfined => {}
        // An exec prompt asks the user to vouch for a command that could reach
        // anything. Under an enforcing sandbox it cannot: writes stay in the
        // thread workspace and $HOME is unreadable, so the containment the prompt
        // was protecting is already guaranteed. The gate itself is left alone,
        // because the CLI agent *does* want to prompt here.
        Decision::Prompt(PromptKind::Exec) if jail::backend().enforces() => {}
        // The chat sandbox is never lifted for one command: escalation is a CLI
        // capability, so say so rather than "not available yet".
        Decision::Prompt(PromptKind::Escalate) => {
            return Err(format!(
                "tool '{name}' cannot run outside the sandbox here; the command was not run. \
                 Run it without `escalate`."
            )
            .into());
        }
        Decision::Prompt(kind) => {
            return Err(format!(
                "tool '{name}' needs user approval ({kind:?}) and is not available yet"
            )
            .into());
        }
    }

    // The user's global hooks, resolved through the app-installed resolver
    // (`hooks::set_resolver`): this command is handed one tool call with no run
    // around it, so unlike the CLI loop it has no run-start snapshot to carry.
    // Without this the desktop would be the one surface a user's `[[hooks]]`
    // silently did not reach.
    let hooks = crate::tools::hooks::resolve_for(None);
    let unconfined_env: Vec<String> = UNCONFINED_ENV.iter().map(|s| s.to_string()).collect();
    let mut ctx = ToolContext::new(&root, &store, &[])
        .with_hooks(&hooks, false, None)
        .with_network(allow_network.unwrap_or(false))
        .with_local_network(allow_local_network.unwrap_or(false))
        .with_git(allow_git.unwrap_or(false))
        .with_confined_writes(true)
        .with_mask_root(Path::new(&data_folder))
        .with_scratch_root(&scratch)
        .with_hidden_root(hidden.as_deref())
        .with_thread_id(Some(&thread_id))
        .with_terminal(Some(terminal.unwrap_or_else(Terminal::standard)))
        .with_carriage_returns(omit_cr == Some(false))
        .with_limits(limits.unwrap_or_default());
    if unconfined {
        ctx = ctx
            .with_sandbox(false)
            // Long output still goes to where the shell can read it.
            .with_scratch_root(&scratch)
            .with_env_passthrough(&unconfined_env)
            .with_elevation(shell_mode.elevation());
    }
    let (content, images) = handlers::execute_builtin(tool, &args, &ctx).await;
    let content = with_renamed_shell_notices(tool.name, content, &hooks);
    Ok(ToolResult {
        is_error: handlers::tool_result_failed(tool, &content),
        content,
        images: images.unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::terminal::preset;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    /// A temp dir standing in for the Jan data folder.
    fn unique_data_folder() -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir().join(format!("jan_cmd_test_{}_{}", std::process::id(), n))
    }

    /// [`execute_tool`] with the settings of a fresh installation, other than the mode.
    async fn execute(
        data: &Path,
        thread: &str,
        name: &str,
        args: serde_json::Value,
        mode: Option<ShellMode>,
    ) -> Result<ToolResult, AgentToolsError> {
        let data = data.to_string_lossy().to_string();
        execute_tool(data, thread.into(), name.into(), args, mode, None, None, None, None, None, None).await
    }

    const T1: &str = "thread-one";
    const T2: &str = "thread-two";

    #[test]
    fn default_store_is_permanent_and_outside_any_sandbox() {
        let store = store("/data");
        assert_eq!(store, Path::new("/data/agent-workspace"));
        // The sandbox lives under threads/, so no relative path from inside one
        // reaches the store without escaping it.
        let sandbox = workspace::thread_workspace(Path::new("/data"), T1).unwrap();
        assert!(!workspace::store_dir(&store, "memory").starts_with(&sandbox));
    }

    #[test]
    fn error_strips_the_tool_protocol_prefix() {
        let e = AgentToolsError::from("ERROR: invalid name '..'".to_string());
        assert_eq!(e.message, "invalid name '..'");
        let e = AgentToolsError::from("plain message".to_string());
        assert_eq!(e.message, "plain message");
    }

    /// The status the frontend gates on must agree with what execution actually
    /// does, or the tool list and the executor disagree about whether bash works.
    #[tokio::test]
    async fn sandbox_status_matches_the_backend_execution_uses() {
        let status = sandbox_status().await.unwrap();
        assert_eq!(status.enforces, jail::backend().enforces());
        assert_eq!(status.backend, jail::backend().as_str());
        assert_ne!(status.backend, "", "a backend always has a name");
        assert_eq!(status.enforces, status.backend != "none");
    }

    /// `bash` availability tracks the sandbox, in both directions: it runs when
    /// the OS can confine it and is refused when it cannot. Asserting both arms
    /// keeps the fallback honest on hosts (and CI images) with no backend.
    #[tokio::test]
    #[cfg_attr(
        windows,
        ignore = "re-execs the test binary as the AppContainer helper; covered by tests/sandbox_spawn.rs"
    )]
    async fn bash_runs_only_when_the_sandbox_can_enforce() {
        let data = unique_data_folder();
        let result = execute(&data, "thread-sandbox", "shell", json!({"command": "echo hi"}), None).await;

        if jail::backend().enforces() {
            let out = result.expect("sandboxed bash should run");
            assert!(!out.is_error, "got: {}", out.content);
            assert!(out.content.contains("hi"), "got: {}", out.content);
        } else {
            let out = result.expect("the refusal is a tool result, not an IPC error");
            assert!(out.is_error);
            assert!(
                out.content.contains("no OS sandbox"),
                "the model must be told why, got: {}",
                out.content
            );
        }
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn the_shell_mode_decides_about_the_shell_alone() {
        let data = unique_data_folder();
        let outside = data.with_extension("outside");
        let run = |mode: ShellMode, name: &'static str, args: serde_json::Value| {
            execute(&data, "thread-shell-mode", name, args, Some(mode))
        };
        let command = json!({
            "command": format!("echo hi > '{}'; exit 3", outside.display()),
            // What it asks for changes nothing.
            "escalate": true,
        });

        let err = run(ShellMode::Disabled, "shell", command.clone()).await.unwrap_err();
        assert!(err.message.contains("turned off"), "{}", err.message);
        assert!(run(ShellMode::Disabled, "running_call", json!({})).await.is_ok());
        assert!(run(ShellMode::AppContainer, "shell", command.clone()).await.is_err());
        assert!(!outside.exists());

        let out = run(ShellMode::Unrestricted, "shell", command.clone()).await.unwrap();
        assert!(out.content.contains("[exit 3]"), "{}", out.content);
        assert!(outside.exists(), "{}", out.content);

        #[cfg(not(windows))]
        for mode in [ShellMode::Administrator, ShellMode::TrustedInstaller] {
            let out = run(mode, "shell", command.clone()).await.unwrap();
            assert!(out.is_error && out.content.contains("Windows only"), "{}", out.content);
        }

        let _ = std::fs::remove_file(&outside);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn carriage_returns_are_left_out_unless_the_user_wants_them() {
        let data = unique_data_folder();
        for (omit_cr, expected) in [
            (None, "a\n30%\nend"),
            (Some(true), "a\n30%\nend"),
            (Some(false), "a\r\n10%\r20%\r30%\r\nend"),
        ] {
            let out = execute_tool(
                data.to_string_lossy().to_string(),
                "thread-cr".into(),
                "shell".into(),
                json!({ "command": "printf 'a\\r\\n10%%\\r20%%\\r\\00730%%\\r\\nend'" }),
                Some(ShellMode::Unrestricted),
                None,
                None,
                None,
                Some(Terminal::bash("bash", "bash")),
                omit_cr,
                None,
            )
            .await
            .unwrap();
            assert!(!out.is_error, "{:?}", out.content);
            let output = out.content.trim_start_matches("[new shell]\n");
            assert_eq!(output, format!("{expected}\nExit code: 0"), "{omit_cr:?}");
        }
        crate::tools::session::close(Some("thread-cr"));
        let _ = std::fs::remove_dir_all(&data);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_shell_is_the_one_the_user_has_set() {
        let data = unique_data_folder();
        let run = |shell: &str| {
            let df = data.to_string_lossy().to_string();
            let terminal = Terminal::bash("bash", shell);
            execute_tool(
                df,
                "thread-shell-choice".into(),
                "shell".into(),
                json!({ "command": "echo \"$0\"; exit" }),
                Some(ShellMode::Unrestricted),
                None,
                None,
                None,
                Some(terminal),
                None,
                None,
            )
        };
        let bash = proc::named_shell("bash").unwrap().program.display().to_string();
        let out = run(&bash).await.unwrap();
        assert!(out.content.contains(&format!("{bash}\n")), "{}", out.content);
        let out = run("/no/such/shell").await.unwrap();
        assert!(out.is_error, "{}", out.content);
        for part in ["was not run", "/no/such/shell was not found"] {
            assert!(out.content.contains(part), "{}", out.content);
        }

        let check = |shell: &str| {
            let terminal = Terminal::bash("bash", shell);
            check_shell(data.to_string_lossy().to_string(), terminal)
        };
        assert_eq!(check("bash").await.unwrap().path, Some(bash));
        let found = check("no-such-$(CHATDIR)").await.unwrap();
        assert_eq!((found.path, found.runs_in_container), (None, false));
        assert!(found.evaluated.shell.ends_with("/threads/<chat>/"), "{:?}", found.evaluated);
        let missing = Terminal { shell: "no-such-shell".into(), ..Default::default() };
        let of = |terminal| tool_schemas(Some(terminal), None);
        let told = |schemas: &[serde_json::Value], what: &str| {
            schemas.iter().any(|schema| schema["function"]["description"].to_string().contains(what))
        };
        // What the user writes there, and nothing by the name of the program.
        assert!(!told(&of(missing.clone()), "no-such-shell"));
        let missing = Terminal { instructions: "Write $(NOTHING)Nu.".into(), ..missing };
        assert!(told(&of(missing), "Write Nu. The shell is started anew"));
        let _ = std::fs::remove_dir_all(&data);
    }

    /// A hook matcher on `bash` is reported under each shell call, and only
    /// there: the desktop has no run start to report it at.
    #[test]
    fn a_bash_hook_matcher_is_reported_under_shell_calls() {
        let mut hooks = crate::tools::hooks::HookSet::new();
        hooks.extend_from(
            vec![crate::tools::hooks::HookEntry {
                event: "PreToolUse".into(),
                matcher: Some("bash".into()),
                command: "guard".into(),
                timeout_secs: None,
            }],
            Path::new("config.toml"),
        );
        let out = with_renamed_shell_notices("shell", "ok\n[exit 0]".into(), &hooks);
        assert!(out.starts_with("ok\n[exit 0]\n[hook config: "), "{out}");
        assert!(out.contains("now `shell`"), "{out}");
        assert_eq!(with_renamed_shell_notices("read", "x".into(), &hooks), "x");
        let none = crate::tools::hooks::HookSet::new();
        assert_eq!(with_renamed_shell_notices("shell", "x".into(), &none), "x");
    }

    /// The network flag has to survive the whole IPC -> ToolContext -> jail path.
    /// Only the closed direction is asserted: opening it would make the test
    /// depend on the host actually having connectivity.
    #[tokio::test]
    async fn bash_has_no_network_unless_the_caller_asks() {
        if !jail::backend().enforces() {
            eprintln!("skipping: no sandbox backend on this host");
            return;
        }
        let data = unique_data_folder();
        let command = json!({"command": "exec 3<>/dev/tcp/1.1.1.1/53 && echo connected"});
        let out = execute(&data, "thread-network", "shell", command, None).await.unwrap();

        assert!(!out.content.contains("connected"), "got: {}", out.content);
        assert!(
            out.content.contains("Network access is disabled"),
            "a network refusal must explain itself, got: {}",
            out.content
        );
        let _ = std::fs::remove_dir_all(&data);
    }

    /// The sandbox is created by `execute_tool` itself: nothing else does.
    #[tokio::test]
    async fn first_tool_call_creates_the_sandbox() {
        let data = unique_data_folder();
        execute(&data, T1, "running_call", json!({}), None).await.unwrap();
        assert!(workspace::thread_workspace(&data, T1).unwrap().is_dir());
        let _ = std::fs::remove_dir_all(&data);
    }

    /// Memory is permanent: wiping a thread's sandbox leaves it untouched.
    #[tokio::test]
    async fn memory_outlives_the_threads() {
        let data = unique_data_folder();
        let df = data.to_string_lossy().to_string();

        memory_write(df.clone(), "prefs".into(), "user likes tabs".into())
            .await
            .unwrap();
        workspace::ensure_thread_workspace(&data, T1).await.unwrap();

        thread_workspace_delete(df.clone(), T1.into())
            .await
            .unwrap();
        assert!(!workspace::thread_workspace(&data, T1).unwrap().exists());

        let kept = memory_read(df, "prefs".into()).await.unwrap();
        assert_eq!(kept, "user likes tabs");
        let _ = std::fs::remove_dir_all(&data);
    }

    /// A sweep clears leftover sandboxes without touching the store.
    #[tokio::test]
    async fn sweep_keeps_live_threads_and_the_store() {
        let data = unique_data_folder();
        let df = data.to_string_lossy().to_string();
        memory_write(df.clone(), "prefs".into(), "keep me".into())
            .await
            .unwrap();
        for thread in [T1, T2] {
            workspace::ensure_thread_workspace(&data, thread).await.unwrap();
        }

        let removed = thread_workspace_sweep(df.clone(), vec![T1.to_string()])
            .await
            .unwrap();
        assert_eq!(removed, 1);
        assert!(workspace::thread_workspace(&data, T1).unwrap().is_dir());
        assert!(!workspace::thread_workspace(&data, T2).unwrap().exists());
        assert_eq!(
            memory_read(df.clone(), "prefs".into()).await.unwrap(),
            "keep me"
        );
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn a_traversing_thread_id_is_rejected() {
        let data = unique_data_folder();
        let df = data.to_string_lossy().to_string();
        for bad in ["../../..", "a/b", ""] {
            assert!(
                execute(&data, bad, "running_call", json!({}), None).await.is_err(),
                "expected {bad:?} to be rejected"
            );
            assert!(thread_workspace_delete(df.clone(), bad.into()).await.is_err(), "{bad:?}");
        }
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn only_the_tools_of_chats_are_there() {
        let data = unique_data_folder();
        for name in ["rm_rf", "read", "write", "memory_write"] {
            let err = execute(&data, T1, name, json!({}), Some(ShellMode::Unrestricted))
                .await
                .expect_err(name);
            assert!(err.message.contains("unknown built-in tool"), "{}", err.message);
        }
        assert!(!data.exists());
    }

    #[tokio::test]
    async fn memory_crud_roundtrip_in_the_permanent_store() {
        let data = unique_data_folder();
        let df = data.to_string_lossy().to_string();
        workspace_path(df.clone()).await.unwrap();

        assert!(memory_list(df.clone()).await.unwrap().is_empty());
        memory_write(df.clone(), "prefs".into(), "body".into())
            .await
            .unwrap();
        assert_eq!(memory_list(df.clone()).await.unwrap(), vec!["prefs"]);
        assert_eq!(
            memory_read(df.clone(), "prefs".into()).await.unwrap(),
            "body"
        );
        let entries = memory_catalog(df.clone()).await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "prefs");
        assert_eq!(entries[0].summary, "body");
        assert!(entries[0].mtime_ms > 0);
        memory_delete(df.clone(), "prefs".into())
            .await
            .unwrap();
        assert!(memory_list(df.clone()).await.unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&data);
    }
}
