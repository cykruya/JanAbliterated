//! Path helpers for the two roots the agent works against.
//!
//! **Store root** -- holds `memory/` and `skills/`. Long-term: memories and
//! skills outlive any single conversation, so on the desktop this is a permanent
//! directory in the Jan data folder. A project (the CLI agent) keeps its store
//! at `~/.jan/projects/<slug>` instead; both are just a store root to
//! everything downstream.
//!
//! **Project root** -- the sandbox the filesystem tools (read/ls/find/grep, and
//! later write/edit/bash) are confined to. On the desktop this is ephemeral and
//! per-thread, so one conversation's scratch files are invisible to the next.
//!
//! The two are deliberately disjoint: the store is not reachable from the
//! project root, so `escapes_project` alone keeps the general filesystem tools
//! out of memory and skills, which are reachable only through the dedicated
//! `memory_*`/`skill_*` tools.
//!
//! These live here rather than in `tools::handlers` because `skills` needs the
//! name guard too; keeping them in `handlers` made `handlers` and `skills`
//! mutually dependent.

use std::path::{Path, PathBuf};

const THREADS: &str = "threads";

/// `<store_root>/<kind>`, for `kind` in `{memory, skills}`.
pub fn store_dir(store_root: &Path, kind: &str) -> PathBuf {
    store_root.join(kind)
}

/// Where projects' stores live under a Jan home: `<jan_home>/projects`.
const PROJECTS: &str = "projects";

/// The directory a project stored its state in before it moved out of the
/// project: `<project_root>/.jan`. Only the launch migration reads it.
pub const LEGACY_DIR: &str = ".jan";

/// `~/.jan`, the user-wide agent home, or `None` when the home directory is
/// unset or degenerate (a `/` home would put every project's state at the
/// filesystem root).
///
/// Test builds of this crate resolve a per-process temp directory instead, so
/// no test writes into the developer's real `~/.jan`.
pub fn jan_home() -> Option<PathBuf> {
    #[cfg(test)]
    {
        Some(std::env::temp_dir().join(format!("jan-test-home-{}", std::process::id())))
    }
    #[cfg(not(test))]
    {
        #[cfg(windows)]
        let raw = std::env::var_os("USERPROFILE");
        #[cfg(not(windows))]
        let raw = std::env::var_os("HOME");
        let home = PathBuf::from(raw?);
        if home.parent().is_none() || home.as_os_str().is_empty() {
            return None;
        }
        Some(home.join(".jan"))
    }
}

/// The directory every surface hides from the general tools and the sandboxed
/// shell: the Jan home, holding `config.toml` (provider keys, hooks) and every
/// project's store. Only while `sandbox` is on; an unconfined run is the user
/// opting out of containment. The memory/skill tools reach the store by name
/// and are unaffected.
pub fn hidden_root(sandbox: bool) -> Option<PathBuf> {
    if sandbox {
        jan_home()
    } else {
        None
    }
}

/// `<jan_home>/projects`.
pub fn projects_dir(jan_home: &Path) -> PathBuf {
    jan_home.join(PROJECTS)
}

/// FNV-1a of the path's bytes, 8 hex digits. `DefaultHasher` is explicitly not
/// stable across Rust releases, and a project must find its store (and a
/// session its worktree) again after a toolchain upgrade.
fn path_hash(path: &Path) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in path.to_string_lossy().as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")[..8].to_string()
}

/// Directory name for a path: its own name plus a hash of the whole path, so
/// two checkouts of the same project never share a directory.
pub fn path_slug(path: &Path) -> String {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("repo");
    format!("{name}-{}", path_hash(path))
}

