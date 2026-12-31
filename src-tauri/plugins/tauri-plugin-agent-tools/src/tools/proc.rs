//! Starts the shells of the chats, with pipes to them, and ends them with all that they have
//! started. Which program that is, and what it is given, is up to the user (see
//! [`super::terminal`]): nothing here knows any of them.

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
#[cfg(windows)]
use std::os::windows::io::AsRawHandle;

use tokio::io::{AsyncRead, AsyncWrite};
#[cfg(unix)]
use tokio::process::Command;

use super::breaking::Break;
#[cfg(windows)]
use super::console;

/// A program and what it is started with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellConfig {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// `args` is a single one, which is the rest of the command line as it is.
    /// Windows has no other form of it; what an argument is, is up to the program.
    pub verbatim: bool,
}

impl ShellConfig {
    /// `program` with `line` as the rest of its command line.
    pub fn new(program: PathBuf, line: &str) -> ShellConfig {
        let args = match line.trim() {
            line if cfg!(unix) => split_args(line),
            "" => Vec::new(),
            line => vec![line.to_string()],
        };
        ShellConfig { verbatim: cfg!(windows) && !args.is_empty(), program, args }
    }
}

/// Take a command line apart as a POSIX shell does, which is all that a program gets
/// where there are no command lines. Without expanding anything.
#[cfg_attr(windows, allow(dead_code))]
fn split_args(line: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut arg: Option<String> = None;
    let mut quote = None;
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        match (c, quote) {
            (c, Some(end)) if c == end => quote = None,
            ('\\', None | Some('"')) => match chars.next() {
                Some(c) if quote.is_none() || matches!(c, '"' | '\\') => {
                    arg.get_or_insert_default().push(c)
                }
                other => arg.get_or_insert_default().extend(['\\'].into_iter().chain(other)),
            },
            ('"' | '\'', None) => {
                quote = Some(c);
                arg.get_or_insert_default();
            }
            (c, None) if c.is_whitespace() => args.extend(arg.take()),
            (c, _) => arg.get_or_insert_default().push(c),
        }
    }
    args.extend(arg);
    args
}

/// Where a program is that the user has set: a path, or a name, which is then looked for in
/// the folders of `PATH`, in their order and nowhere else. With or without `.exe`.
pub fn find_program(name: &str) -> Result<PathBuf, String> {
    find_program_in(&std::env::var_os("PATH").unwrap_or_default(), name, &[".exe"])
}

/// The same with these folders, for a program whose name may end with any of `endings`
/// that it was given without.
pub fn find_program_in(folders: &OsStr, name: &str, endings: &[&str]) -> Result<PathBuf, String> {
    let name = name.trim().trim_matches('"').trim();
    if name.is_empty() {
        return Err("no program is set".to_string());
    }
    let is_program = |path: &PathBuf| {
        // An alias of the Store starts, but cannot be opened to look at it.
        path.is_file() || (is_app_execution_alias(path) && path.symlink_metadata().is_ok())
    };
    let in_folder = |folder: &Path| {
        let path = folder.join(name);
        let ended = endings.iter().map(|ending| PathBuf::from(format!("{}{ending}", path.display())));
        std::iter::once(path.clone()).chain(ended).find(is_program)
    };
    if name.contains(['/', '\\']) {
        return match Path::new(name).is_absolute() {
            true => in_folder(Path::new("")).ok_or_else(|| format!("{name} was not found")),
            false => Err(format!("{name} is not a full path")),
        };
    }
    std::env::split_paths(folders)
        .filter(|folder| folder.is_absolute())
        .find_map(|folder| in_folder(&folder))
        .ok_or_else(|| format!("{name} was not found in the folders of PATH; if it is installed, set its full path"))
}

