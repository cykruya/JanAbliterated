//! The tools with which a model opens shells and runs commands in them. What a shell is, the
//! user has set in Settings > Shell.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::oneshot;

use super::elevated::Elevation;
use super::session::{self, Running, Wanted};
use super::terminal::Terminal;
use super::{calls, jail, proc, ShellLimits};
use crate::notes::{note, with_note};

/// Where a command runs, and as what.
#[derive(Debug, Clone)]
pub struct ShellContext<'a> {
    /// The conversation, which the shell belongs to.
    pub thread: &'a str,
    /// The folder of the chat.
    pub workspace: &'a Path,
    pub terminal: Terminal,
    /// `None` for a shell without a sandbox.
    pub sandbox: Option<Sandbox<'a>>,
    /// The rights it gets beyond those of this process, if it has no sandbox.
    pub elevation: Option<Elevation>,
    /// Whether the model gets the output with its carriage returns, which otherwise
    /// overwrite the line as in a terminal.
    pub keep_cr: bool,
    pub limits: ShellLimits,
}

/// What a confined shell may do.
#[derive(Debug, Clone, Copy)]
pub struct Sandbox<'a> {
    /// The folder for temporary files.
    pub scratch: &'a Path,
    /// The data folder, which the shell must not see.
    pub data_folder: Option<&'a Path>,
    pub network: bool,
    pub local_network: bool,
    pub git: bool,
    /// The environment variables it gets of those of Jan.
    pub variables: &'a [String],
}

fn failed(text: String) -> calls::Outcome {
    calls::Outcome { text, failed: true, images: Vec::new() }
}

/// The handle in `args`. Models like to quote numbers.
fn handle(args: &serde_json::Value) -> Result<u64, calls::Outcome> {
    let given = args.get("shell");
    let number = given.and_then(|v| v.as_u64().or_else(|| v.as_str()?.trim().parse().ok()));
    number.ok_or_else(|| failed("ERROR: missing required argument 'shell', the handle NewShell has returned".into()))
}

fn seconds(args: &serde_json::Value) -> Option<std::time::Duration> {
    let given = args.get("timeout")?;
    given.as_u64().or_else(|| given.as_str()?.trim().parse().ok()).map(std::time::Duration::from_secs)
}

/// The tools of the shells. Those that open one, or give it a command, do so as `ctx` says.
pub async fn use_tool(name: &str, args: &serde_json::Value, ctx: &ShellContext<'_>) -> calls::Outcome {
    let done = |text| calls::Outcome { text, ..Default::default() };
    let status = |stop, limit| async move {
        match handle(args) {
            Ok(shell) => session::status(ctx.thread, shell, stop, limit).await.unwrap_or_else(failed),
            Err(e) => e,
        }
    };
    match name {
        super::NEW_SHELL_TOOL => match open(ctx).await {
            Ok(shell) => done(note("shellOpened", &[shell.into()])),
            Err(e) => failed(e),
        },
        super::QUERY_SHELLS_TOOL => done(session::list(ctx.thread)),
        // It is a look, unless the model wants to wait.
        super::QUERY_SHELL_STATUS_TOOL => status(false, seconds(args).or(Some(Default::default()))).await,
        super::INTERRUPT_SHELL_TOOL => status(true, seconds(args).or(ctx.limits.wait())).await,
        super::KILL_SHELL_TOOL => match handle(args) {
            Ok(shell) => session::kill(ctx.thread, shell, ctx.limits.wait()).await.unwrap_or_else(failed),
            Err(e) => e,
        },
        _ => match handle(args) {
            Ok(shell) => run(shell, args, ctx).await,
            Err(e) => e,
        },
    }
}