/// The path a project's store is keyed on: the project root, canonicalized,
/// with a linked git worktree mapped back onto its main checkout.
///
/// Without the mapping, a session running in `~/.jan/worktrees/<slug>/<id>`
/// would get a fresh, empty store and lose the project's memory, skills and
/// config. A subdirectory of a worktree maps to the same subdirectory of the
/// main checkout. Read straight from the `.git` file rather than by running
/// `git`, because this runs on every store lookup.
pub fn project_key(project_root: &Path) -> PathBuf {
    let root = project_root
        .canonicalize()
        .unwrap_or_else(|_| project_root.to_path_buf());
    for top in root.ancestors() {
        let dot_git = top.join(".git");
        if dot_git.is_dir() {
            return root;
        }
        if !dot_git.is_file() {
            continue;
        }
        // A linked worktree's `.git` is `gitdir: <main>/.git/worktrees/<name>`.
        let main = std::fs::read_to_string(&dot_git).ok().and_then(|raw| {
            let gitdir = PathBuf::from(raw.trim().strip_prefix("gitdir:")?.trim());
            let gitdir = if gitdir.is_absolute() { gitdir } else { top.join(gitdir) };
            let worktrees = gitdir.parent()?;
            if worktrees.file_name()? != "worktrees" {
                return None;
            }
            let common = worktrees.parent()?;
            if common.file_name()? != ".git" {
                return None;
            }
            common.parent().map(Path::to_path_buf)
        });
        return match (main, root.strip_prefix(top)) {
            (Some(main), Ok(rel)) if rel.as_os_str().is_empty() => main,
            (Some(main), Ok(rel)) => main.join(rel),
            _ => root,
        };
    }
    root
}

/// A project's store root under a given Jan home:
/// `<jan_home>/projects/<slug>`.
pub fn project_store_in(jan_home: &Path, project_root: &Path) -> PathBuf {
    projects_dir(jan_home).join(path_slug(&project_key(project_root)))
}

/// A project's store root: `~/.jan/projects/<slug>`, holding `agent.toml`,
/// `memory/`, `skills/`, `subagents/`, `plugins/` and threads.
///
/// Kept outside the project so the agent's own state never sits in the tree
/// its tools work on (nothing to hide, nothing to gitignore). With no usable
/// home directory it falls back to the legacy in-project location so the agent
/// still works.
pub fn project_store(project_root: &Path) -> PathBuf {
    project_store_at(jan_home().as_deref(), project_root)
}

/// [`project_store`] against an explicit Jan home, for callers that resolve the
/// home themselves (the app substitutes a temp home in its tests).
pub fn project_store_at(jan_home: Option<&Path>, project_root: &Path) -> PathBuf {
    match jan_home {
        Some(home) => project_store_in(home, project_root),
        None => legacy_project_store(project_root),
    }
}

/// Records which directory a store belongs to, since the slug alone only names
/// it. Read by the root memory index and by anything listing projects.
const PROJECT_META: &str = "project.json";

/// Record `project_root` in `<store>/project.json`. Rewritten only when it
/// changed, so a launch does not touch the file every time.
pub fn write_project_meta(store: &Path, project_root: &Path) -> std::io::Result<()> {
    let path = project_root.to_string_lossy().into_owned();
    if project_meta(store).as_deref() == Some(path.as_str()) {
        return Ok(());
    }
    std::fs::create_dir_all(store)?;
    let body = serde_json::json!({ "path": path });
    std::fs::write(store.join(PROJECT_META), format!("{body:#}\n"))
}

/// The project directory a store recorded, if any.
pub fn project_meta(store: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(store.join(PROJECT_META)).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    value.get("path")?.as_str().map(str::to_string)
}

/// Where a project kept its store before the move: `<project_root>/.jan/agent`.
pub fn legacy_project_store(project_root: &Path) -> PathBuf {
    project_root.join(LEGACY_DIR).join("agent")
}

/// The desktop's permanent store root: `<jan_data_folder>/agent-workspace`.
///
/// Never cleaned up -- this is what makes memories long-term. Resolving the Jan
/// data folder itself stays with the app (it owns the `JAN_DATA_FOLDER` override
/// and the configured `data_folder`); this crate only decides where inside it
/// the agent's directories live.
pub fn permanent_store(jan_data_folder: &Path) -> PathBuf {
    jan_data_folder.join("agent-workspace")
}

/// Where per-thread sandboxes live: `<permanent_store>/threads`.
///
/// A sibling of `memory/` and `skills/`, not a parent, so a thread's sandbox
/// root cannot contain the store and `escapes_project` refuses any path that
/// climbs out toward it.
pub fn threads_dir(jan_data_folder: &Path) -> PathBuf {
    permanent_store(jan_data_folder).join(THREADS)
}

/// A thread's ephemeral sandbox root:
/// `<jan_data_folder>/agent-workspace/threads/<thread_id>`.
pub fn thread_workspace(jan_data_folder: &Path, thread_id: &str) -> Result<PathBuf, String> {
    Ok(threads_dir(jan_data_folder).join(thread_segment(thread_id)?))
}

