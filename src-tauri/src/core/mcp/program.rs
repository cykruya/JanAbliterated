//! The program of an MCP server, as the user has set it.
//!
//! In `command` and `args`, a macro stands for something of the app: `$(NODE)`,
//! `$(MCPSERVERS)`, `$(BUN)` and `$(UV)`. Any other name is a variable of the
//! environment. That is how the servers that come with the app are configured, too.
//! What a server gets in `env` is up to the server, macros included.

use std::ffi::OsStr;
use std::path::{Path, PathBuf, MAIN_SEPARATOR};

use serde_json::Value;
use tauri_plugin_agent_tools::macros::{fill, mentions};
#[cfg(windows)]
use tauri_plugin_agent_tools::tools::proc::find_program_in;

/// The Node.js of the app.
const NODE: &str = "NODE";
/// The folder of the servers that come with the app. Ends in a separator, like the
/// folders of Visual Studio.
const MCPSERVERS: &str = "MCPSERVERS";
const BUN: &str = "BUN";
const UV: &str = "UV";

#[derive(Debug, PartialEq)]
pub struct Program {
    pub path: PathBuf,
    pub args: Vec<String>,
}

/// What to run for `command` and `args`. `app` is the folder the app is installed in,
/// `replacements` the setting (see [`replacement`]), and `folders` the `PATH`.
pub fn program(
    command: &str,
    args: &[Value],
    replacements: &str,
    app: &Path,
    folders: &OsStr,
) -> Result<Program, String> {
    let mut words = replacement(replacements, command).unwrap_or_else(|| vec![command.to_string()]);
    words.extend(args.iter().filter_map(Value::as_str).map(str::to_string));
    if words.iter().any(|word| mentions(word, NODE)) && node(app).is_none() {
        return Err("The Node.js of JanAbliterated was not found. Run the installer of JanAbliterated \
                    again, or set the path of another one instead of $(NODE)."
            .to_string());
    }
    let mut words = words.iter().map(|word| expand(word, app));
    Ok(Program {
        path: find(&words.next().unwrap_or_default(), folders)?,
        args: words.collect(),
    })
}

/// What the user has the app run instead of `command`, if anything. The setting has a
/// line for each: `npx = $(BUN) x`.
fn replacement(setting: &str, command: &str) -> Option<Vec<String>> {
    setting
        .lines()
        .filter_map(|line| line.split_once('='))
        .find(|(name, _)| name.trim() == command.trim())
        .map(|(_, words)| split(words))
        .filter(|words| !words.is_empty())
}

/// The words of a command line. One in quotation marks may contain spaces.
fn split(line: &str) -> Vec<String> {
    let mut words = vec![];
    let mut word = None;
    let mut quoted = false;
    for c in line.trim().chars() {
        match c {
            '"' => {
                quoted = !quoted;
                word.get_or_insert_with(String::new);
            }
            c if c.is_whitespace() && !quoted => words.extend(word.take()),
            c => word.get_or_insert_with(String::new).push(c),
        }
    }
    words.extend(word);
    words
}

fn expand(text: &str, app: &Path) -> String {
    let own = |name: &str| {
        let ending = if cfg!(windows) { ".exe" } else { "" };
        app.join(format!("{name}{ending}")).display().to_string()
    };
    fill(text, |name| {
        Some(match name.to_ascii_uppercase().as_str() {
            NODE => node(app).unwrap_or_default().display().to_string(),
            MCPSERVERS => format!("{}{MAIN_SEPARATOR}", app.join("resources").join("mcp").display()),
            BUN => own("bun"),
            UV => own("uv"),
            _ => std::env::var(name).unwrap_or_default(),
        })
    })
}

/// Where a program is: in the folders of `PATH`, unless it is a path. Windows itself would
/// also look next to the app, and would not find a script such as `npx.cmd`.
#[cfg(windows)]
fn find(name: &str, folders: &OsStr) -> Result<PathBuf, String> {
    if name.contains(['/', '\\']) {
        return Ok(PathBuf::from(name));
    }
    let endings = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
    find_program_in(folders, name, &endings.split(';').collect::<Vec<_>>())
}