/// Opens a shell, and gives its handle.
pub async fn open(ctx: &ShellContext<'_>) -> Result<u64, String> {
    if !ctx.workspace.is_dir() {
        return Err(format!("ERROR: working directory does not exist: {}", ctx.workspace.display()));
    }
    let unusable = |e: String| format!("ERROR: {}", note("shellUnusable", &[e.into()]));
    let chosen = ctx.terminal.program(ctx.workspace).map_err(unusable)?;
    let breaking = ctx.terminal.breaking().map_err(unusable)?;
    let policy = ctx.sandbox.map(|sandbox| jail::Policy {
        workspace: ctx.workspace.to_path_buf(),
        scratch_root: Some(sandbox.scratch.to_path_buf()),
        mask_root: sandbox.data_folder.map(Path::to_path_buf),
        allow_network: sandbox.network,
        allow_local_network: sandbox.local_network,
        allow_git: sandbox.git,
    });
    let shell = match &policy {
        None => chosen,
        // Without a sandbox to be had, it would have the whole computer.
        Some(policy) => jail::wrap(&chosen, policy).ok_or(
            "ERROR: the shell is unavailable because no OS sandbox could be established on this \
             system",
        )?,
    };
    // In a sandbox, the same folder may have another path.
    let scratch_there =
        policy.as_ref().and_then(|policy| jail::scratch_env_path(jail::backend(), policy));
    let env = proc::environment(scratch_there.as_deref().zip(ctx.sandbox.map(|sandbox| sandbox.variables)));
    let wanted = Wanted {
        terminal: ctx.terminal.clone(),
        shell,
        breaking,
        elevation: ctx.elevation.clone().filter(|_| policy.is_none()),
        cwd: ctx.workspace.to_path_buf(),
        folder: ctx.sandbox.map_or_else(std::env::temp_dir, |s| s.scratch.to_path_buf()),
        folder_there: scratch_there,
        policy,
    };
    session::open(ctx.thread, wanted, ctx.limits, env, collector(ctx)).await
}

fn collector(ctx: &ShellContext<'_>) -> Output {
    let scratch = ctx.sandbox.map(|sandbox| sandbox.scratch.to_path_buf());
    Collector::shared(scratch, ctx.keep_cr, ctx.limits)
}

/// Runs the command in `args` in the shell with this handle.
pub async fn run(shell: u64, args: &serde_json::Value, ctx: &ShellContext<'_>) -> calls::Outcome {
    let command = args.get("command").and_then(|v| v.as_str());
    let Some(command) = command.filter(|command| !command.trim().is_empty()) else {
        return failed("ERROR: missing required argument 'command'".to_string());
    };
    let limit = seconds(args).or_else(|| ctx.limits.wait());
    let output = collector(ctx);
    let running = session::run(ctx.thread, shell, ctx.limits, command, output.clone());
    let Running { interrupt, begun, result: text, policy } = match running {
        Ok(running) => running,
        Err(e) => return failed(e),
    };

    let (done, result) = oneshot::channel();
    tokio::spawn(async move {
        let mut text =
            text.await.unwrap_or_else(|_| session::shell_gone());
        // Otherwise it tries again and again what the sandbox does not let it do.
        if let Some(policy) = policy.filter(|_| jail::looks_denied(&text)) {
            text = with_note(text, "\n", &jail::denial_hint(&policy));
        }
        let failed = text.starts_with("ERROR");
        done.send(calls::Outcome { text, failed, images: Vec::new() })
    });
    let call = calls::Call {
        kind: calls::Kind::Command,
        what: command.to_string(),
        shell: Some(calls::InShell { handle: shell, begun }),
        wait: ctx.limits.wait(),
        so_far: Arc::new(move || {
            let text = output.lock().unwrap().take();
            Box::pin(async move { text })
        }),
        stop: interrupt,
        result,
        tell: calls::Tell::App,
    };
    calls::attend(Some(ctx.thread), call, limit).await.outcome()
}

/// Takes a command's output as it comes, stdout and stderr in the order they
/// arrive, and formats the result. Only
/// a bounded tail is kept in memory, so a runaway command cannot exhaust it. The
/// full text goes to a temp file once it outgrows that, so it stays readable.
pub(super) struct Collector {
    /// What the model has not been told yet.
    cap: Capture,
}