/// Whether `program` can start inside the AppContainer, as far as its place tells.
pub fn runs_in_container(program: &Path) -> bool {
    let program_files: Vec<PathBuf> = ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]
        .iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .collect();
    let folders: Vec<PathBuf> =
        std::env::var_os("SystemRoot").map(PathBuf::from).into_iter().chain(program_files).collect();
    container_can_run(program, &folders)
}

/// Whether a program at `path` can start inside the AppContainer: only under a
/// Program Files folder (`program_files`), which every container may read.
/// What is installed for one user only has no such grant, and an alias of the Store is a
/// reparse point, which cannot start there either.
fn container_can_run(path: &Path, program_files: &[PathBuf]) -> bool {
    let p = path.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    !is_app_execution_alias(path)
        && program_files.iter().any(|root| {
            let root = root.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
            let root = root.trim_end_matches('\\');
            !root.is_empty() && p.starts_with(&format!("{root}\\"))
        })
}

/// Whether it is an alias of an app from the Store, in `%LOCALAPPDATA%\Microsoft\WindowsApps`.
fn is_app_execution_alias(path: &Path) -> bool {
    let p = path.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    p.contains("\\microsoft\\windowsapps\\")
}

/// What of the environment of Jan a confined shell gets unless the user has said otherwise:
/// what programs need to run at all. The rest may have keys and passwords in it.
pub const CONFINED_ENV: &[&str] = &[
    "PATH",
    "HOME",
    "USERPROFILE",
    "LANG",
    "TERM",
    "SystemRoot",
    "SystemDrive",
    "windir",
    "ComSpec",
    "PATHEXT",
    "ProgramFiles",
    "ProgramData",
    "OS",
    "LOCALAPPDATA",
    "APPDATA",
];

/// Every spelling of "where temporary files go": POSIX tools read `TMPDIR`,
/// Windows ones `TEMP`/`TMP`, and some read both. All are pointed at the scratch together so no tool falls back to the host.
const TEMP_ENV_KEYS: &[&str] = &["TMPDIR", "TMP", "TEMP"];

/// `path` without the `\\?\` verbatim prefix `canonicalize` adds on Windows:
/// `\\?\C:\x` becomes `C:\x` and `\\?\UNC\srv\share` becomes
/// `\\srv\share`. Some programs refuse a verbatim working directory and silently run
/// in another one, and tools print the prefix back at the model. Any
/// other path, including other verbatim forms, is returned unchanged.
pub fn without_verbatim_prefix(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        let b = rest.as_bytes();
        if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\' {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

/// `path` in ASCII, if Windows has a short name of that kind for it (`C:\4E2D~1`), and
/// as it is otherwise.
pub(super) fn ascii_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if !path.to_string_lossy().is_ascii() {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
        let mut short = vec![0u16; 32768];
        // SAFETY: both are as long as is said, and the first ends with a 0.
        let length =
            unsafe { GetShortPathNameW(wide.as_ptr(), short.as_mut_ptr(), short.len() as u32) };
        let short = std::ffi::OsString::from_wide(&short[..(length as usize).min(short.len())]);
        if short.to_string_lossy().is_ascii() && !short.is_empty() {
            return short.into();
        }
    }
    path.to_path_buf()
}

/// The environment of a shell. A confined one has its temporary files in `scratch`, which is
/// the path it sees, and `variables` of what Jan has, or all of it with a `*`; for any other
/// there is no such thing, and it gets all that Jan has.
pub(super) fn environment(confined: Option<(&Path, &[String])>) -> Vec<(OsString, OsString)> {
    let Some((scratch, variables)) = confined else { return std::env::vars_os().collect() };
    let mut own: Vec<(OsString, OsString)> = match variables.iter().any(|name| name == "*") {
        true => std::env::vars_os().collect(),
        false => variables.iter().filter_map(|key| Some((key.into(), std::env::var_os(key)?))).collect(),
    };
    own.retain(|(key, _)| !TEMP_ENV_KEYS.iter().any(|temp| key.eq_ignore_ascii_case(temp)));
    own.extend(TEMP_ENV_KEYS.iter().map(|key| (key.into(), scratch.into())));
    own
}