/// Supplies the Jan data folder the host app is configured with.
pub type DataFolderResolver = std::sync::Arc<dyn Fn() -> PathBuf + Send + Sync>;

static DATA_FOLDER_RESOLVER: std::sync::OnceLock<DataFolderResolver> = std::sync::OnceLock::new();

/// Install the process-wide data folder source. First call wins, like
/// `hooks::set_resolver`, so nothing can swap it out later.
pub fn set_data_folder_resolver(resolver: DataFolderResolver) {
    let _ = DATA_FOLDER_RESOLVER.set(resolver);
}

/// The Jan data folder an IPC command works in.
///
/// The commands take a `data_folder` argument, but it only stands in for what
/// the host already knows: everything containment rests on (the sandbox
/// location, the mask over settings and keys, the store) is derived from it,
/// so the host's value wins whenever one is installed. The argument is used
/// as-is only without a host, as in this crate's tests.
pub fn host_data_folder(requested: &str) -> PathBuf {
    pick_data_folder(
        DATA_FOLDER_RESOLVER.get().map(|resolve| resolve()),
        requested,
    )
}

fn pick_data_folder(host: Option<PathBuf>, requested: &str) -> PathBuf {
    host.unwrap_or_else(|| PathBuf::from(requested))
}

/// The session-scoped scratch directory: a subdirectory of the host temp dir
/// (e.g. `/tmp/jan-agent-<session>` on Linux), where `bash` scratch files
/// persist across calls for one session and the filesystem tools may write.
///
/// Every backend exposes it, but not the same way. Bubblewrap binds it over the
/// sandbox's `/tmp` -- only this session subdir, not the whole host `/tmp`, so
/// the shell sees its own scratch and none of the machine's other temp files --
/// and the tools remap `/tmp/...` back onto it. Seatbelt and AppContainer have
/// no mount, so it is reached by this real path and made writable by a policy
/// rule and an ACE respectively. Either way `TMPDIR`/`TMP`/`TEMP` point at it
/// (see `tools::jail::scratch_env_path`) and it is cleaned up with the session.
///
/// Pure path arithmetic: `session` is not checked here. Anything that reaches
/// the filesystem with an id from outside goes through [`ensure_scratch_dir`] or
/// [`remove_scratch_dir`], which accept only a valid [`thread_segment`].
pub fn scratch_dir(session: &str) -> PathBuf {
    std::env::temp_dir().join(format!("jan-agent-{session}"))
}

/// [`scratch_dir`] for an id that must first pass [`thread_segment`], so a
/// separator or `..` in it can never move the scratch out of `jan-agent-*`.
fn checked_scratch_dir(session: &str) -> Result<PathBuf, String> {
    Ok(scratch_dir(&thread_segment(session)?))
}

/// Create the session-scoped scratch directory (idempotent) and return it.
/// Must exist before the Linux sandbox binds it over `/tmp`. The caller owns
/// its teardown: thread deletion on the desktop, run end on the CLI, and
/// session end in the TUI.
pub async fn ensure_scratch_dir(session: &str) -> Result<PathBuf, String> {
    ensure_scratch_dir_path(&checked_scratch_dir(session)?).await
}

