//! Files that ship with the app and are used from where the installer put them:
//! `<app>/resources/...`.

use std::path::{Component, Path, PathBuf};

use tauri::{AppHandle, Manager, Runtime};

use crate::core::app::commands::get_jan_data_folder_path;

const EMBEDDER: &str = "resources/models/all-MiniLM-L6-v2-ggml-model-f16.gguf";
const HELP: &str = "resources/help/jan-help.chm";

/// The installed copy of `relative`, or why there is none. Without the `\\?\`
/// that Tauri puts before the folder on Windows: programs such as the help
/// viewer show an empty page for such a path.
pub fn resource<R: Runtime>(app: &AppHandle<R>, relative: &str) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("Cannot tell where JanAbliterated is installed: {e}"))?;
    let path = dunce::simplified(&dir).join(relative);
    if path.is_file() {
        Ok(path)
    } else {
        Err(format!(
            "{} is missing. Run the JanAbliterated installer again to restore it.",
            path.display()
        ))
    }
}

/// Copies the small embedding model setup tests with into the models folder,
/// where the engine lists models from. Returns the path of the copy.
#[tauri::command]
pub async fn install_bundled_embedder<R: Runtime>(
    app: AppHandle<R>,
    model_id: String,
) -> Result<String, String> {
    let source = resource(&app, EMBEDDER)?;
    let models = get_jan_data_folder_path(app)
        .join("llamacpp")
        .join("models");
    tauri::async_runtime::spawn_blocking(move || copy_model(&source, &models, &model_id))
        .await
        .map_err(|e| e.to_string())?
        .map(|path| path.to_string_lossy().into_owned())
}

fn copy_model(source: &Path, models: &Path, model_id: &str) -> Result<PathBuf, String> {
    let mut parts = Path::new(model_id).components();
    if !matches!(
        (parts.next(), parts.next()),
        (Some(Component::Normal(_)), None)
    ) {
        return Err(format!("Not a model name: {model_id:?}"));
    }
    let dir = models.join(model_id);
    let target = dir.join("model.gguf");
    let size = |path: &Path| std::fs::metadata(path).map(|m| m.len()).ok();
    if size(&target).is_some() && size(&target) == size(source) {
        return Ok(target);
    }
    // Copied aside and renamed, so an interrupted copy is never taken for a model.
    let partial = dir.join("model.gguf.part");
    std::fs::create_dir_all(&dir)
        .and_then(|()| std::fs::copy(source, &partial))
        .and_then(|_| std::fs::rename(&partial, &target))
        .map_err(|e| format!("Failed to install {}: {e}", target.display()))?;
    Ok(target)
}

/// Opens the manual, at `topic` (`/desktop/mcp.html#anchor`) when given.
#[tauri::command]
pub fn open_help<R: Runtime>(app: AppHandle<R>, topic: Option<String>) -> Result<(), String> {
    let help = resource(&app, HELP)?;
    #[cfg(windows)]
    {
        let windows = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
        std::process::Command::new(Path::new(&windows).join("hh.exe"))
            .arg(help_target(&help, topic.as_deref()))
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Failed to open the help: {e}"))
    }
    #[cfg(not(windows))]
    {
        use tauri_plugin_opener::OpenerExt;
        let _ = topic;
        app.opener()
            .open_path(help.to_string_lossy(), None::<&str>)
            .map_err(|e| format!("Failed to open the help: {e}"))
    }
}

/// How HTML Help names a page of a file: `file.chm::/page.html#anchor`.
#[cfg(any(windows, test))]
fn help_target(help: &Path, topic: Option<&str>) -> std::ffi::OsString {
    let mut target = help.as_os_str().to_os_string();
    if let Some(topic) = topic.filter(|t| t.starts_with('/')) {
        target.push("::");
        target.push(topic);
    }
    target
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_embedder_is_copied_once() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("shipped.gguf");
        std::fs::write(&source, "GGUF").unwrap();
        let models = dir.path().join("models");

        let path = copy_model(&source, &models, "mini").unwrap();
        assert_eq!(path, models.join("mini").join("model.gguf"));
        assert_eq!(std::fs::read(&path).unwrap(), b"GGUF");
        let written = std::fs::metadata(&path).unwrap().modified().unwrap();
        copy_model(&source, &models, "mini").unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().modified().unwrap(),
            written
        );

        // Cut short by a crash: replaced.
        std::fs::write(&path, "GG").unwrap();
        copy_model(&source, &models, "mini").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"GGUF");
    }

    #[test]
    fn a_model_name_cannot_leave_the_models_folder() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["", "..", "../x", "a/b", "/abs"] {
            assert!(
                copy_model(Path::new("x"), dir.path(), name).is_err(),
                "{name:?}"
            );
        }
    }

    #[test]
    fn a_help_topic_is_a_page_of_the_file() {
        let help = Path::new("jan-help.chm");
        assert_eq!(help_target(help, None), "jan-help.chm");
        assert_eq!(
            help_target(help, Some("/desktop/mcp.html#a")),
            "jan-help.chm::/desktop/mcp.html#a"
        );
        assert_eq!(help_target(help, Some("https://jan.ai")), "jan-help.chm");
    }
}