/// `cfg` in `cwd`, as a new process group and with `kill_on_drop` armed. Of a
/// variable that is in `env` twice, the last one counts.
#[cfg(unix)]
fn prepare(cfg: &ShellConfig, cwd: &Path, env: Vec<(OsString, OsString)>) -> Command {
    let mut cmd = Command::new(&cfg.program);
    cmd.args(&cfg.args);
    // `current_dir` on the workspace keeps relative work correct.
    cmd.env_clear()
        .envs(env)
        .current_dir(without_verbatim_prefix(cwd))
        .kill_on_drop(true);
    // The leader of a group with its own number, so that `kill_tree` reaches all of it.
    cmd.process_group(0);
    cmd
}

/// A shell that runs, with this side of its pipes.
pub(super) struct Process {
    pub pid: u32,
    /// Where it reads its commands.
    pub input: Box<dyn AsyncWrite + Send + Unpin>,
    /// Both what it writes and its error messages: one pipe, so that they are in
    /// order.
    pub output: Box<dyn AsyncRead + Send + Unpin>,
    /// Waits for its end and gives the exit code, if there is one. The process
    /// ends once this is dropped, but not what it has started.
    pub exit: Exit,
    pub kill: Kill,
    pub interrupt: Interrupt,
}

/// Waits for the end of a process and gives its exit code.
pub(super) type Exit = Pin<Box<dyn Future<Output = Option<i32>> + Send>>;

/// Ends a process, with everything it has started if `true`.
pub(super) type Kill = Arc<dyn Fn(bool) + Send + Sync>;

/// Presses Ctrl+C for a process and all that it has started, or does what the user has chosen
/// instead of that. What they do then is up to them.
pub(super) type Interrupt = Arc<dyn Fn() + Send + Sync>;

/// Stands in the arguments of a shell for the number of a handle that is open for
/// reading. Whoever starts the shell puts it there, and the commands come through it
/// instead of through the standard input. What the shell starts then finds nothing to
/// read, and cannot take a command away. Not a text anybody can type.
pub(super) const PIPE_MACRO: &str = "\u{1}PIPE\u{1}";

/// `args` with the number of `pipe` in place of [`PIPE_MACRO`], and with that open to
/// the process that is started next. `None` if they do not ask for it.
pub(super) fn with_pipe(
    args: &[String],
    pipe: impl FnOnce() -> std::io::Result<String>,
) -> std::io::Result<Option<Vec<String>>> {
    if !args.iter().any(|arg| arg.contains(PIPE_MACRO)) {
        return Ok(None);
    }
    let number = pipe()?;
    Ok(Some(args.iter().map(|arg| arg.replace(PIPE_MACRO, &number)).collect()))
}

/// Start `cfg` with pipes to it.
pub(super) fn open(
    cfg: &ShellConfig,
    cwd: &Path,
    env: Vec<(OsString, OsString)>,
    breaking: Break,
) -> std::io::Result<Process> {
    #[cfg(unix)]
    use std::os::fd::OwnedFd as Owned;
    #[cfg(windows)]
    use std::os::windows::io::OwnedHandle as Owned;

    let (commands, input) = std::io::pipe()?;
    let (output, writer) = std::io::pipe()?;
    let args = with_pipe(&cfg.args, || make_inheritable(&commands))?;
    let input = std::process::ChildStdin::from(Owned::from(input));
    let output = std::process::ChildStdout::from(Owned::from(output));
    let (pid, exit) = start(cfg, args, cwd, env, commands, writer)?;
    Ok(Process {
        pid,
        input: Box::new(tokio::process::ChildStdin::from_std(input)?),
        output: Box::new(tokio::process::ChildStdout::from_std(output)?),
        exit,
        kill: Arc::new(move |tree| if tree { kill_tree(pid) } else { kill_process(pid) }),
        interrupt: Arc::new(move || interrupt(pid, &breaking)),
    })
}

