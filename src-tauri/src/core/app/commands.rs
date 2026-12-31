use std::{
    fs,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Runtime, State};

use super::constants::CONFIGURATION_FILE_NAME;
use super::models::AppConfiguration;
use super::paths;
use super::helpers::copy_dir_recursive;
use crate::core::state::AppState;

/// Canonical Jan app support directory (`%APPDATA%/JanAbliterated` on Windows).
fn resolve_human_readable_app_data_dir() -> Option<PathBuf> {
    paths::data_dir().map(|d| d.join(env!("CARGO_PKG_NAME")))
}

fn app_data_dir_with_fallback<R: Runtime>(app_handle: &tauri::AppHandle<R>) -> PathBuf {
    let package_name = env!("CARGO_PKG_NAME");
    paths::data_dir_for(app_handle)
        .unwrap_or_else(|err| {
            log::error!("Failed to get data directory: {err}. Using home directory instead.");

            let home_dir = std::env::var(if cfg!(target_os = "windows") {
                "USERPROFILE"
            } else {
                "HOME"
            })
            .expect("Failed to determine the home directory");

            PathBuf::from(home_dir)
        })
        .join(package_name)
}

/// Resolve the Jan config file path without an AppHandle (for CLI use).
/// It is `%APPDATA%/JanAbliterated/settings.json` (or OS equivalent).
pub fn resolve_config_file_path() -> PathBuf {
    let app_data = resolve_human_readable_app_data_dir().unwrap_or_else(|| {
        let package_name = env!("CARGO_PKG_NAME");
        let home = std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .unwrap_or_default();
        PathBuf::from(home).join(package_name)
    });

    app_data.join(CONFIGURATION_FILE_NAME)
}