/// Create a scratch directory at an explicit path, hardening it against a
/// pre-planted symlink: the sandbox must never bind or trust an
/// attacker-selected directory as its sanctioned scratch. Refuses (fail
/// closed) when the target already exists as a symlink or is not a real
/// directory, and applies restrictive 0700 permissions on Unix so no other
/// local user can read the session's scratch files. `create_dir` (not
/// `create_dir_all`) is used so the final component is created directly and a
/// parent symlink cannot redirect it.
pub async fn ensure_scratch_dir_path(dir: &Path) -> Result<PathBuf, String> {
    match tokio::fs::symlink_metadata(dir).await {
        Ok(meta) => {
            if !meta.file_type().is_symlink() && meta.is_dir() {
                // Already a real directory; keep it.
            } else {
                return Err(format!(
                    "ERROR: scratch path {:?} is not a real directory",
                    dir
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if let Some(parent) = dir.parent() {
                tokio::fs::create_dir_all(parent)
                    .await
                    .map_err(|e| format!("ERROR: {e}"))?;
            }
            // `create_dir` (not `create_dir_all`) so the final component is made
            // directly and a parent symlink cannot redirect it. A concurrent
            // creator is fine: re-verify the existing node is a real directory.
            if let Err(e) = tokio::fs::create_dir(dir).await {
                if e.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(format!("ERROR: {e}"));
                }
            }
            // Re-verify after creation: a concurrent swap could have replaced
            // the freshly made directory with a symlink.
            match tokio::fs::symlink_metadata(dir).await {
                Ok(meta) if !meta.file_type().is_symlink() && meta.is_dir() => {}
                _ => {
                    return Err(format!(
                        "ERROR: scratch path {:?} is not a real directory",
                        dir
                    ))
                }
            }
        }
        Err(e) => return Err(format!("ERROR: {e}")),
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tokio::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).await;
    }
    Ok(dir.to_path_buf())
}

/// How long a scratch directory may sit untouched before the startup sweep
/// treats it as abandoned. Age-based rather than "remove every scratch at
/// startup" so a second Jan instance cannot wipe the first one's live scratch.
const SCRATCH_STALE_AFTER: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// Delete abandoned scratch directories in the host temp dir, returning how many
/// were removed.
///
/// Every scratch has an owner that removes it (run end, thread deletion, session
/// end), but a kill -9 or a power loss leaves one behind with nobody left to
/// claim it: the id it is keyed to lives in the caller's state, not on disk, so
/// no `keep` list can be reconstructed the way [`sweep_thread_workspaces`] does
/// it. Age is the only signal available, so anything untouched for
/// [`SCRATCH_STALE_AFTER`] is collected. Called once at startup.
///
/// Failures are silent per entry: another user's `jan-agent-*` in a shared
/// `/tmp` is not ours to delete and simply fails the unlink.
pub async fn sweep_stale_scratch_dirs() -> usize {
    sweep_scratch_older_than(&std::env::temp_dir(), SCRATCH_STALE_AFTER).await
}

/// Sweep an explicit directory so tests never collect another session's scratch.
async fn sweep_scratch_older_than(root: &Path, max_age: std::time::Duration) -> usize {
    let Ok(mut entries) = tokio::fs::read_dir(root).await else {
        return 0;
    };
    let mut removed = 0;
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !name.starts_with("jan-agent-") {
            continue;
        }
        // `symlink_metadata`: a symlink named like a scratch is not one, and
        // following it would delete whatever it points at.
        let Ok(meta) = tokio::fs::symlink_metadata(entry.path()).await else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        let stale = meta
            .modified()
            .ok()
            .and_then(|m| m.elapsed().ok())
            .is_some_and(|age| age >= max_age);
        if stale && tokio::fs::remove_dir_all(entry.path()).await.is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Delete a session's scratch directory. Idempotent: a missing scratch is Ok.
pub async fn remove_scratch_dir(session: &str) -> Result<(), String> {
    let dir = checked_scratch_dir(session)?;
    match tokio::fs::remove_dir_all(&dir).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("ERROR: {e}")),
    }
}

/// Create the permanent store and its `memory/`/`skills/` subdirectories,
/// returning the store root. Idempotent.
pub async fn ensure_permanent_store(jan_data_folder: &Path) -> Result<PathBuf, String> {
    let root = permanent_store(jan_data_folder);
    for kind in ["memory", "skills"] {
        tokio::fs::create_dir_all(store_dir(&root, kind))
            .await
            .map_err(|e| format!("ERROR: {e}"))?;
    }
    Ok(root)
}

/// Create a thread's sandbox root and return it. Idempotent.
///
/// The directory must exist before any tool runs: `escapes_project`
/// canonicalizes the root, and a missing root is treated as an escape, so every
/// call would otherwise be refused.
pub async fn ensure_thread_workspace(
    jan_data_folder: &Path,
    thread_id: &str,
) -> Result<PathBuf, String> {
    ensure_workspace_at(thread_workspace(jan_data_folder, thread_id)?).await
}

async fn ensure_workspace_at(dir: PathBuf) -> Result<PathBuf, String> {
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| format!("ERROR: {e}"))?;
    Ok(dir)
}

/// Delete a thread's sandbox. Idempotent: a missing sandbox is Ok.
pub async fn remove_thread_workspace(
    jan_data_folder: &Path,
    thread_id: &str,
) -> Result<(), String> {
    remove_workspace_at(thread_workspace(jan_data_folder, thread_id)?, thread_id).await
}

