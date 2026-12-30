//! Files the user attaches to a chat, copied to where its tools can reach them.

use std::path::{Path, PathBuf};

use super::spill::open_excl;

/// Workspace subdirectory of a chat for the copies an MCP server is to deal
/// with, and to delete once it has.
pub const UPLOADS_DIR: &str = "uploads";

/// Copy `source` into `dir` under its own name, or as `name (2).ext` if there is
/// a file of that name already: unlike the names above, the user, the model and
/// other computers get to see this one.
pub fn copy_file(source: &Path, dir: &Path) -> Result<PathBuf, String> {
    let failed = |e: std::io::Error| format!("cannot copy {}: {e}", source.display());
    if !std::fs::metadata(source).map_err(failed)?.is_file() {
        return Err(format!("{} is not a file", source.display()));
    }
    let mut from = std::fs::File::open(source).map_err(failed)?;
    let name = source.file_name().unwrap_or_default().to_string_lossy();
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => name.split_at(i),
        _ => (&*name, ""),
    };
    for n in 1.. {
        let path = match n {
            1 => dir.join(&*name),
            _ => dir.join(format!("{stem} ({n}){ext}")),
        };
        let mut to = match open_excl(&path) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(failed(e)),
        };
        if let Err(e) = std::io::copy(&mut from, &mut to) {
            drop(to);
            let _ = std::fs::remove_file(&path);
            return Err(failed(e));
        }
        return Ok(path);
    }
    unreachable!()
}
#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "jan-attach-test-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn copies_keep_the_name_and_each_other() {
        let (dir, src_dir) = (tmp("names"), tmp("names-src"));
        for (name, second) in [
            ("Q3 报告 é.final.PDF", "Q3 报告 é.final (2).PDF"),
            (".env", ".env (2)"),
            ("Makefile", "Makefile (2)"),
        ] {
            let source = src_dir.join(name);
            std::fs::write(&source, "first").unwrap();
            assert_eq!(copy_file(&source, &dir).unwrap(), dir.join(name));
            std::fs::write(&source, "second").unwrap();
            assert_eq!(copy_file(&source, &dir).unwrap(), dir.join(second));
            assert_eq!(std::fs::read_to_string(dir.join(name)).unwrap(), "first");
            assert_eq!(std::fs::read_to_string(dir.join(second)).unwrap(), "second");
        }
        assert!(copy_file(&src_dir, &dir).unwrap_err().contains("is not a file"));
        assert!(copy_file(&src_dir.join("none"), &dir).unwrap_err().contains("cannot copy"));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&src_dir);
    }
}