/// Start the shell of `cfg` for [`open`], and give its number and what waits for its end.
/// It reads `commands` as its standard input, unless `args` are there: those replace the
/// ones of `cfg`, and name the handle.
#[cfg(unix)]
fn start(
    cfg: &ShellConfig,
    args: Option<Vec<String>>,
    cwd: &Path,
    env: Vec<(OsString, OsString)>,
    commands: std::io::PipeReader,
    writer: std::io::PipeWriter,
) -> std::io::Result<(u32, Exit)> {
    use std::os::fd::OwnedFd;
    let (stdin, _until_started) = match args {
        Some(_) => (Stdio::null(), Some(commands)),
        None => (Stdio::from(OwnedFd::from(commands)), None),
    };
    let cfg = ShellConfig { args: args.unwrap_or_else(|| cfg.args.clone()), ..cfg.clone() };
    let mut cmd = prepare(&cfg, cwd, env);
    cmd.stdin(stdin).stdout(writer.try_clone()?).stderr(writer);
    let mut child = cmd.spawn()?;
    let pid = child.id().unwrap_or_default();
    Ok((pid, Box::pin(async move { child.wait().await.ok()?.code() })))
}

#[cfg(windows)]
fn start(
    cfg: &ShellConfig,
    args: Option<Vec<String>>,
    cwd: &Path,
    env: Vec<(OsString, OsString)>,
    commands: std::io::PipeReader,
    writer: std::io::PipeWriter,
) -> std::io::Result<(u32, Exit)> {
    let started = console::Start {
        program: &cfg.program,
        args: args.as_ref().unwrap_or(&cfg.args),
        verbatim: cfg.verbatim,
        env,
        dir: cwd,
        input: args.is_none().then_some(&commands as &dyn AsRawHandle),
        output: &writer,
    }
    .spawn()?;
    let ends = console::EndsOnDrop(started.process.try_clone()?);
    let (tell, told) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || tell.send(console::wait(&started.process)));
    let exit = async move {
        let _ends = ends;
        told.await.ok().flatten()
    };
    Ok((started.pid, Box::pin(exit)))
}

/// Stop what the process `pid`, which [`open`] has started, and what that has are at. There is no
/// console here, but signals for the same keys.
#[cfg(unix)]
fn interrupt(pid: u32, breaking: &Break) {
    use nix::sys::signal::{killpg, Signal};
    let signal = match breaking {
        Break::CtrlC => Signal::SIGINT,
        Break::CtrlBreak => Signal::SIGQUIT,
        // Nobody would read them.
        Break::Keys(_) => return,
    };
    let _ = killpg(nix::unistd::Pid::from_raw(pid as i32), signal);
}

/// Stop what the process `pid`, which has a [console](super::console) of its own, and what that has
/// started are at. Only a process that is at the same console can do that, and Jan is at
/// another one or at none. So this very binary is started to do it.
#[cfg(windows)]
pub(super) fn interrupt(pid: u32, breaking: &Break) {
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::System::Threading::DETACHED_PROCESS;
    let Ok(jan) = std::env::current_exe() else { return };
    let Ok(breaking) = serde_json::to_string(breaking) else { return };
    // If that fails, the command goes on, which is what the model is told then.
    let _ = std::process::Command::new(jan)
        .args([INTERRUPT_FLAG, &pid.to_string(), &breaking])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(DETACHED_PROCESS)
        .spawn();
}

#[cfg(windows)]
const INTERRUPT_FLAG: &str = "--internal-break";