async fn remove_workspace_at(dir: PathBuf, id: &str) -> Result<(), String> {
    crate::tools::appcontainer::release(&dir);
    match tokio::fs::remove_dir_all(&dir).await {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("ERROR: {e}")),
    }
    // Wipe the host-temp scratch keyed to the same id.
    let _ = remove_scratch_dir(id).await;
    Ok(())
}

/// Delete every thread sandbox whose id is not in `keep`, returning how many
/// were removed.
///
/// Sandboxes are ephemeral, but a crash or a thread deleted while the app was
/// closed leaves one behind. Called at startup with the surviving thread ids so
/// leftovers cannot accumulate. An unreadable threads directory is not an error:
/// nothing has been created yet.
pub async fn sweep_thread_workspaces(
    jan_data_folder: &Path,
    keep: &[String],
) -> Result<usize, String> {
    sweep_workspaces_in(threads_dir(jan_data_folder), keep).await
}

async fn sweep_workspaces_in(dir: PathBuf, keep: &[String]) -> Result<usize, String> {
    // An empty keep list means "delete everything here", which is never what a
    // caller wants and is exactly what a failed load or a first-run race
    // produces. The sandbox may hold the only copy of the agent's work, so this
    // fails safe: callers that genuinely want a full wipe remove ids one by one.
    if keep.is_empty() {
        return Ok(0);
    }
    let Ok(mut entries) = tokio::fs::read_dir(&dir).await else {
        return Ok(0);
    };
    // Compare against sanitized ids: the directory name is the sanitized form,
    // so a raw id would fail to match its own sandbox and delete a live one.
    let keep: std::collections::HashSet<String> = keep
        .iter()
        .filter_map(|id| thread_segment(id).ok())
        .collect();
    let mut removed = 0;
    while let Ok(Some(entry)) = entries.next_entry().await {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        // Only names a valid id could have produced: anything else was not made
        // here, so it is left alone rather than swept.
        if keep.contains(&name) || thread_segment(&name).is_err() {
            continue;
        }
        crate::tools::appcontainer::release(&entry.path());
        if tokio::fs::remove_dir_all(entry.path()).await.is_ok() {
            removed += 1;
            // Wipe the host-temp scratch keyed to this id.
            let _ = remove_scratch_dir(&name).await;
        }
    }
    Ok(removed)
}

/// Names Windows maps to a device in every directory, in any case and also
/// with an extension (`nul.txt`). Checked on every OS so an id accepted on one
/// works on all of them.
fn is_windows_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    match stem.as_bytes() {
        [a, b, c] => matches!(&[*a, *b, *c], b"CON" | b"PRN" | b"AUX" | b"NUL"),
        [a, b, c, d] => matches!(&[*a, *b, *c], b"COM" | b"LPT") && d.is_ascii_digit(),
        _ => false,
    }
}

/// Sanitize a caller-supplied thread id into one safe path segment.
///
/// Stricter than [`workspace_filename`] on purpose: a thread id is generated,
/// never typed, so anything outside `[A-Za-z0-9_-]` is a bug. No dots and no
/// trimming, so `.`/`..` can never be produced. Kept identical to the desktop's
/// `validate_thread_id` (`src-tauri/src/core/threads/utils.rs`): an id one side
/// accepts the other must too.
pub fn thread_segment(thread_id: &str) -> Result<String, String> {
    let id = thread_id;
    let ok = !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        && !is_windows_device_name(id);
    if !ok {
        return Err(format!("ERROR: invalid thread id '{thread_id}'"));
    }
    Ok(id.to_string())
}

/// Sanitize a caller-supplied entry name into a safe `<stem>.md` filename.
/// Rejects path separators and `..` so the result can never escape the
/// store directory, NUL and Windows device names on every OS, and on Windows a
/// `:` (`C:x` is drive-relative and replaces the base it is joined to, `a:b`
/// names a data stream). `.md` is appended if absent.
pub fn workspace_filename(name: &str) -> Result<String, String> {
    workspace_filename_on(name, cfg!(windows))
}

