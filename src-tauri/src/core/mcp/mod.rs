// The MCP servers that ship with the app.
#[cfg(not(feature = "cli"))]
pub mod bundled;
pub(crate) mod calls;
// Tauri command surface + the AppHandle-driven server lifecycle are
// desktop-only; the CLI drives MCP through `core::cli::mcp`.
#[cfg(not(feature = "cli"))]
pub mod commands;
pub mod constants;
#[cfg(not(feature = "cli"))]
pub mod details;
#[cfg(not(feature = "cli"))]
pub mod uploads;
#[cfg(not(feature = "cli"))]
pub mod headers;
#[cfg(not(feature = "cli"))]
pub mod helpers;
pub mod models;
// OAuth for remote MCP servers: Tauri-free so the CLI drives it today and the
// desktop activation stack can adopt it unchanged.
pub mod oauth;
#[cfg(not(feature = "cli"))]
pub mod progress;
// The server direction: Jan's own toolset offered to other agents. Tauri-free,
// so it is built in both feature configs.
pub mod server;
#[cfg(not(feature = "cli"))]
mod sse;
pub mod truncate;

#[cfg(test)]
#[cfg(not(feature = "cli"))]
mod tests;
#[cfg(all(test, not(feature = "cli")))]
mod remote_tests;