/// Shared by the one that reads the output and by those that want to know how far it is.
pub(super) type Output = Arc<Mutex<Collector>>;

impl Collector {
    pub fn shared(scratch: Option<PathBuf>, keep_cr: bool, limits: ShellLimits) -> Output {
        let cap = Capture::new(scratch, keep_cr, limits);
        Arc::new(Collector { cap }.into())
    }

    /// What has come since the last time, or since the beginning.
    pub fn take(&mut self) -> String {
        let next = self.cap.empty();
        let mut cap = std::mem::replace(&mut self.cap, next);
        self.cap.push(&cap.cut_character());
        cap.text(None)
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.cap.push(bytes);
    }

    /// [`Self::take`] for the last time.
    pub fn finish(&mut self, ending: Ending) -> String {
        let next = self.cap.empty();
        let cap = std::mem::replace(&mut self.cap, next);
        cap.text(Some(ending))
    }
}

/// How a command has ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Ending {
    Exit(i32),
    Signal,
    /// The shell goes on, and has said itself what there is to say.
    Stays,
}

/// Bounded, tail-preserving accumulator for a command's combined output.
/// Keeps only the last [`ShellLimits::output_bytes`] raw bytes in memory; once total
/// output exceeds that window it spills every byte to a temp file so nothing
/// is lost while memory stays bounded.
struct Capture {
    tail: std::collections::VecDeque<u8>,
    total_bytes: usize,
    total_newlines: usize,
    spill: Option<std::io::BufWriter<std::fs::File>>,
    spill_path: Option<PathBuf>,
    scratch: Option<PathBuf>,
    /// Leave carriage returns to the model instead of doing what a terminal does.
    keep_cr: bool,
    max_bytes: usize,
    max_lines: usize,
}

impl Capture {
    fn new(scratch: Option<PathBuf>, keep_cr: bool, limits: ShellLimits) -> Self {
        Capture {
            tail: std::collections::VecDeque::new(),
            total_bytes: 0,
            total_newlines: 0,
            spill: None,
            spill_path: None,
            scratch,
            keep_cr,
            max_bytes: limits.output_bytes(),
            max_lines: limits.output_lines(),
        }
    }

    /// Another one like this, with nothing in it.
    fn empty(&self) -> Self {
        Capture {
            tail: std::collections::VecDeque::new(),
            total_bytes: 0,
            total_newlines: 0,
            spill: None,
            spill_path: None,
            scratch: self.scratch.clone(),
            ..*self
        }
    }

    /// Takes away the beginning of a character that has not come whole yet.
    fn cut_character(&mut self) -> Vec<u8> {
        let end = self.tail.len();
        let begun = (1..=end.min(3)).find(|n| self.tail[end - n] & 0xC0 != 0x80);
        let cut = begun.filter(|n| *n < self.tail[end - n].leading_ones() as usize);
        self.tail.split_off(end - cut.unwrap_or(0)).into()
    }

    fn push(&mut self, chunk: &[u8]) {
        use std::io::Write;
        // Open the spill file the moment the window would overflow: at that
        // point `tail` still holds every byte seen so far (nothing dropped
        // yet), so dumping it captures the full prefix before we start
        // dropping from the front.
        if self.spill.is_none() && self.tail.len() + chunk.len() > self.max_bytes {
            if let Some((path, file)) = new_file(self.scratch.as_deref()) {
                let mut w = std::io::BufWriter::new(file);
                let (a, b) = self.tail.as_slices();
                let _ = w.write_all(a);
                let _ = w.write_all(b);
                self.spill = Some(w);
                self.spill_path = Some(path);
            }
        }
        if let Some(w) = self.spill.as_mut() {
            let _ = w.write_all(chunk);
        }
        self.total_bytes += chunk.len();
        self.total_newlines += bytecount_newlines(chunk);
        self.tail.extend(chunk.iter().copied());
        while self.tail.len() > self.max_bytes {
            self.tail.pop_front();
        }
    }

