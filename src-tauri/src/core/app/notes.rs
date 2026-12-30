//! What the user has made of the notes that tools add to their results.

use super::web_access::setting;

/// Lets the tools use the user's notes, in the app and in the CLI.
pub fn install() {
    tauri_plugin_agent_tools::notes::changed_by(changed_text);
}

/// What the user has made of one of Jan's own texts for models, from the store of
/// `usePrompts` in the web app.
fn changed_text(id: &str) -> Option<String> {
    let prompts: serde_json::Value = serde_json::from_str(&setting("setting-prompts")?).ok()?;
    Some(prompts["state"]["texts"][id].as_str()?.to_string())
}
