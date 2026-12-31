const COMMANDS: &[&str] = &[
    "workspace_path",
    "thread_workspace_delete",
    "thread_workspace_sweep",
    "memory_list",
    "memory_read",
    "memory_write",
    "memory_catalog",
    "memory_delete",
    "tool_schemas",
    "check_shell",
    "is_localhost_allowed",
    "allow_localhost",
    "is_git_allowed",
    "allow_git",
    "sandbox_status",
    "copy_to_workspace",
    "execute_tool",
    "cancel_thread_shell",
    "close_shell",
    "running_calls",
    "stop_call",
    "take_call_reports",
];

fn main() {
    #[cfg(feature = "tauri")]
    tauri_plugin::Builder::new(COMMANDS).build();

    #[cfg(not(feature = "tauri"))]
    let _ = COMMANDS;
}