    /// `ending` is `None` if there is more to come.
    fn text(mut self, ending: Option<Ending>) -> String {
        use std::io::Write;
        if let Some(w) = self.spill.as_mut() {
            let _ = w.flush();
        }
        let retained = String::from_utf8_lossy(self.tail.make_contiguous()).into_owned();
        let collapsed = match self.keep_cr {
            true => retained.split('\r').map(sanitize_control).collect::<Vec<_>>().join("\r"),
            false => sanitize_control(&super::carriage::as_shown(&retained)),
        };
        let capped = tail_cap(&collapsed, self.max_lines, self.max_bytes);
        let shown_lines = capped.matches('\n').count();
        // Truncated when the model-facing output lost real lines (front dropped)
        // or bytes (tail cap). CR-only progress redraws collapse to a single
        // line, so they read as complete rather than truncated, unless the model is
        // to see each of them.
        let truncated = self.total_newlines > shown_lines
            || capped.len() < collapsed.len()
            || (self.keep_cr && self.total_bytes > self.max_bytes);

        // Always emit an explicit exit marker on its own line. A bare exit code
        // (including 0) is the only reliable success signal: commands like
        // `git push` write their normal status to stderr on success, so stderr
        // text must not be read as failure.
        let mut body = capped;
        if !body.is_empty() && !body.ends_with('\n') {
            body.push('\n');
        }
        match ending {
            None => {}
            Some(Ending::Exit(code)) => body.push_str(&note("exitCode", &[code.into()])),
            Some(Ending::Signal) => body.push_str(&note("terminated", &[])),
            Some(Ending::Stays) if body.trim().is_empty() => body = note("noOutput", &[]),
            Some(Ending::Stays) => body.truncate(body.trim_end().len()),
        }

        if !truncated {
            if let Some(p) = self.spill_path.take() {
                remove_file(&p);
            }
            return body;
        }

        let path = match self.spill_path.take() {
            Some(p) => Some(p),
            None => write_file(&collapsed, self.scratch.as_deref()),
        }
        .map(|p| jail::shown_path(self.scratch.as_deref(), &p));
        let (kept, total) = (body.len().into(), self.total_bytes.into());
        let note = match path {
            Some(path) => note("outputTruncatedSaved", &[kept, total, path.into()]),
            None => note("outputTruncated", &[kept, total]),
        };
        with_note(body, "\n", &note)
    }
}

impl Drop for Capture {
    /// Reclaim the spill file on any path that drops the capture without
    /// consuming it via `text` (e.g. `child.wait()` erroring). `text`
    /// clears `spill_path` for files it keeps or deletes itself, so this only
    /// fires on the leak paths.
    fn drop(&mut self) {
        if let Some(p) = self.spill_path.take() {
            remove_file(&p);
        }
    }
}

fn bytecount_newlines(bytes: &[u8]) -> usize {
    bytes.iter().filter(|&&b| b == b'\n').count()
}

/// Drop control characters that would corrupt the model's view of the output
/// (NUL, bell, ANSI escapes, etc.), keeping only tab and newline. Carriage
/// returns are already resolved by [`super::carriage::as_shown`] beforehand.
fn sanitize_control(s: &str) -> String {
    if !s.chars().any(|c| c.is_control() && c != '\t' && c != '\n') {
        return s.to_string();
    }
    s.chars()
        .filter(|&c| !c.is_control() || c == '\t' || c == '\n')
        .collect()
}

/// Keep the last `max_lines` lines and last `max_bytes` bytes of `s` (trimming
/// at a UTF-8 boundary). What a command says last matters most.
fn tail_cap(s: &str, max_lines: usize, max_bytes: usize) -> String {
    let lines: Vec<&str> = s.split_inclusive('\n').collect();
    let kept = if lines.len() > max_lines {
        &lines[lines.len() - max_lines..]
    } else {
        &lines[..]
    };
    let mut out: String = kept.concat();
    if out.len() > max_bytes {
        let mut cut = out.len() - max_bytes;
        while cut < out.len() && !out.is_char_boundary(cut) {
            cut += 1;
        }
        out = out[cut..].to_string();
    }
    out
}