/// It is what the system does anyway.
#[cfg(not(windows))]
fn find(name: &str, _folders: &OsStr) -> Result<PathBuf, String> {
    Ok(PathBuf::from(name))
}

/// The Node.js the installer settled on: its own copy, or the one of a Visual
/// Studio 2019 found on this computer, whose path it left in `node-path.txt`.
fn node(app: &Path) -> Option<PathBuf> {
    let dir = app.join("resources").join("node");
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    let recorded = || {
        let bytes = std::fs::read(dir.join("node-path.txt")).ok()?;
        Some(PathBuf::from(decode(&bytes).trim()))
    };
    std::iter::once(dir.join(name))
        .chain(recorded())
        .find(|path| path.is_file())
}

/// NSIS writes UTF-16.
fn decode(bytes: &[u8]) -> String {
    match bytes.strip_prefix(&[0xFF, 0xFE]) {
        Some(utf16) => String::from_utf16_lossy(
            &utf16
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect::<Vec<_>>(),
        ),
        None => String::from_utf8_lossy(bytes).into_owned(),
    }
}

/// `server` as it is configured since the servers that come with the app are named by
/// their files, if it is one of them in the form of before: `npx -y <package>`, for which
/// those files ran although it said something else. Only for [`crate::core::setup`].
pub fn upgraded(server: &Value) -> Option<Value> {
    const FILES: [(&str, &str, &str); 5] = [
        ("npx", "@modelcontextprotocol/server-filesystem", "filesystem"),
        ("npx", "@modelcontextprotocol/server-sequential-thinking", "sequential-thinking"),
        ("npx", "serper-search-scrape-mcp-server", "serper"),
        ("npx", "ssh-remote-mcp", "ssh"),
        ("uvx", "mcp-server-fetch", "fetch"),
    ];
    let command = server.get("command")?.as_str()?;
    let args = server.get("args")?.as_array()?;
    let at = args.iter().position(|arg| !matches!(arg.as_str(), Some("-y" | "--yes")))?;
    let (_, _, file) = FILES
        .iter()
        .find(|(runner, package, _)| *runner == command && args[at] == *package)?;
    let mut server = server.clone();
    server["command"] = "$(NODE)".into();
    server["args"] = std::iter::once(Value::from(format!("$(MCPSERVERS){file}.js")))
        .chain(args[at + 1..].iter().cloned())
        .collect();
    Some(server)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::mcp::constants::{DEFAULT_MCP_COMMAND_REPLACEMENTS, DEFAULT_MCP_CONFIG};
    use serde_json::json;

    /// An installation folder with a Node.js in it.
    fn installed() -> tempfile::TempDir {
        let app = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(app.path().join("resources/node")).unwrap();
        std::fs::write(own_node(app.path()), "").unwrap();
        app
    }

    fn own_node(app: &Path) -> PathBuf {
        app.join("resources").join("node").join(if cfg!(windows) { "node.exe" } else { "node" })
    }

    fn run(app: &Path, command: &str, args: Value, replacements: &str) -> Result<Program, String> {
        program(command, args.as_array().unwrap(), replacements, app, OsStr::new(""))
    }

    #[test]
    fn the_servers_of_the_app_are_configured_like_any_other() {
        let app = installed();
        let config: Value = serde_json::from_str(DEFAULT_MCP_CONFIG).unwrap();
        for (name, server) in config["mcpServers"].as_object().unwrap() {
            let command = server["command"].as_str().unwrap();
            let program = run(app.path(), command, server["args"].clone(), "").unwrap();
            assert_eq!(program.path, own_node(app.path()));
            let file = app.path().join("resources").join("mcp").join(format!("{name}.js"));
            assert_eq!(program.args[0], file.display().to_string());
        }
    }

    #[test]
    fn a_macro_is_for_the_app_or_the_environment() {
        let app = installed();
        std::env::set_var("JAN_TEST_MCP_VARIABLE", "a b");
        let args = json!(["--x=$(jan_test_mcp_variable)$(JAN_TEST_MCP_VARIABLE)", "%24(NODE)", "$5", 7]);
        let program = run(app.path(), "$(Bun)", args, "").unwrap();
        assert_eq!(program.path.parent(), Some(app.path()));
        // Windows does not tell the case of a variable's name.
        let first = if cfg!(windows) { "--x=a ba b" } else { "--x=a b" };
        assert_eq!(program.args, [first, "$(NODE)", "$5"]);
    }

    #[test]
    fn the_user_says_what_runs_instead_of_a_command() {
        let app = installed();
        let own = |name: &str| app.path().join(format!("{name}{}", if cfg!(windows) { ".exe" } else { "" }));
        let program = run(app.path(), "npx", json!(["-y", "p"]), DEFAULT_MCP_COMMAND_REPLACEMENTS).unwrap();
        assert_eq!(program, Program { path: own("bun"), args: vec!["x".into(), "-y".into(), "p".into()] });
        let program = run(app.path(), "uvx", json!(["p"]), DEFAULT_MCP_COMMAND_REPLACEMENTS).unwrap();
        assert_eq!(program, Program { path: own("uv"), args: vec!["tool".into(), "run".into(), "p".into()] });

        let table = "a = \"/some where/b\" \"c d\" $(MCPSERVERS)\n\nnpx =\nno";
        let program = run(app.path(), "a", json!([]), table).unwrap();
        assert_eq!(program.path, Path::new("/some where/b"));
        assert_eq!(program.args[0], "c d");
        assert!(program.args[1].ends_with(MAIN_SEPARATOR));
        // On Windows, there would have to be one in `PATH`.
        #[cfg(not(windows))]
        assert_eq!(run(app.path(), "npx", json!([]), table).unwrap().path, Path::new("npx"));
        #[cfg(windows)]
        assert!(run(app.path(), "npx", json!([]), table).unwrap_err().contains("PATH"));
    }

    #[cfg(windows)]
    #[test]
    fn a_script_is_found_in_the_folders_of_path_too() {
        let app = installed();
        std::fs::write(app.path().join("npx"), "").unwrap();
        std::fs::remove_file(app.path().join("npx")).unwrap();
        std::fs::write(app.path().join("npx.cmd"), "").unwrap();
        let found = program("npx", &[], "", app.path(), app.path().as_os_str()).unwrap();
        assert!(found.path.to_string_lossy().eq_ignore_ascii_case(&app.path().join("npx.cmd").to_string_lossy()));
    }

    #[test]
    fn the_node_of_visual_studio_is_used_where_the_installer_says_so() {
        let app = installed();
        std::fs::remove_file(own_node(app.path())).unwrap();
        let node = || run(app.path(), "$(NODE)", json!([]), "");
        assert!(node().unwrap_err().contains("installer"));

        let vs = app.path().join("Visual Studio é").join("node.exe");
        std::fs::create_dir_all(vs.parent().unwrap()).unwrap();
        std::fs::write(&vs, "").unwrap();
        let mut utf16 = vec![0xFF, 0xFE];
        for unit in format!("{}\r\n", vs.display()).encode_utf16() {
            utf16.extend(unit.to_le_bytes());
        }
        std::fs::write(app.path().join("resources/node/node-path.txt"), utf16).unwrap();
        assert_eq!(node().unwrap().path, vs);

        // Visual Studio was uninstalled since.
        std::fs::remove_file(&vs).unwrap();
        assert!(node().is_err());
        // Others do without.
        assert!(run(app.path(), "/bin/other", json!([]), "").is_ok());
    }

    #[test]
    fn what_was_configured_before_is_what_ran() {
        let before = json!({ "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\a b", "-y"], "active": true });
        let after = json!({ "command": "$(NODE)", "args": ["$(MCPSERVERS)filesystem.js", "C:\\a b", "-y"], "active": true });
        assert_eq!(upgraded(&before), Some(after.clone()));
        assert_eq!(upgraded(&after), None);
        for other in [
            json!({ "command": "npx", "args": ["some-other-server"] }),
            json!({ "command": "npx", "args": ["ssh-remote-mcp@0.2.4"] }),
            json!({ "command": "uvx", "args": ["ssh-remote-mcp"] }),
            json!({ "command": "npx", "args": [] }),
            json!({ "type": "http", "url": "http://a" }),
            json!("no"),
        ] {
            assert_eq!(upgraded(&other), None);
        }
    }
}
