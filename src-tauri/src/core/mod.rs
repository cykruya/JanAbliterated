pub mod app;
pub mod bundled;
// Native file dialogs/IO commands and the system/tray command surface are
// desktop-only; the CLI uses std::fs and its own tools.
pub mod filesystem;
pub mod mcp;
// Desktop-only: the webview navigation guard.
pub mod navigation;
pub mod openai_schema;
pub mod server;
// Desktop-only app setup (tray, theme, window wiring); pulls in Tauri GUI types
// (Wry/AppHandle) the headless `jan` CLI build does not link.
pub mod setup;
pub(crate) mod sse;
pub mod state;
pub mod system;
pub mod threads;
