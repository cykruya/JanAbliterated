//! The MCP servers that ship with the app.
//!
//! The configuration names them the way everyone does (`npx -y <package>`,
//! `uvx <package>`), so it stays portable. What runs for exactly those names is
//! the copy in `resources/mcp`, on Node.js, with nothing downloaded. A pinned
//! version (`<package>@1.2.3`) or any other package goes to npx or uvx.

use std::path::{Path, PathBuf};

use serde_json::Value;

/// `(command, package, script)`.
const SERVERS: &[(&str, &str, &str)] = &[
    (
        "npx",
        "@modelcontextprotocol/server-filesystem",
        "filesystem",
    ),
    (
        "npx",
        "@modelcontextprotocol/server-sequential-thinking",
        "sequential-thinking",
    ),
    ("npx", "serper-search-scrape-mcp-server", "serper"),
    ("npx", "ssh-remote-mcp", "ssh"),
    ("uvx", "mcp-server-fetch", "fetch"),
];

#[derive(Debug, PartialEq)]
pub struct BundledServer {
    pub node: PathBuf,
    /// The script, then what the configuration passes to the server.
    pub args: Vec<String>,
}

/// What to run for a configured server when it is one of those shipped in `app`,
/// the folder the app is installed in.
pub fn resolve(command: &str, args: &[Value], app: &Path) -> Result<Option<BundledServer>, String> {
    let mut args = args.iter().filter_map(Value::as_str);
    let Some(package) = args.find(|arg| !matches!(*arg, "-y" | "--yes")) else {
        return Ok(None);
    };
    let Some((_, _, script)) = SERVERS
        .iter()
        .find(|(runner, name, _)| *runner == command && *name == package)
    else {
        return Ok(None);
    };
    let script = app
        .join("resources")
        .join("mcp")
        .join(format!("{script}.js"));
    if !script.is_file() {
        // A development build without the bundles.
        return Ok(None);
    }
    let node = node(app).ok_or(
        "Node.js, which runs the MCP servers that come with JanAbliterated, was not found. \
         Run the JanAbliterated installer again to restore it.",
    )?;
    Ok(Some(BundledServer {
        node,
        args: std::iter::once(script.to_string_lossy().into_owned())
            .chain(args.map(str::to_string))
            .collect(),
    }))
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::mcp::constants::DEFAULT_MCP_CONFIG;
    use serde_json::json;

    /// An installation folder with every bundle and a Node.js in it.
    fn installed() -> tempfile::TempDir {
        let app = tempfile::tempdir().unwrap();
        let resources = app.path().join("resources");
        std::fs::create_dir_all(resources.join("mcp")).unwrap();
        std::fs::create_dir_all(resources.join("node")).unwrap();
        for (_, _, script) in SERVERS {
            std::fs::write(resources.join(format!("mcp/{script}.js")), "").unwrap();
        }
        std::fs::write(own_node(app.path()), "").unwrap();
        app
    }

    fn own_node(app: &Path) -> PathBuf {
        app.join("resources/node")
            .join(if cfg!(windows) { "node.exe" } else { "node" })
    }

    #[test]
    fn every_default_server_is_one_that_ships() {
        let app = installed();
        let config: Value = serde_json::from_str(DEFAULT_MCP_CONFIG).unwrap();
        let servers = config["mcpServers"].as_object().unwrap();
        assert_eq!(servers.len(), SERVERS.len());
        for (name, server) in servers {
            let args = server["args"].as_array().unwrap();
            let resolved = resolve(server["command"].as_str().unwrap(), args, app.path())
                .unwrap()
                .unwrap_or_else(|| panic!("{name} would be downloaded"));
            assert_eq!(resolved.node, own_node(app.path()));
            assert!(Path::new(&resolved.args[0]).is_file());
        }
    }

    #[test]
    fn the_servers_own_arguments_are_kept() {
        let app = installed();
        let args = [
            json!("-y"),
            json!("@modelcontextprotocol/server-filesystem"),
            json!("C:\\a b"),
            json!("-y"),
        ];
        let resolved = resolve("npx", &args, app.path()).unwrap().unwrap();
        assert_eq!(resolved.args[1..], ["C:\\a b", "-y"]);
    }

    #[test]
    fn other_packages_and_pinned_versions_are_left_to_npx() {
        let app = installed();
        for (command, package) in [
            ("npx", "some-other-server"),
            ("npx", "ssh-remote-mcp@0.2.4"),
            ("npx", "ssh-remote-mcp@latest"),
            ("uvx", "ssh-remote-mcp"),
            ("node", "ssh-remote-mcp"),
        ] {
            assert_eq!(resolve(command, &[json!(package)], app.path()), Ok(None));
        }
        assert_eq!(resolve("npx", &[], app.path()), Ok(None));
    }

    #[test]
    fn the_node_of_visual_studio_is_used_where_the_installer_says_so() {
        let app = installed();
        std::fs::remove_file(own_node(app.path())).unwrap();
        let args = [json!("serper-search-scrape-mcp-server")];
        assert!(resolve("npx", &args, app.path())
            .unwrap_err()
            .contains("installer"));

        let vs = app.path().join("Visual Studio é").join("node.exe");
        std::fs::create_dir_all(vs.parent().unwrap()).unwrap();
        std::fs::write(&vs, "").unwrap();
        let mut utf16 = vec![0xFF, 0xFE];
        for unit in format!("{}\r\n", vs.display()).encode_utf16() {
            utf16.extend(unit.to_le_bytes());
        }
        std::fs::write(app.path().join("resources/node/node-path.txt"), utf16).unwrap();
        assert_eq!(resolve("npx", &args, app.path()).unwrap().unwrap().node, vs);

        // Visual Studio was uninstalled since.
        std::fs::remove_file(&vs).unwrap();
        assert!(resolve("npx", &args, app.path()).is_err());
    }
}