/// Where output goes that is too long: a folder of its own in that for temporary files, which
/// the shell can read, and which goes with that.
///
/// The shell can write there, too, and could have put a link to elsewhere in its place. Then
/// there is no such folder (`None`), so that nothing is written through it.
fn output_folder(scratch: Option<&Path>) -> Option<PathBuf> {
    let folder = scratch.map_or_else(std::env::temp_dir, Path::to_path_buf).join("jan-output");
    match std::fs::create_dir(&folder) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return None,
    }
    is_folder(&folder).then_some(folder)
}

/// Whether it is one itself, and no link to one.
fn is_folder(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink())
}

fn new_file(scratch: Option<&Path>) -> Option<(PathBuf, std::fs::File)> {
    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let path = output_folder(scratch)?.join(format!("{}-{n}.txt", std::process::id()));
    let file = open_new(&path).ok()?;
    Some((path, file))
}

/// Opens a file for writing that is not there yet, not even as a link.
pub(super) fn open_new(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::OpenOptions::new().write(true).create_new(true).open(path)
}

fn write_file(content: &str, scratch: Option<&Path>) -> Option<PathBuf> {
    use std::io::Write;
    let (path, mut file) = new_file(scratch)?;
    file.write_all(content.as_bytes()).ok()?;
    Some(path)
}

