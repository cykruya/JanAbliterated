//! Files the user attaches for an MCP server to deal with.
//!
//! A server says that it can by marking one of its tools in `tools/list` with
//! `"_meta": { "jan/fileUpload": { "accept": ["*.*"], "pathArgument": "path" } }`:
//! the names of the files it takes, and the argument of the tool that is the
//! path of one. Any server can: nothing here or in the web app goes by a
//! server's name. When the user sends such a file, Jan copies it into the
//! `uploads` folder of the chat's workspace and calls the tool with the path of
//! the copy, which is the server's to delete.
//!
//! Every call such a server gets says under the same key which folders these
//! are, so that it can let the model name files there, and no others.

use std::path::{Path, PathBuf};
use std::time::Duration;

use rmcp::model::{CallToolRequestParams, RequestMetaObject, Tool};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Runtime, State};
use tauri_plugin_agent_tools::tools::attachments::{copy_file, UPLOADS_DIR};
use tauri_plugin_agent_tools::workspace::ensure_thread_workspace;
use tokio::time::timeout;

use super::calls::list_tools;
use crate::core::{app::commands::get_jan_data_folder_path, state::AppState};

const UPLOAD_META: &str = "jan/fileUpload";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Handler {
    path_argument: String,
}

fn handler(tools: &[Tool]) -> Option<(&Tool, Handler)> {
    tools.iter().find_map(|tool| {
        let mark = tool.meta.as_ref()?.get(UPLOAD_META)?;
        Some((tool, Handler::deserialize(mark).ok()?))
    })
}

struct Folders {
    work: PathBuf,
    uploads: PathBuf,
}

impl Folders {
    async fn of<R: Runtime>(app: &AppHandle<R>, thread_id: &str) -> Result<Self, String> {
        let work = ensure_thread_workspace(&get_jan_data_folder_path(app.clone()), thread_id).await?;
        let uploads = work.join(UPLOADS_DIR);
        Ok(Self { work, uploads })
    }

    fn meta(&self) -> RequestMetaObject {
        let folders = json!({ "workFolder": self.work, "uploadFolder": self.uploads });
        let meta: Map<String, Value> = [(UPLOAD_META.to_string(), folders)].into_iter().collect();
        serde_json::from_value(Value::Object(meta)).expect("an object of JSON")
    }
}

/// What a call to one of `tools` says of the chat's folders: nothing, unless
/// the server deals with files.
pub async fn folders_for<R: Runtime>(
    app: &AppHandle<R>,
    tools: &[Tool],
    thread_id: &str,
) -> Result<Option<RequestMetaObject>, String> {
    match handler(tools) {
        Some(_) => Ok(Some(Folders::of(app, thread_id).await?.meta())),
        None => Ok(None),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Upload {
    pub tool: String,
    /// What the server answered, or why there is no answer.
    pub text: String,
    /// The copy, if the server did not take it.
    pub kept: Option<String>,
}

/// Hands a copy of the file `source` to the MCP server `name`.
#[tauri::command]
pub async fn upload_to_mcp_server<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    name: String,
    thread_id: String,
    source: String,
) -> Result<Upload, String> {
    let peer = state
        .mcp_servers
        .lock()
        .await
        .get(&name)
        .map(|service| service.peer().clone())
        .ok_or_else(|| format!("The MCP server {name} is not running"))?;
    let limit = state.mcp_settings.lock().await.list_tools_timeout_duration();
    let tools = list_tools(&name, &peer, limit)
        .await
        .map_err(|_| no_answer(limit))?
        .map_err(|e| e.to_string())?;
    let (tool, Handler { path_argument }) = handler(&tools)
        .ok_or_else(|| format!("The MCP server {name} does not handle file uploads"))?;

    let folders = Folders::of(&app, &thread_id).await?;
    let (copy, size) = {
        let uploads = folders.uploads.clone();
        tokio::task::spawn_blocking(move || copy_into(Path::new(&source), &uploads))
            .await
            .map_err(|e| e.to_string())??
    };
    let path = copy.to_string_lossy().into_owned();

    let mut params = CallToolRequestParams::new(tool.name.clone());
    params.arguments = Some([(path_argument, Value::String(path.clone()))].into_iter().collect());
    params.meta = Some(folders.meta());
    super::calls::name_chat(&name, &peer, &thread_id, &mut params);
    let limit = state.mcp_settings.lock().await.upload_timeout_duration(size);
    log::info!("Handing {path} to {} of the MCP server {name}", tool.name);
    let (text, taken) = match timeout(limit, peer.call_tool(params)).await {
        Ok(Ok(result)) => {
            let text: Vec<&str> =
                result.content.iter().filter_map(|part| part.as_text().map(|t| t.text.as_str())).collect();
            (text.join("\n"), result.is_error != Some(true))
        }
        Ok(Err(e)) => (e.to_string(), false),
        Err(_) => (no_answer(limit), false),
    };
    Ok(Upload { tool: tool.name.to_string(), text, kept: (!taken).then_some(path) })
}

fn no_answer(limit: Duration) -> String {
    format!("There was no answer within {} seconds", limit.as_secs())
}

fn copy_into(source: &Path, folder: &Path) -> Result<(PathBuf, u64), String> {
    std::fs::create_dir_all(folder).map_err(|e| format!("cannot create {}: {e}", folder.display()))?;
    let copy = copy_file(source, folder)?;
    let size = std::fs::metadata(&copy).map(|meta| meta.len()).unwrap_or(0);
    Ok((copy, size))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(value: Value) -> Tool {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn the_tool_that_takes_files_is_the_one_marked_for_it() {
        let schema = json!({ "type": "object" });
        let plain = tool(json!({ "name": "upload", "inputSchema": schema }));
        let broken = tool(json!({
            "name": "broken", "inputSchema": schema, "_meta": { "jan/fileUpload": { "accept": ["*.*"] } }
        }));
        let marked = tool(json!({
            "name": "take", "inputSchema": schema,
            "_meta": { "jan/fileUpload": { "accept": ["*.pdf"], "pathArgument": "file" } }
        }));
        assert!(handler(&[plain.clone(), broken.clone()]).is_none());
        let tools = [plain, broken, marked];
        let (tool, Handler { path_argument }) = handler(&tools).unwrap();
        assert_eq!((&*tool.name, &*path_argument), ("take", "file"));
    }

    #[test]
    fn a_call_says_which_folders_it_is_about() {
        let work = PathBuf::from("/data/threads/1");
        let folders = Folders { uploads: work.join(UPLOADS_DIR), work };
        assert_eq!(
            serde_json::to_value(folders.meta()).unwrap(),
            json!({ "jan/fileUpload": {
                "workFolder": "/data/threads/1",
                "uploadFolder": Path::new("/data/threads/1").join("uploads"),
            } })
        );
    }
}