/// Resolve the Jan data folder path without an AppHandle (for CLI use).
/// Reads AppConfiguration from the config file; falls back to the default location.
pub fn resolve_jan_data_folder() -> PathBuf {
    // Explicit override wins on every platform. `dirs::data_dir()` reads
    // XDG_DATA_HOME only on Linux, so tests/headless consumers need a portable
    // way to redirect the data folder without relying on OS-specific env.
    if let Ok(folder) = std::env::var("JAN_DATA_FOLDER") {
        if !folder.is_empty() {
            return PathBuf::from(folder);
        }
    }

    let config_file = resolve_config_file_path();

    if config_file.exists() {
        if let Ok(content) = fs::read_to_string(&config_file) {
            if let Ok(config) = serde_json::from_str::<AppConfiguration>(&content) {
                return PathBuf::from(config.data_folder);
            }
        }
    }

    // Default: data_dir/JanAbliterated/data  (mirrors default_data_folder_path)
    let app_name = std::env::var("APP_NAME").unwrap_or_else(|_| env!("CARGO_PKG_NAME").to_string());
    if let Some(data_dir) = paths::data_dir() {
        return data_dir.join(&app_name).join("data");
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_default();
    PathBuf::from(home).join(&app_name).join("data")
}

#[tauri::command]
pub fn get_app_configurations<R: Runtime>(app_handle: tauri::AppHandle<R>) -> AppConfiguration {
    let mut app_default_configuration = AppConfiguration::default();

    if std::env::var("CI").unwrap_or_default() == "e2e" {
        return app_default_configuration;
    }

    let app_path = app_data_dir_with_fallback(&app_handle);
    if let Err(err) = fs::create_dir_all(&app_path) {
        log::warn!("Failed to create {}: {err}", app_path.display());
    }

    let configuration_file = app_path.join(CONFIGURATION_FILE_NAME);

    let default_data_folder = default_data_folder_path(app_handle.clone());

    if !configuration_file.exists() {
        log::info!("App config not found, creating default config at {configuration_file:?}");

        app_default_configuration.data_folder = default_data_folder;

        if let Err(err) = fs::write(
            &configuration_file,
            serde_json::to_string(&app_default_configuration).unwrap(),
        ) {
            log::error!("Failed to create default config: {err}");
        }

        return app_default_configuration;
    }

    match fs::read_to_string(&configuration_file) {
        Ok(content) => {
            match serde_json::from_str::<AppConfiguration>(&content) {
                Ok(app_configurations) => app_configurations,
                Err(err) => {
                    log::error!("Failed to parse app config, returning default config instead. Error: {err}");
                    // Use the proper default data folder path, not the relative "./data"
                    app_default_configuration.data_folder = default_data_folder;
                    app_default_configuration
                }
            }
        }
        Err(err) => {
            log::error!(
                "Failed to read app config, returning default config instead. Error: {err}"
            );
            // Use the proper default data folder path, not the relative "./data"
            app_default_configuration.data_folder = default_data_folder;
            app_default_configuration
        }
    }
}

/// Save the app configuration from the frontend.
///
/// `data_folder` is kept as stored: the folder every data-folder check is
/// measured against only moves through [`change_app_data_folder`], which
/// validates the target and copies the data across.
#[tauri::command]
pub fn update_app_configuration<R: Runtime>(
    app_handle: tauri::AppHandle<R>,
    configuration: AppConfiguration,
) -> Result<(), String> {
    let mut configuration = configuration;
    configuration.data_folder = get_app_configurations(app_handle.clone()).data_folder;
    write_app_configuration(app_handle, configuration)
}

/// Write the app configuration as given, `data_folder` included. Backend only.
pub(crate) fn write_app_configuration<R: Runtime>(
    app_handle: tauri::AppHandle<R>,
    configuration: AppConfiguration,
) -> Result<(), String> {
    let configuration_file = get_configuration_file_path(app_handle);
    log::info!("write_app_configuration, configuration_file: {configuration_file:?}");

    fs::write(
        configuration_file,
        serde_json::to_string(&configuration).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_jan_data_folder_path<R: Runtime>(app_handle: tauri::AppHandle<R>) -> PathBuf {
    if cfg!(test) {
        use std::cell::RefCell;
        thread_local! {
            static TEST_DATA_DIR: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
        }

        return TEST_DATA_DIR.with(|dir| {
            let mut dir = dir.borrow_mut();
            if dir.is_none() {
                let unique_id = std::thread::current().id();
                let timestamp = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                let path = std::env::current_dir()
                    .unwrap_or_else(|_| PathBuf::from("."))
                    .join(format!("test-data-{unique_id:?}-{timestamp}"));
                let _ = fs::create_dir_all(&path);
                *dir = Some(path);
            }
            dir.clone().unwrap()
        });
    }

    let app_configurations = get_app_configurations(app_handle);
    PathBuf::from(app_configurations.data_folder)
}

#[tauri::command]
pub fn get_configuration_file_path<R: Runtime>(app_handle: tauri::AppHandle<R>) -> PathBuf {
    let app_path = app_data_dir_with_fallback(&app_handle);
    if let Err(err) = fs::create_dir_all(&app_path) {
        log::warn!("Failed to create {}: {err}", app_path.display());
    }
    app_path.join(CONFIGURATION_FILE_NAME)
}

#[tauri::command]
pub fn default_data_folder_path<R: Runtime>(app_handle: tauri::AppHandle<R>) -> String {
    let mut path = paths::data_dir_for(&app_handle).unwrap_or_else(|err| {
        log::error!("Failed to get data directory: {err}. Falling back to home directory.");
        let home = std::env::var(if cfg!(target_os = "windows") {
            "USERPROFILE"
        } else {
            "HOME"
        })
        .unwrap_or_else(|_| ".".to_string());
        PathBuf::from(home)
    });

    let app_name = std::env::var("APP_NAME")
        .unwrap_or_else(|_| app_handle.config().product_name.clone().unwrap());
    path.push(app_name);
    path.push("data");

    let mut path_str = path.to_string_lossy().into_owned();

    if let Some(stripped) = path_str.strip_suffix(".ai.app") {
        path_str = stripped.to_string();
    }

    path_str
}

#[tauri::command]
pub fn get_user_home_path<R: Runtime>(app: AppHandle<R>) -> String {
    get_app_configurations(app.clone()).data_folder
}

#[tauri::command]
pub fn change_app_data_folder<R: Runtime>(
    app_handle: tauri::AppHandle<R>,
    new_data_folder: String,
) -> Result<(), String> {
    // Get current data folder path
    let current_data_folder = get_jan_data_folder_path(app_handle.clone());
    let new_data_folder_path = PathBuf::from(&new_data_folder);
    validate_new_data_folder(&new_data_folder_path, dirs::home_dir().as_deref())?;

    // Create the new data folder if it doesn't exist
    if !new_data_folder_path.exists() {
        fs::create_dir_all(&new_data_folder_path)
            .map_err(|e| format!("Failed to create new data folder: {e}"))?;
    }

    // Copy all files from the old folder to the new one
    if current_data_folder.exists() {
        log::info!("Copying data from {current_data_folder:?} to {new_data_folder_path:?}");

        // Check if this is a parent directory to avoid infinite recursion
        if new_data_folder_path.starts_with(&current_data_folder) {
            return Err(
                "New data folder cannot be a subdirectory of the current data folder".to_string(),
            );
        }
        copy_dir_recursive(
            &current_data_folder,
            &new_data_folder_path,
            &[".uvx", ".npx", "openclaw"],
        )
        .map_err(|e| format!("Failed to copy data to new folder: {e}"))?;
    } else {
        log::info!("Current data folder does not exist, nothing to copy");
    }

    // Update the configuration to point to the new folder
    let mut configuration = get_app_configurations(app_handle.clone());
    configuration.data_folder = new_data_folder;

    // Save the updated configuration
    write_app_configuration(app_handle, configuration)
}

/// Folders that hold the OS or installed programs. A data folder at or inside
/// one is refused.
fn system_dirs() -> Vec<PathBuf> {
    if cfg!(windows) {
        let mut dirs = Vec::new();
        for (var, fallback) in [
            ("SystemRoot", r"C:\Windows"),
            ("ProgramFiles", r"C:\Program Files"),
            ("ProgramFiles(x86)", r"C:\Program Files (x86)"),
        ] {
            dirs.push(PathBuf::from(fallback));
            if let Some(v) = std::env::var_os(var) {
                dirs.push(PathBuf::from(v));
            }
        }
        dirs
    } else {
        [
            "/System", "/Library", "/Applications", "/usr", "/bin", "/sbin", "/etc", "/dev",
            "/proc", "/sys", "/boot", "/lib", "/lib64", "/private/etc",
        ]
        .iter()
        .map(PathBuf::from)
        .collect()
    }
}

/// `path` with symlinks resolved as far as it exists: the deepest existing
/// ancestor is canonicalized and the rest appended, so a target that is still
/// to be created is judged by where it will really land.
fn resolve_existing_prefix(path: &Path) -> PathBuf {
    let mut rest = Vec::new();
    let mut cur = path;
    loop {
        if let Ok(real) = fs::canonicalize(cur) {
            return rest.iter().rev().fold(real, |acc, c| acc.join(c));
        }
        match (cur.parent(), cur.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_os_string());
                cur = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}

/// Lower-cased on Windows, whose paths compare case-insensitively.
fn comparable(path: &Path) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(path.to_string_lossy().to_lowercase())
    } else {
        path.to_path_buf()
    }
}

/// Refuse a data folder that would make the data-folder checks meaningless:
/// a filesystem root, the home folder or one of its ancestors, or a system
/// folder. Anything else keeps working as before.
fn validate_new_data_folder(path: &Path, home: Option<&Path>) -> Result<(), String> {
    use std::path::Component;
    if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("The data folder must be an absolute path".to_string());
    }
    let refuse = || Err(format!("{} cannot be used as the data folder", path.display()));
    for candidate in [path.to_path_buf(), resolve_existing_prefix(path)] {
        if candidate.parent().is_none() {
            return refuse();
        }
        let candidate = comparable(&candidate);
        if let Some(home) = home {
            for h in [home.to_path_buf(), resolve_existing_prefix(home)] {
                if comparable(&h).starts_with(&candidate) {
                    return refuse();
                }
            }
        }
        for dir in system_dirs() {
            for d in [resolve_existing_prefix(&dir), dir] {
                if candidate.starts_with(comparable(&d)) {
                    return refuse();
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn app_token(state: State<'_, AppState>) -> Option<String> {
    state.app_token.clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn data_folder_refuses_roots_home_and_system_folders() {
        let tmp = tempdir().expect("temp dir");
        let home = tmp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let mut bad = vec![
            home.clone(),
            home.parent().unwrap().to_path_buf(),
            PathBuf::from("relative/data"),
            home.join("x").join("..").join("..").join("y"),
        ];
        if cfg!(windows) {
            bad.extend(
                [r"C:\", r"D:\", r"C:\Windows", r"c:\windows\jan", r"C:\Program Files\Jan"]
                    .map(PathBuf::from),
            );
        } else {
            bad.extend(
                ["/", "/usr", "/usr/local/jan", "/etc/jan", "/System", "/Library/Jan", "/bin"]
                    .map(PathBuf::from),
            );
        }
        for p in bad {
            assert!(validate_new_data_folder(&p, Some(&home)).is_err(), "{p:?}");
        }
        for ok in [home.join("jan-data"), home.join("Documents").join("Jan"), tmp.path().join("elsewhere")] {
            assert!(validate_new_data_folder(&ok, Some(&home)).is_ok(), "{ok:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn data_folder_follows_a_symlink_to_home() {
        let tmp = tempdir().expect("temp dir");
        let home = tmp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&home, &link).unwrap();
        assert!(validate_new_data_folder(&link, Some(&home)).is_err());
        assert!(validate_new_data_folder(&link.join("jan"), Some(&home)).is_ok());
    }
}