/// Not through a link that has been put in the place of the folder.
fn remove_file(path: &Path) {
    if path.parent().is_some_and(is_folder) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What is given in parts is all there, each once, and no character is cut in two.
    #[test]
    fn output_can_be_taken_as_it_comes() {
        let text = "a\u{4e2d}\u{1f600}\u{e9}b\r\nlast";
        for cut in 0..text.len() {
            let output = Collector::shared(None, false, ShellLimits::default());
            let mut output = output.lock().unwrap();
            let (one, two) = text.as_bytes().split_at(cut);
            output.push(one);
            let first = output.take();
            output.push(two);
            let second = output.finish(Ending::Exit(0));
            assert!(!format!("{first}{second}").contains('\u{fffd}'), "{first:?} {second:?}");
            let all = format!("{first}{second}").replace(['\n', '\r'], "");
            assert_eq!(all, "a\u{4e2d}\u{1f600}\u{e9}blast[exit 0]", "cut at {cut}: {first:?} {second:?}");
        }
    }

    #[test]
    fn kept_carriage_returns_count_as_output() {
        let run = |keep_cr: bool| {
            let output = Collector::shared(None, keep_cr, ShellLimits::default());
            let mut output = output.lock().unwrap();
            for i in 0..30_000 {
                output.push(format!("Receiving objects: {i}\r").as_bytes());
            }
            output.push(b"\nExit code: 0\r\n");
            output.finish(Ending::Stays)
        };
        assert_eq!(run(false), "Receiving objects: 29999\nExit code: 0");
        let out = run(true);
        assert!(out.contains("objects: 29998\rReceiving objects: 29999\r\nExit code: 0\n[output truncated at "));
        assert!(!out.contains("objects: 1\r"));
    }

    /// What the shell may have put in the place of the folder for long output.
    #[cfg(unix)]
    #[test]
    fn long_output_goes_nowhere_through_a_link() {
        let base = std::env::temp_dir().join(format!("jan output {}", std::process::id()));
        let (scratch, elsewhere) = (base.join("scratch"), base.join("elsewhere"));
        std::fs::create_dir_all(&scratch).unwrap();
        std::fs::create_dir_all(&elsewhere).unwrap();
        let file = write_file("x", Some(&scratch)).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "x");
        assert!(open_new(&file).is_err());

        std::fs::rename(scratch.join("jan-output"), base.join("before")).unwrap();
        std::os::unix::fs::symlink(&elsewhere, scratch.join("jan-output")).unwrap();
        assert_eq!(write_file("x", Some(&scratch)), None);
        let theirs = elsewhere.join(file.file_name().unwrap());
        std::fs::write(&theirs, "theirs").unwrap();
        remove_file(&file);
        assert!(theirs.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    mod with_a_shell {
        use super::*;
        use serde_json::json;

        /// A program that runs what it reads, and nothing else is known about it.
        async fn run_with(limits: ShellLimits, args: serde_json::Value) -> String {
            let terminal = Terminal { shell: "sh".into(), ..Default::default() };
            let ctx = ShellContext {
                thread: "one of the tests of shell.rs",
                workspace: &std::env::temp_dir(),
                terminal,
                sandbox: None,
                elevation: None,
                keep_cr: false,
                limits,
            };
            match open(&ctx).await {
                Ok(shell) => run(shell, &args, &ctx).await.text,
                Err(e) => e,
            }
        }

        async fn say(command: &str) -> String {
            run_with(ShellLimits::default(), json!({ "command": command })).await
        }

        #[tokio::test]
        async fn a_command_says_what_it_prints_and_how_it_ends() {
            assert_eq!(say("echo hi; exit 3").await, "hi\n[exit 3]");
            // On a line of its own.
            assert_eq!(say("printf 'to remote' 1>&2").await, "to remote\n[exit 0]");
            assert_eq!(say("printf 'a\\000b\\007\\033[31mred\\033[0m\\n'").await, "ab[31mred[0m\n[exit 0]");
            assert_eq!(say("for i in 1 2 3; do printf \"%d%%\\r\" $i; done").await, "3%\n[exit 0]");
            for nothing in [json!({}), json!({ "command": " " })] {
                let out = run_with(ShellLimits::default(), nothing).await;
                assert!(out.starts_with("ERROR: missing required argument"), "{out}");
            }
        }

        #[tokio::test]
        async fn of_long_output_the_end_is_told_and_all_of_it_is_kept() {
            let lines = |n: usize| format!("for i in $(seq 1 {n}); do printf '%064d\\n' \"$i\"; done");
            let out = say(&lines(500)).await;
            assert!(!out.contains("output truncated"), "{} bytes", out.len());
            for (n, limits) in [
                (2000, ShellLimits { output_kilobytes: 64, output_lines: 0, ..Default::default() }),
                (2000, ShellLimits { output_kilobytes: 0, output_lines: 1000, ..Default::default() }),
            ] {
                let out = run_with(limits, json!({ "command": lines(n) })).await;
                assert!(out.contains("002000\n[exit 0]\n[output truncated at "), "{}", &out[out.len() - 300..]);
                assert!(!out.contains("000001\n") && out.len() < 70 * 1024, "{} bytes", out.len());
                let file = out.split("full output written to ").nth(1).unwrap().split(".txt").next().unwrap();
                let file = format!("{file}.txt");
                assert_eq!(std::fs::read_to_string(&file).unwrap().lines().count(), n);
                let _ = std::fs::remove_file(file);
            }
        }

        #[tokio::test]
        async fn a_command_that_takes_longer_goes_on() {
            let args = json!({ "command": "echo one; sleep 1; echo two", "timeout": 0 });
            let out = run_with(ShellLimits::default(), args).await;
            assert!(out.contains("Get the rest with QueryShellStatus, or stop it"), "{out}");
            let shell = out.split("in shell ").nth(1).unwrap().split('.').next().unwrap().parse().unwrap();
            let thread = "one of the tests of shell.rs";
            let rest = session::status(thread, shell, false, None).await.unwrap().text;
            let all = format!("{out}\n{rest}");
            assert!(all.matches("one").count() == 1 && rest.contains("two\n[exit 0]"), "{all}");
            let again = session::status(thread, shell, false, None).await.unwrap_err();
            assert!(again.starts_with("ERROR: there is no shell"), "{again}");
        }
    }
}