/// [`workspace_filename`] with the Windows-only `:` rule as a flag, so both
/// platforms' behaviour can be tested on any host.
fn workspace_filename_on(name: &str, reject_colon: bool) -> Result<String, String> {
    let trimmed = name.trim();
    let stem = trimmed.strip_suffix(".md").unwrap_or(trimmed);
    // Checked on the stem, not the input: otherwise a bare "." passes and the
    // guard emits "..md", a name it would itself reject as input.
    if stem.is_empty()
        || stem.contains('/')
        || stem.contains('\\')
        || stem.contains("..")
        || stem.contains('\0')
        || (reject_colon && stem.contains(':'))
        || stem.chars().all(|c| c == '.')
        || is_windows_device_name(stem)
    {
        return Err(format!("ERROR: invalid name '{name}'"));
    }
    Ok(format!("{stem}.md"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    fn tmp_root(tag: &str) -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir().join(format!("jan_{tag}_{}_{}", std::process::id(), n))
    }

    fn unique_data_folder() -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir().join(format!("jan_ws_test_{}_{}", std::process::id(), n))
    }

    #[test]
    fn permanent_store_holds_memory_and_skills() {
        let store = permanent_store(Path::new("/data"));
        assert_eq!(store, Path::new("/data/agent-workspace"));
        assert_eq!(
            store_dir(&store, "memory"),
            Path::new("/data/agent-workspace/memory")
        );
    }

    /// A project's store lives under the Jan home, never inside the project.
    #[test]
    fn project_store_is_under_jan_home_projects() {
        let home = Path::new("/home/u/.jan");
        let store = project_store_in(home, Path::new("/nonexistent/src/jan"));
        assert_eq!(store, Path::new("/home/u/.jan/projects/jan-f1654549"));
        assert!(!project_store(Path::new("/p")).starts_with("/p"));
    }

    /// The slug is persisted as a directory name, so it is a wire value: pin it
    /// rather than letting a refactor quietly orphan every existing store.
    #[test]
    fn the_slug_hash_is_pinned() {
        assert_eq!(path_slug(Path::new("/home/u/src/jan")), "jan-582afba2");
    }

    /// A session in a linked worktree must share its main checkout's store.
    #[test]
    fn a_linked_worktree_keys_on_its_main_checkout() {
        let base = unique_data_folder();
        let main = base.join("main");
        std::fs::create_dir_all(main.join(".git").join("worktrees").join("w1")).unwrap();
        std::fs::create_dir_all(main.join("sub")).unwrap();
        let wt = base.join("wt");
        std::fs::create_dir_all(wt.join("sub")).unwrap();
        let gitdir = main.canonicalize().unwrap().join(".git/worktrees/w1");
        std::fs::write(wt.join(".git"), format!("gitdir: {}\n", gitdir.display())).unwrap();

        let main_key = project_key(&main);
        assert_eq!(project_key(&wt), main_key);
        assert_eq!(project_key(&wt.join("sub")), project_key(&main.join("sub")));
        assert_ne!(project_key(&main.join("sub")), main_key);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The whole point of the split: a thread sandbox is a sibling of the store,
    /// so no relative path from inside it stays within the sandbox and reaches
    /// memory. `escapes_project` refuses the climb.
    #[test]
    fn thread_workspace_does_not_contain_the_store() {
        let data = Path::new("/data");
        let thread = thread_workspace(data, "abc-123").unwrap();
        assert_eq!(thread, Path::new("/data/agent-workspace/threads/abc-123"));
        assert!(!store_dir(&permanent_store(data), "memory").starts_with(&thread));
    }

    #[tokio::test]
    async fn scratch_dir_lifecycle_is_session_keyed_and_removable() {
        let session = "t1";
        let scratch = scratch_dir(session);
        assert!(!scratch.exists());

        let created = ensure_scratch_dir(session).await.unwrap();
        assert_eq!(created, scratch);
        assert!(scratch.is_dir());

        std::fs::write(scratch.join("f"), b"x").unwrap();
        remove_scratch_dir(session).await.unwrap();
        assert!(!scratch.exists());
        // Idempotent.
        remove_scratch_dir(session).await.unwrap();
    }

    /// A scratch whose owner died (kill -9, power loss) has nobody left to
    /// remove it and no `keep` list to rebuild, so the startup sweep collects it
    /// by age. Nothing else in the temp dir is touched, and a fresh scratch
    /// survives the real 24h threshold.
    #[tokio::test]
    async fn stale_scratch_dirs_are_swept_and_fresh_ones_are_not() {
        let root = tmp_root("scratch_sweep");
        let orphan = root.join("jan-agent-orphan");
        ensure_scratch_dir_path(&orphan).await.unwrap();
        std::fs::write(orphan.join("spill.txt"), b"leaked").unwrap();
        let bystander = root.join("not-a-scratch");
        std::fs::create_dir_all(&bystander).unwrap();

        assert_eq!(
            sweep_scratch_older_than(&root, SCRATCH_STALE_AFTER).await,
            0,
            "a fresh scratch is live"
        );
        assert!(orphan.is_dir());

        assert_eq!(
            sweep_scratch_older_than(&root, std::time::Duration::ZERO).await,
            1
        );
        assert!(!orphan.exists(), "an abandoned scratch must be collected");
        assert!(
            bystander.is_dir(),
            "swept a directory that is not a scratch"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    /// The scratch root must never be a pre-planted symlink to another
    /// directory: the sandbox binds it as `/tmp`, so trusting a redirect would
    /// sanction an attacker-selected directory as the session's scratch.
    #[cfg(unix)]
    #[tokio::test]
    async fn scratch_root_refuses_a_pre_planted_symlink() {
        let dir = unique_data_folder();
        let outside = unique_data_folder();
        std::os::unix::fs::symlink(&outside, &dir).unwrap();
        let r = ensure_scratch_dir_path(&dir).await;
        assert!(r.is_err(), "symlinked scratch root accepted: {:?}", r);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    /// A freshly created scratch root is a real, restrictive directory.
    #[cfg(unix)]
    #[tokio::test]
    async fn scratch_root_creation_is_a_real_private_dir() {
        use std::os::unix::fs::PermissionsExt;
        let dir = unique_data_folder();
        let r = ensure_scratch_dir_path(&dir).await;
        assert_eq!(r.unwrap(), dir);
        let meta = std::fs::symlink_metadata(&dir).unwrap();
        assert!(!meta.file_type().is_symlink());
        assert!(meta.is_dir());
        assert_eq!(meta.permissions().mode() & 0o777, 0o700);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn thread_segment_rejects_traversal_and_separators() {
        for bad in [
            "", "  ", ".", "..", "...", "../x", "a/b", "a\\b", "a b", "a;b", "a$b", "évil",
            "v1.2", "a.", " padded", "padded ", "C:x", "a\0b",
        ] {
            assert!(
                thread_segment(bad).is_err(),
                "expected {bad:?} to be rejected"
            );
        }
        // Windows device names, in any case and with an extension.
        for bad in ["CON", "nul", "Aux", "com1", "LPT9", "nul.txt", "CON.tar.gz"] {
            assert!(
                thread_segment(bad).is_err(),
                "expected {bad:?} to be rejected"
            );
        }
        assert!(thread_segment(&"a".repeat(129)).is_err(), "over-long id");
    }

    #[test]
    fn thread_segment_accepts_generated_ids() {
        for ok in [
            "01H8XGJWBWBAQ",
            "3f2a9c1e-1234-4c9a-9b7e-000000000000",
            "thread_42",
            "temporary-chat",
            "CONSOLE",
            "COM10",
            "con_1",
        ] {
            assert_eq!(thread_segment(ok).unwrap(), ok);
        }
    }

    #[tokio::test]
    async fn scratch_dir_refuses_an_id_that_is_not_one_segment() {
        for bad in ["../x", "..", "a/b", "a\\b", "", "nul"] {
            assert!(ensure_scratch_dir(bad).await.is_err(), "{bad:?}");
            assert!(remove_scratch_dir(bad).await.is_err(), "{bad:?}");
        }
    }

    #[tokio::test]
    async fn ensure_permanent_store_creates_both_kinds() {
        let data = unique_data_folder();
        let root = ensure_permanent_store(&data).await.unwrap();
        assert!(store_dir(&root, "memory").is_dir());
        assert!(store_dir(&root, "skills").is_dir());
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn thread_workspace_lifecycle_is_idempotent() {
        let data = unique_data_folder();
        let dir = ensure_thread_workspace(&data, "t1").await.unwrap();
        assert!(dir.is_dir());
        ensure_thread_workspace(&data, "t1").await.unwrap();

        remove_thread_workspace(&data, "t1").await.unwrap();
        assert!(!dir.exists());
        remove_thread_workspace(&data, "t1").await.unwrap();
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn sweep_removes_only_unknown_threads() {
        let data = unique_data_folder();
        for id in ["live", "dead", "also-dead"] {
            ensure_thread_workspace(&data, id).await.unwrap();
        }
        let removed = sweep_thread_workspaces(&data, &["live".to_string()])
            .await
            .unwrap();
        assert_eq!(removed, 2);
        assert!(thread_workspace(&data, "live").unwrap().is_dir());
        assert!(!thread_workspace(&data, "dead").unwrap().exists());
        let _ = std::fs::remove_dir_all(&data);
    }

    /// The store sits beside `threads/`, so a sweep must never touch it.
    #[tokio::test]
    async fn sweep_leaves_memory_and_skills_alone() {
        let data = unique_data_folder();
        let store = ensure_permanent_store(&data).await.unwrap();
        ensure_thread_workspace(&data, "dead").await.unwrap();

        sweep_thread_workspaces(&data, &[]).await.unwrap();
        assert!(store_dir(&store, "memory").is_dir());
        assert!(store_dir(&store, "skills").is_dir());
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn sweep_on_a_fresh_install_is_not_an_error() {
        let data = unique_data_folder();
        assert_eq!(sweep_thread_workspaces(&data, &[]).await.unwrap(), 0);
    }

    #[test]
    fn filename_appends_md_once() {
        assert_eq!(workspace_filename("notes").unwrap(), "notes.md");
        assert_eq!(workspace_filename("notes.md").unwrap(), "notes.md");
        assert_eq!(workspace_filename("  notes  ").unwrap(), "notes.md");
    }

    #[test]
    fn filename_rejects_escapes() {
        for bad in ["", "  ", "../x", "a/b", "a\\b", "..", "a/../b", "a..b"] {
            assert!(
                workspace_filename(bad).is_err(),
                "expected {bad:?} to be rejected"
            );
        }
    }

    #[test]
    fn filename_rejects_nul_device_names_and_windows_drive_prefixes() {
        for bad in ["a\0b", "nul", "CON.md", "com1", "aux.txt"] {
            for reject_colon in [true, false] {
                assert!(workspace_filename_on(bad, reject_colon).is_err(), "{bad:?}");
            }
            assert!(crate::skills::safe_stem(bad).is_err(), "{bad:?}");
        }
        // `:` is refused on Windows only: elsewhere it is an ordinary character
        // that existing names may already use.
        for colon in ["C:x", "c:", "a:b", "C:x.md"] {
            assert!(workspace_filename_on(colon, true).is_err(), "{colon:?} on Windows");
            assert!(workspace_filename_on(colon, false).is_ok(), "{colon:?} elsewhere");
            assert_eq!(workspace_filename(colon).is_err(), cfg!(windows), "{colon:?}");
        }
        assert_eq!(workspace_filename("console").unwrap(), "console.md");
    }

    /// Dot-only and empty-stem names are rejected rather than turned into a
    /// hidden file. A bare "." used to yield "..md" -- contained, but a name the
    /// guard would reject as input.
    #[test]
    fn filename_rejects_dot_only_and_empty_stem() {
        for bad in [".", "..", "...", ".md", "  .md  "] {
            assert!(
                workspace_filename(bad).is_err(),
                "expected {bad:?} to be rejected"
            );
        }
    }
    #[test]
    fn host_data_folder_wins_over_the_requested_one() {
        let host = PathBuf::from("/host/Jan/data");
        assert_eq!(
            pick_data_folder(Some(host.clone()), "/Users/x/Library/LaunchAgents"),
            host
        );
        assert_eq!(pick_data_folder(Some(host.clone()), ""), host);
        // No host installed (this crate's tests): the argument is all there is.
        assert_eq!(
            pick_data_folder(None, "/tmp/data"),
            PathBuf::from("/tmp/data")
        );
    }

    /// An empty keep list is what a failed load or a first-run race produces,
    /// and the sandbox may hold the only copy of the agent's work. Deleting
    /// everything is never the intent, so it fails safe.
    #[tokio::test]
    async fn an_empty_keep_list_wipes_nothing() {
        let data = unique_data_folder();
        let t = ensure_thread_workspace(&data, "t").await.unwrap();

        assert_eq!(sweep_thread_workspaces(&data, &[]).await.unwrap(), 0);
        assert!(t.is_dir(), "thread sandbox survived an empty keep list");

        let _ = std::fs::remove_dir_all(&data);
    }
}