/// Do that and exit, if this process was started for it. Returns at once on an
/// ordinary start.
#[cfg(windows)]
pub fn run_helper_if_requested() {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() != Some(INTERRUPT_FLAG) {
        return;
    }
    let pid = args.next().and_then(|pid| pid.parse().ok());
    let breaking = args.next().and_then(|text| serde_json::from_str(&text).ok());
    let done = pid.zip(breaking).is_some_and(|(pid, breaking)| break_at_console_of(pid, &breaking));
    std::process::exit(if done { 0 } else { 1 });
}

#[cfg(not(windows))]
pub fn run_helper_if_requested() {}

#[cfg(windows)]
fn break_at_console_of(pid: u32, breaking: &Break) -> bool {
    use windows_sys::Win32::System::Console::{AttachConsole, FreeConsole};
    // In the AppContainer, `pid` is only the one that waits for the shell.
    let shell = started_by_helper(pid).unwrap_or(pid);
    let attached = unsafe {
        FreeConsole();
        AttachConsole(shell) != 0
    };
    attached && console::break_with(breaking)
}

/// The process that `pid` has started, if that is a helper of the AppContainer, which is
/// this very binary. Not the one Windows adds for its console.
#[cfg(windows)]
fn started_by_helper(pid: u32) -> Option<u32> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    let own = std::env::current_exe().ok()?.file_name()?.to_ascii_lowercase();
    let mut found = Vec::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snapshot, &mut entry) != 0;
        while more {
            let name = &entry.szExeFile;
            let end = name.iter().position(|c| *c == 0).unwrap_or(name.len());
            let name = OsString::from_wide(&name[..end]).to_ascii_lowercase();
            found.push((entry.th32ProcessID, entry.th32ParentProcessID, name));
            more = Process32NextW(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
    }
    found.iter().find(|(id, _, name)| *id == pid && *name == own)?;
    found
        .iter()
        .find(|(_, parent, name)| *parent == pid && name != "conhost.exe")
        .map(|(id, _, _)| *id)
}

/// Let the next process inherit `pipe`, and say under which number.
#[cfg(windows)]
pub(super) fn make_inheritable(pipe: &(impl AsRawHandle + ?Sized)) -> std::io::Result<String> {
    use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
    let handle = pipe.as_raw_handle();
    if unsafe { SetHandleInformation(handle as _, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok((handle as usize).to_string())
}

#[cfg(unix)]
fn make_inheritable(pipe: &impl std::os::fd::AsRawFd) -> std::io::Result<String> {
    use nix::libc::{fcntl, F_SETFD};
    let fd = pipe.as_raw_fd();
    if unsafe { fcntl(fd, F_SETFD, 0) } == -1 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(fd.to_string())
}

/// The flag that keeps a shell from opening a console window, needed when this
/// process has no console the shell would share: the desktop app.
#[cfg(windows)]
pub(crate) fn no_window() -> u32 {
    use windows_sys::Win32::System::Console::GetConsoleWindow;
    use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
    if unsafe { GetConsoleWindow() }.is_null() {
        CREATE_NO_WINDOW
    } else {
        0
    }
}

/// Kill the process `pid` and every descendant it spawned.
///
/// Every child we register is spawned with `process_group(0)` (see
/// [`set_process_group`]), so its pgid equals its pid and `killpg` reaps the
/// whole tree. There is deliberately no bare-`kill(pid)` fallback: `killpg`
/// fails only when the group is already gone (ESRCH) or we lack permission
/// (EPERM, which a single `kill` would hit too), so the fallback could never
/// help a live tree -- it could only signal a recycled pid, since the registry
/// lock is dropped before this call and the OS may have reused the number.
#[cfg(unix)]
pub fn kill_tree(pid: u32) {
    use nix::sys::signal::{killpg, Signal};
    use nix::unistd::Pid;
    let _ = killpg(Pid::from_raw(pid as i32), Signal::SIGKILL);
}

/// Kill the process `pid` alone.
#[cfg(unix)]
fn kill_process(pid: u32) {
    use nix::sys::signal::{kill, Signal};
    let _ = kill(nix::unistd::Pid::from_raw(pid as i32), Signal::SIGKILL);
}

#[cfg(windows)]
fn kill_process(pid: u32) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    unsafe {
        let process = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if !process.is_null() {
            TerminateProcess(process, 1);
            CloseHandle(process);
        }
    }
}

/// `%SystemRoot%\System32`, for spawning system tools by absolute path: a
/// bare name would be looked up in the application's directory first.
#[cfg(windows)]
pub(super) fn system32_dir() -> PathBuf {
    std::env::var_os("SystemRoot")
        .filter(|r| !r.is_empty())
        .or_else(|| std::env::var_os("windir"))
        .filter(|r| !r.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
        .join("System32")
}

#[cfg(windows)]
pub fn kill_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new(system32_dir().join("taskkill.exe"))
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .creation_flags(no_window())
        .output();
}

/// The commands that run, each with the way to end it, by conversation and process.
type Commands = HashMap<String, HashMap<u32, Kill>>;

fn running() -> &'static Mutex<Commands> {
    static RUNNING: OnceLock<Mutex<Commands>> = OnceLock::new();
    RUNNING.get_or_init(Default::default)
}

/// A command that [`kill_thread`] ends, as long as this is there.
pub(super) struct Listed {
    thread: String,
    pid: u32,
}

impl Listed {
    pub fn new(thread: &str, pid: u32, kill: Kill) -> Listed {
        running().lock().unwrap().entry(thread.to_string()).or_default().insert(pid, kill);
        Listed { thread: thread.to_string(), pid }
    }
}

impl Drop for Listed {
    fn drop(&mut self) {
        let mut all = running().lock().unwrap();
        if let Some(own) = all.get_mut(&self.thread) {
            own.remove(&self.pid);
            if own.is_empty() {
                all.remove(&self.thread);
            }
        }
    }
}

/// End what runs in a conversation, with all that it has started.
pub fn kill_thread(thread: &str) {
    let commands = running().lock().unwrap().remove(thread);
    commands.into_iter().flatten().for_each(|(_, kill)| kill(true));
}

/// The same for all conversations, when Jan is closed.
pub fn kill_all() {
    let all = std::mem::take(&mut *running().lock().unwrap());
    all.into_values().flatten().for_each(|(_, kill)| kill(true));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_verbatim_prefix_is_stripped_only_from_drive_and_unc_paths() {
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\C:\Users\a\proj")),
            PathBuf::from(r"C:\Users\a\proj")
        );
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\UNC\server\share\proj")),
            PathBuf::from(r"\\server\share\proj")
        );
        for unchanged in [r"C:\Users\a", "/home/a/proj", r"\\?\Volume{abc}\x"] {
            assert_eq!(without_verbatim_prefix(Path::new(unchanged)), PathBuf::from(unchanged));
        }
    }

    #[test]
    fn a_command_line_goes_to_the_shell_as_it_is() {
        let line = r#" -a "b  c\" 'd "e'  "" "#;
        let shell = ShellConfig::new("sh".into(), line);
        #[cfg(windows)]
        assert_eq!((shell.args, shell.verbatim), (vec![line.trim().to_string()], true));
        #[cfg(unix)]
        assert_eq!((shell.args, shell.verbatim), (split_args(line.trim()), false));
        let shell = ShellConfig::new("sh".into(), " ");
        assert_eq!((shell.args.len(), shell.verbatim), (0, false));
    }

    #[test]
    fn arguments_are_split_as_a_shell_does() {
        assert_eq!(split_args(r#"-c "a 'b' \"c\" \d" '\x "y"' z\ z"" "" "#), [
            "-c",
            "a 'b' \"c\" \\d",
            "\\x \"y\"",
            "z z",
            "",
        ]);
        assert!(split_args(" \t").is_empty());
    }

    /// What the user may write in the settings. All programs are looked for in the same way.
    #[test]
    fn a_program_is_a_path_or_is_looked_for_in_path() {
        let folder = std::env::temp_dir().join(format!("jan program {}", std::process::id()));
        let (first, second) = (folder.join("first"), folder.join("second"));
        for (folder, name) in [(&first, "a.exe"), (&second, "a.exe"), (&second, "b.exe")] {
            std::fs::create_dir_all(folder).unwrap();
            std::fs::write(folder.join(name), "").unwrap();
        }
        let full = first.join("a").to_string_lossy().into_owned();
        for name in [full.clone(), format!("{full}.exe"), format!("  \"{full}\" ")] {
            assert_eq!(find_program(&name).unwrap(), first.join("a.exe"), "{name}");
        }
        assert!(find_program(&folder.to_string_lossy()).is_err(), "a folder");
        assert!(find_program("first/a").unwrap_err().contains("not a full path"));
        assert!(find_program(" ").is_err());

        let before = std::env::var_os("PATH").unwrap();
        let folders = [first.clone(), second.clone()].into_iter().chain(std::env::split_paths(&before));
        std::env::set_var("PATH", std::env::join_paths(folders).unwrap());
        let found = ["a", "a.exe", "b", "no-such-program"].map(find_program);
        std::env::set_var("PATH", before);
        let [a, a_exe, b, none] = found;
        assert_eq!([a.unwrap(), a_exe.unwrap()], [first.join("a.exe"), first.join("a.exe")]);
        assert_eq!(b.unwrap(), second.join("b.exe"));
        assert!(none.unwrap_err().contains("set its full path"));
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn the_container_only_starts_what_is_installed_for_everybody() {
        let folders = [r"C:\Windows", r"C:\Program Files", r"C:\Program Files (x86)\"].map(PathBuf::from);
        for path in [r"C:\Windows\System32\x.exe", r"c:\program files (x86)\a\x.exe"] {
            assert!(container_can_run(Path::new(path), &folders), "{path}");
        }
        for path in [
            r"C:\Users\a\AppData\Local\Microsoft\WindowsApps\x.exe",
            r"C:\Program Files Extra\x.exe",
            r"D:\tools\x.exe",
        ] {
            assert!(!container_can_run(Path::new(path), &folders), "{path}");
        }
    }

    #[test]
    fn only_a_confined_shell_does_not_get_all_of_the_environment() {
        std::env::set_var("JAN_TEST_SECRET", "x");
        let of = |confined, name: &str| {
            let all = environment(confined);
            all.into_iter().rev().find(|(key, _)| key == name).map(|(_, value)| value)
        };
        assert_eq!(of(None, "JAN_TEST_SECRET").unwrap(), "x");
        assert_eq!(of(None, "TMPDIR"), std::env::var_os("TMPDIR"));
        let names = |names: &[&str]| names.iter().map(|name| name.to_string()).collect::<Vec<_>>();
        let scratch = Path::new("/scratch");
        let usual = names(CONFINED_ENV);
        assert_eq!(of(Some((scratch, &usual)), "JAN_TEST_SECRET"), None);
        assert_eq!(of(Some((scratch, &usual)), "TEMP").unwrap(), "/scratch");
        assert_eq!(of(Some((scratch, &usual)), "PATH"), std::env::var_os("PATH"));
        // The user may want something else.
        let own = names(&["JAN_TEST_SECRET", "TEMP", "NOT_THERE"]);
        assert_eq!(of(Some((scratch, &own)), "JAN_TEST_SECRET").unwrap(), "x");
        assert_eq!(of(Some((scratch, &own)), "TEMP").unwrap(), "/scratch");
        assert_eq!((of(Some((scratch, &own)), "PATH"), of(Some((scratch, &own)), "NOT_THERE")), (None, None));
        assert_eq!(of(Some((scratch, &names(&["*"]))), "PATH"), std::env::var_os("PATH"));
        assert_eq!(environment(Some((scratch, &[]))).len(), 3);
    }
}
