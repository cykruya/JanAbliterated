//! The `shell` tool outside the AppContainer, as far as the user allows it in
//! Settings > Shell: with the rights Jan has, as administrator, or as
//! TrustedInstaller.
//!
//! Jan itself does not run elevated. The first command of a conversation that needs
//! more rights has Windows ask the user for them, with a UAC prompt. If they agree,
//! a process with these rights, the killer, starts the shell of the conversation:
//!
//! ```text
//! Jan --UAC, then a named pipe--> killer
//!  ^                                | starts, and ends
//!  |                                v
//!  +---------named pipes--------> shell, one for each conversation (see session.rs)
//! ```
//!
//! It is named after what only it can do: Windows does not let an ordinary process
//! end an elevated one. It needs nothing from the shell for that, so it works with
//! any program. And it starts the shells itself because Windows gives a program that
//! comes from a UAC prompt no way to be started with pipes. The shell then has Jan's
//! pipes as its input and output, with nobody in between.
//!
//! There is one killer, as long as any conversation has a permission ([`Given`]).
//! Each conversation asks for its own. What comes from the prompt always is a
//! killer, but if there already is one, the new one goes at once.
//!
//! The killer is this very binary, started with [`KILLER_FLAG`] as the first
//! argument. For TrustedInstaller, Jan elevates NSudo, which starts the killer with
//! that account's token, so it has the rights of the shells it ends. If Jan closes
//! the pipe, or itself ends in whatever way, the killer ends all shells and goes.
//! Should somebody end the killer, Windows ends the shells.
//!
//! Where Jan itself already has the rights of the mode, none of this is needed (see
//! [`ShellMode::elevation`]).
//!
//! The pipes have random names. The killer presents a random token, and the pipes of
//! a shell are only good for the killer's process. That keeps out mistakes and other
//! users, but not programs of the same user: those can reach into Jan itself, as into
//! any program without extra rights.

use std::collections::HashSet;
use std::ffi::OsString;
use std::future::Future;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::proc::{Process, ShellConfig};

/// What the user lets the model's shell do.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ShellMode {
    /// No shell at all.
    Disabled,
    /// Confined by the OS sandbox, see [`super::jail`].
    #[default]
    AppContainer,
    /// As the user, like a terminal the user opens.
    Unrestricted,
    /// As administrator, after a UAC prompt for each conversation.
    Administrator,
    /// As TrustedInstaller, after a UAC prompt for each conversation.
    TrustedInstaller,
}

impl ShellMode {
    pub fn unconfined(self) -> bool {
        !matches!(self, ShellMode::Disabled | ShellMode::AppContainer)
    }

    /// Whether Jan itself has the rights of this mode, and so does all it starts.
    /// That is so for an administrator's if UAC is off or the account is not subject
    /// to it, and for TrustedInstaller's if the user has started Jan with NSudo.
    #[cfg(windows)]
    fn already_ours(self) -> bool {
        match self {
            ShellMode::Administrator => win::is_administrator(),
            ShellMode::TrustedInstaller => win::is_trusted_installer(),
            _ => true,
        }
    }

    #[cfg(not(windows))]
    fn already_ours(self) -> bool {
        false
    }

    /// The rights to ask the user for.
    pub fn elevation(self) -> Option<Elevation> {
        match self {
            _ if self.already_ours() => None,
            ShellMode::Administrator => Some(Elevation::Administrator),
            ShellMode::TrustedInstaller => Some(Elevation::TrustedInstaller(nsudo())),
            _ => None,
        }
    }
}

/// The rights a shell gets that Jan does not have.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Elevation {
    Administrator,
    /// Holds the path of `NSudoLG.exe`.
    TrustedInstaller(PathBuf),
}

/// Where the installer puts NSudo.
fn nsudo() -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_default();
    exe.with_file_name("resources").join("nsudo").join("NSudoLG.exe")
}

const KILLER_FLAG: &str = "--internal-elevated-killer";

/// Exit code of a killer that did not get to do its work, as for the AppContainer
/// helper.
#[cfg(windows)]
const HELPER_FAILURE: i32 = 126;

/// Host variables an unconfined shell gets on top of the base allowlist: the
/// ones Windows sets for every process, which installers and build tools rely
/// on. API keys and the like stay out, as they do for the confined shell. So does
/// `PSModulePath`: PowerShell makes its own, and that of another version breaks it.
pub const UNCONFINED_ENV: &[&str] = &[
    "ALLUSERSPROFILE",
    "CommonProgramFiles*",
    "CommonProgramW6432",
    "COMPUTERNAME",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOGONSERVER",
    "NUMBER_OF_PROCESSORS",
    "OS",
    "PROCESSOR_*",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "PUBLIC",
    "SESSIONNAME",
    "USERDOMAIN*",
    "USERNAME",
];

/// What Jan needs to know of a killer.
#[cfg_attr(not(windows), allow(dead_code))]
trait Alive {
    /// Whether it still is there. It may have been ended in the Task Manager.
    fn alive(&self) -> bool;
}

/// What the user has allowed.
struct Given<K> {
    /// There as long as any conversation has a permission.
    killer: Option<(Elevation, Arc<K>)>,
    threads: HashSet<String>,
}

struct Permissions<K> {
    given: Mutex<Given<K>>,
    /// Held while the user is asked, so that there is one prompt at a time.
    asking: tokio::sync::Mutex<()>,
}

#[cfg_attr(not(windows), allow(dead_code))]
const TAKEN_BACK: &str = "the shell was stopped or turned off before the command ran";

impl<K: Alive> Permissions<K> {
    fn new() -> Self {
        Permissions {
            given: Mutex::new(Given { killer: None, threads: HashSet::new() }),
            asking: Default::default(),
        }
    }

    /// The killer, if the conversation may use it.
    #[cfg_attr(not(windows), allow(dead_code))]
    fn of(&self, thread: &str, elevation: &Elevation) -> Option<Arc<K>> {
        let given = self.given.lock().unwrap();
        let (has, killer) = given.killer.as_ref()?;
        (has == elevation && given.threads.contains(thread) && killer.alive())
            .then(|| killer.clone())
    }

    /// The killer, after asking the user with `ask` if this conversation has no
    /// permission. If they refuse, nothing is remembered, so the next command asks
    /// again: one wrong click costs one command. A yes to a command that is no
    /// longer `wanted` counts for nothing either.
    #[cfg_attr(not(windows), allow(dead_code))]
    async fn get<F>(
        &self,
        thread: &str,
        elevation: &Elevation,
        wanted: &(dyn Fn() -> bool + Sync),
        ask: impl FnOnce() -> F,
    ) -> Result<Arc<K>, String>
    where
        F: Future<Output = Result<K, String>>,
    {
        if let Some(killer) = self.of(thread, elevation) {
            return Ok(killer);
        }
        let _one_at_a_time = self.asking.lock().await;
        if !wanted() {
            return Err(TAKEN_BACK.to_string());
        }
        let new = ask().await?;
        let mut given = self.given.lock().unwrap();
        if !wanted() {
            return Err(TAKEN_BACK.to_string());
        }
        // One with other rights was for a mode that is no longer set.
        if !given.killer.as_ref().is_some_and(|(has, old)| has == elevation && old.alive()) {
            given.killer = Some((elevation.clone(), Arc::new(new)));
            given.threads.clear();
        }
        given.threads.insert(thread.to_string());
        Ok(given.killer.as_ref().expect("set above").1.clone())
    }

    /// Take back the permission of one conversation or of all. With the last one,
    /// the killer goes.
    fn revoke(&self, thread: Option<&str>) {
        let mut given = self.given.lock().unwrap();
        match thread {
            Some(thread) => drop(given.threads.remove(thread)),
            None => given.threads.clear(),
        }
        if given.threads.is_empty() {
            given.killer = None;
        }
    }
}

#[cfg(windows)]
type Killer = win::Killer;
#[cfg(not(windows))]
type Killer = std::convert::Infallible;

#[cfg(not(windows))]
impl Alive for Killer {
    fn alive(&self) -> bool {
        match *self {}
    }
}

fn permissions() -> &'static Permissions<Killer> {
    static PERMISSIONS: OnceLock<Permissions<Killer>> = OnceLock::new();
    PERMISSIONS.get_or_init(Permissions::new)
}

/// Take back the rights the user gave a conversation, or all of them. Its next
/// command asks again. [`super::session::close`] ends the shells.
pub(super) fn revoke(thread: Option<&str>) {
    permissions().revoke(thread);
}

/// What it takes to start a shell.
#[cfg_attr(not(windows), allow(dead_code))]
pub(super) struct Start<'a> {
    pub shell: &'a ShellConfig,
    pub cwd: &'a Path,
    pub env: Vec<(OsString, OsString)>,
    /// How long each step may take in which the elevated process does its part. The
    /// answer of the user is none of them.
    pub limit: Option<Duration>,
}

/// Start a shell with `elevation` for this conversation, after asking the user if
/// they have not agreed yet.
#[cfg(windows)]
pub(super) async fn start(
    start: Start<'_>,
    elevation: &Elevation,
    thread: &str,
    wanted: &(dyn Fn() -> bool + Sync),
) -> Result<Process, String> {
    let nsudo = match elevation {
        Elevation::Administrator => None,
        Elevation::TrustedInstaller(nsudo) if nsudo.is_file() => Some(nsudo.clone()),
        Elevation::TrustedInstaller(nsudo) => {
            return Err(format!(
                "{} is missing. Ask the user to run the JanAbliterated installer again.",
                nsudo.display()
            ))
        }
    };
    let ask = || async {
        // Not one of the runtime's threads: this waits for the user, and the
        // prompt wants a thread set up its own way.
        let (done, killer) = tokio::sync::oneshot::channel();
        let limit = start.limit;
        std::thread::spawn(move || {
            let killer = win::ask(nsudo.as_deref(), limit, &|| !done.is_closed());
            done.send(killer).ok()
        });
        killer.await.map_err(|_| "the elevated process did not start".to_string())?
    };
    let killer = permissions().get(thread, elevation, wanted, ask).await?;
    win::start(killer, start).await
}

#[cfg(not(windows))]
pub(super) async fn start(
    _: Start<'_>,
    _: &Elevation,
    _: &str,
    _: &(dyn Fn() -> bool + Sync),
) -> Result<Process, String> {
    Err("an elevated shell is available on Windows only.".to_string())
}

/// Where Jan waits for the killer.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Call {
    pipe: String,
    token: String,
}

/// The call this process is to answer as the killer, or `None` if it is an ordinary
/// start of Jan. The inner one is `None` if this version does not understand it.
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_killer<I: IntoIterator<Item = String>>(argv: I) -> Option<Option<Call>> {
    let mut it = argv.into_iter();
    if it.next()? != KILLER_FLAG {
        return None;
    }
    let mut call = || Some(Call { pipe: it.next()?, token: it.next()? });
    Some(call())
}

/// Be the killer, if this process was started as such, and exit. Returns at once on
/// an ordinary start. Never falls through to starting Jan for a killer, which would
/// put the whole app up with the elevated rights.
#[cfg(windows)]
pub fn run_helper_if_requested() {
    let done = match parse_killer(std::env::args().skip(1)) {
        None => return,
        Some(call) => call.is_some_and(|call| win::kill_on_request(&call).is_ok()),
    };
    std::process::exit(if done { 0 } else { HELPER_FAILURE });
}

#[cfg(not(windows))]
pub fn run_helper_if_requested() {}

#[cfg(windows)]
pub(super) use win::run_and_wait;

/// The program and the arguments that start the killer, for the user to allow.
#[cfg_attr(not(windows), allow(dead_code))]
fn launch(jan: &Path, nsudo: Option<&Path>, call: &Call) -> (PathBuf, String) {
    let quote = super::appcontainer::quote_arg;
    let killer = format!("{KILLER_FLAG} {} {}", quote(&call.pipe), quote(&call.token));
    match nsudo {
        None => (jan.to_path_buf(), killer),
        // User TrustedInstaller, all privileges, integrity level System. What
        // follows the options is the command line, taken as it is.
        Some(nsudo) => (
            nsudo.to_path_buf(),
            format!(
                "/U:T /P:E /M:S /ShowWindowMode:Hide {} {killer}",
                quote(&jan.to_string_lossy())
            ),
        ),
    }
}

/// A shell for the killer to start.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Request {
    id: u64,
    /// Name of its pipes, without what [`pipe`] adds.
    pipes: String,
    program: String,
    args: Vec<String>,
    verbatim: bool,
    dir: PathBuf,
    env: Vec<(String, String)>,
}

/// What each pipe of a shell is for.
#[cfg_attr(not(windows), allow(dead_code))]
mod pipe {
    pub const INPUT: &str = "-in";
    pub const OUTPUT: &str = "-out";
    /// From the killer: [`super::tag::STARTED`] or not, and then the end.
    pub const STATUS: &str = "-status";
}

/// What the killer and Jan tell each other, each with a length and a body.
#[cfg_attr(not(windows), allow(dead_code))]
mod tag {
    /// From the killer: the token it was given.
    pub const HELLO: u8 = b'H';
    /// To the killer: a [`super::Request`].
    pub const START: u8 = b'S';
    /// To the killer, with the id of a shell: end it, or also all that it has
    /// started.
    pub const END: u8 = b'E';
    pub const KILL: u8 = b'K';
    /// To the killer, with the id of a shell: press Ctrl+C.
    pub const INTERRUPT: u8 = b'C';
    /// On the status pipe, first: the process id, or why there is none.
    pub const STARTED: u8 = b'P';
    pub const FAILED: u8 = b'F';
    /// On the status pipe, at the end: the exit code.
    pub const EXIT: u8 = b'X';
}

#[cfg_attr(not(windows), allow(dead_code))]
fn send(to: &mut impl Write, tag: u8, body: &[u8]) -> io::Result<()> {
    let mut message = Vec::with_capacity(body.len() + 5);
    message.push(tag);
    message.extend((body.len() as u32).to_le_bytes());
    message.extend(body);
    to.write_all(&message)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn receive(from: &mut impl Read) -> io::Result<(u8, Vec<u8>)> {
    /// Far above what it takes to start a shell.
    const MAX: u32 = 16 * 1024 * 1024;
    let mut head = [0u8; 5];
    from.read_exact(&mut head)?;
    let len = u32::from_le_bytes([head[1], head[2], head[3], head[4]]);
    if len > MAX {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "message too long"));
    }
    let mut body = vec![0u8; len as usize];
    from.read_exact(&mut body)?;
    Ok((head[0], body))
}

#[cfg(windows)]
mod win {
    use super::*;
    use crate::tools::proc::{
        interrupt, make_inheritable, own_console, set_args, with_pipe, without_verbatim_prefix,
    };
    use std::collections::HashMap;
    use std::ffi::OsStr;
    use std::fs::File;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle};
    use std::process::{Child, Command, Stdio};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Instant;

    use tokio::io::AsyncReadExt;
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

    use windows_sys::core::BOOL;
    use windows_sys::Win32::Foundation::{
        GetLastError, LocalFree, GENERIC_READ, GENERIC_WRITE, ERROR_CANCELLED, ERROR_FILE_NOT_FOUND, ERROR_PIPE_CONNECTED,
        ERROR_PIPE_LISTENING, HANDLE, HWND, INVALID_HANDLE_VALUE, LPARAM,
    };
    use windows_sys::Win32::Security::Authorization::ConvertStringSidToSidW;
    use windows_sys::Win32::Security::CheckTokenMembership;
    use windows_sys::Win32::Security::Cryptography::{
        BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_READ_ATTRIBUTES, FILE_WRITE_ATTRIBUTES,
        PIPE_ACCESS_DUPLEX, SECURITY_IDENTIFICATION,
    };
    use windows_sys::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId,
        PeekNamedPipe, SetNamedPipeHandleState, PIPE_NOWAIT, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
        PIPE_TYPE_BYTE, PIPE_WAIT,
    };
    use windows_sys::Win32::System::Threading::{
        GetProcessId, TerminateProcess, WaitForSingleObject, INFINITE,
    };
    use windows_sys::Win32::UI::Shell::{
        IsUserAnAdmin, ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC,
        SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindow, GetWindowThreadProcessId, IsWindowVisible, GW_OWNER, SW_HIDE,
    };

    /// How long the killer looks for Jan's pipe, which is there before it is started.
    const PIPE_TIMEOUT: Duration = Duration::from_secs(60);
    const POLL: Duration = Duration::from_millis(20);

    fn wide(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    pub fn is_administrator() -> bool {
        unsafe { IsUserAnAdmin() != 0 }
    }

    pub fn is_trusted_installer() -> bool {
        let name = wide(OsStr::new(
            "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
        ));
        let mut group = std::ptr::null_mut();
        let mut member = 0;
        unsafe {
            if ConvertStringSidToSidW(name.as_ptr(), &mut group) == 0 {
                return false;
            }
            CheckTokenMembership(std::ptr::null_mut(), group, &mut member);
            LocalFree(group);
        }
        member != 0
    }

    fn random_hex() -> Result<String, String> {
        let mut bytes = [0u8; 16];
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status != 0 {
            return Err(format!("no random numbers: {status:#x}"));
        }
        Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
    }

    fn new_pipe() -> Result<String, String> {
        Ok(format!(r"\\.\pipe\jan-shell-{}", random_hex()?))
    }

    /// Jan's end of the pipe to the killer, which goes once this is dropped.
    pub struct Killer {
        pipe: Mutex<File>,
        /// The killer's process.
        id: u32,
    }

    impl Alive for Killer {
        fn alive(&self) -> bool {
            available(&self.pipe.lock().unwrap()).is_some()
        }
    }

    impl Killer {
        fn tell(&self, tag: u8, body: &[u8]) -> bool {
            send(&mut *self.pipe.lock().unwrap(), tag, body).is_ok()
        }
    }

    /// Ask the user for a killer. Returns once they have answered and it is there, for
    /// which it has until `limit` after the answer, or as long as it is `wanted`.
    /// Starting the TrustedInstaller service is part of that.
    pub fn ask(
        nsudo: Option<&Path>,
        limit: Option<Duration>,
        wanted: &dyn Fn() -> bool,
    ) -> Result<Killer, String> {
        let call = Call { pipe: new_pipe()?, token: random_hex()? };
        let pipe = create_pipe(&call.pipe)?;
        let jan = std::env::current_exe().map_err(|e| e.to_string())?;
        let (program, args) = launch(&without_verbatim_prefix(&jan), nsudo, &call);
        if run_as_administrator(&program, &args)?.is_none() {
            return Err(REFUSED.to_string());
        }
        let pipe = accept(pipe, &call.token, limit, wanted)?;
        let id = client(&pipe).ok_or("the elevated process is gone")?;
        Ok(Killer { pipe: Mutex::new(pipe), id })
    }

    /// The process at the other end.
    fn client(pipe: &impl AsRawHandle) -> Option<u32> {
        let mut id = 0;
        let found = unsafe { GetNamedPipeClientProcessId(pipe.as_raw_handle() as HANDLE, &mut id) };
        (found != 0).then_some(id)
    }

    /// Has the killer end a shell that nobody has any use for, which it also does if
    /// that has ended already, so that it can forget it.
    struct Ends {
        killer: Arc<Killer>,
        id: u64,
    }

    impl Drop for Ends {
        fn drop(&mut self) {
            self.killer.tell(tag::END, &self.id.to_le_bytes());
        }
    }

    /// Have the killer start a shell.
    pub async fn start(killer: Arc<Killer>, start: Start<'_>) -> Result<Process, String> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let text = |e: io::Error| e.to_string();
        let string = |s: OsString| s.to_string_lossy().into_owned();
        let request = Request {
            id: NEXT.fetch_add(1, Ordering::Relaxed),
            pipes: new_pipe()?,
            program: start.shell.program.to_string_lossy().into_owned(),
            args: start.shell.args.clone(),
            verbatim: start.shell.verbatim,
            dir: without_verbatim_prefix(start.cwd),
            env: start.env.into_iter().map(|(k, v)| (string(k), string(v))).collect(),
        };
        let server = |what: &str| {
            let to_shell = what == pipe::INPUT;
            ServerOptions::new()
                .first_pipe_instance(true)
                .max_instances(1)
                .access_inbound(!to_shell)
                .access_outbound(to_shell)
                .create(format!("{}{what}", request.pipes))
                .map_err(|e| format!("no named pipe: {e}"))
        };
        let (input, output) = (server(pipe::INPUT)?, server(pipe::OUTPUT)?);
        let mut status = server(pipe::STATUS)?;
        let message = serde_json::to_vec(&request).map_err(|e| e.to_string())?;
        // Waiting before the killer comes: it may have come and gone afterwards.
        let come = async {
            tokio::try_join!(
                input.connect(),
                output.connect(),
                status.connect(),
                async {
                    let told = killer.tell(tag::START, &message);
                    told.then_some(()).ok_or_else(|| io::ErrorKind::BrokenPipe.into())
                }
            )
        };
        let ends = Ends { killer: killer.clone(), id: request.id };
        let late = |_| "the elevated process does not answer".to_string();
        let limit = start.limit.unwrap_or(Duration::MAX);
        tokio::time::timeout(limit, come).await.map_err(late)?.map_err(text)?;
        let killers = |pipe: &NamedPipeServer| client(pipe) == Some(killer.id);
        if ![&input, &output, &status].into_iter().all(killers) {
            return Err("another program has taken a pipe of the shell".to_string());
        }
        let first = tokio::time::timeout(limit, next(&mut status));
        let pid = match first.await.map_err(late)?.map_err(text)? {
            (tag::STARTED, pid) => u32::from_le_bytes(pid),
            _ => return Err("the elevated process has another version".to_string()),
        };
        let id = request.id.to_le_bytes();
        let interrupter = killer.clone();
        Ok(Process {
            pid,
            input: Box::new(input),
            output: Box::new(output),
            exit: Box::pin(async move {
                let _ends = ends;
                match next(&mut status).await {
                    Ok((tag::EXIT, code)) => Some(i32::from_le_bytes(code)),
                    _ => None,
                }
            }),
            kill: Arc::new(move |all| {
                killer.tell(if all { tag::KILL } else { tag::END }, &id);
            }),
            interrupt: Arc::new(move || {
                interrupter.tell(tag::INTERRUPT, &id);
            }),
        })
    }

    /// The next message on a status pipe. All that do not say why there is no shell
    /// have a number.
    async fn next(status: &mut NamedPipeServer) -> io::Result<(u8, [u8; 4])> {
        let mut head = [0u8; 5];
        status.read_exact(&mut head).await?;
        let len = u32::from_le_bytes([head[1], head[2], head[3], head[4]]);
        let mut body = Vec::new();
        status.take(len.into()).read_to_end(&mut body).await?;
        if head[0] == tag::FAILED {
            return Err(io::Error::other(String::from_utf8_lossy(&body).into_owned()));
        }
        let number = body.try_into().map_err(|_| io::ErrorKind::InvalidData)?;
        Ok((head[0], number))
    }

    /// Start and end shells as Jan says, until it is gone or has closed the pipe.
    pub fn kill_on_request(call: &Call) -> Result<(), String> {
        let mut jan = connect(call)?;
        let mut shells: HashMap<u64, Shell> = HashMap::new();
        while let Ok((tag, body)) = receive(&mut jan) {
            if tag == tag::START {
                let request: Request = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
                if let Some(shell) = start_shell(&request) {
                    shells.insert(request.id, shell);
                }
            } else {
                let id = u64::from_le_bytes(body.try_into().map_err(|_| "no id".to_string())?);
                if tag == tag::INTERRUPT {
                    if let Some(shell) = shells.get(&id) {
                        interrupt(unsafe { GetProcessId(shell.process.as_raw_handle() as HANDLE) });
                    }
                } else if let Some(shell) = shells.remove(&id) {
                    shell.end(tag == tag::KILL);
                }
            }
        }
        shells.into_values().for_each(|shell| shell.end(true));
        Ok(())
    }

    /// Start a shell with its pipes and report that. If the pipe for the report is
    /// not there, Jan is not either.
    fn start_shell(request: &Request) -> Option<Shell> {
        // As Windows itself opens the two ends of a pipe without a name.
        let open = |what: &str| {
            let access = match what {
                pipe::INPUT => GENERIC_READ | FILE_WRITE_ATTRIBUTES,
                _ => GENERIC_WRITE | FILE_READ_ATTRIBUTES,
            };
            File::options()
                .access_mode(access)
                .security_qos_flags(SECURITY_IDENTIFICATION)
                .open(format!("{}{what}", request.pipes))
        };
        let mut status = open(pipe::STATUS).ok()?;
        let start = || -> io::Result<(Child, Shell)> {
            let (input, output) = (open(pipe::INPUT)?, open(pipe::OUTPUT)?);
            let args = with_pipe(&request.args, || make_inheritable(&input))?;
            let mut command = Command::new(&request.program);
            set_args(&mut command, args.as_ref().unwrap_or(&request.args), request.verbatim);
            command
                .env_clear()
                .envs(request.env.iter().map(|(k, v)| (k, v)))
                .current_dir(&request.dir)
                .stdout(output.try_clone()?)
                .stderr(output);
            own_console(&mut command);
            // Has to stay until the shell has inherited it.
            let _commands = if args.is_some() {
                command.stdin(Stdio::null());
                Some(input)
            } else {
                command.stdin(input);
                None
            };
            let mut child = command.spawn()?;
            match Shell::new(&child) {
                Ok(shell) => Ok((child, shell)),
                Err(e) => {
                    let _ = child.kill();
                    Err(e)
                }
            }
        };
        match start() {
            Ok((mut child, shell)) => {
                std::thread::spawn(move || {
                    let _ = send(&mut status, tag::STARTED, &child.id().to_le_bytes());
                    let code = child.wait().ok().and_then(|status| status.code()).unwrap_or(1);
                    let _ = send(&mut status, tag::EXIT, &code.to_le_bytes());
                    let _ = status.sync_all();
                });
                Some(shell)
            }
            Err(e) => {
                let why = format!("could not run {}: {e}", request.program);
                let _ = send(&mut status, tag::FAILED, why.as_bytes());
                // Until Jan has read it.
                let _ = status.sync_all();
                None
            }
        }
    }

    /// What it takes to end a shell. If the killer goes without that, Windows ends
    /// it, with all it has started.
    struct Shell {
        process: OwnedHandle,
        job: OwnedHandle,
    }

    impl Shell {
        /// The shell has not been told to do anything yet, so whatever it will start
        /// is going to be in the job, too.
        fn new(child: &Child) -> io::Result<Shell> {
            let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if job.is_null() {
                return Err(io::Error::last_os_error());
            }
            let job = unsafe { OwnedHandle::from_raw_handle(job as _) };
            let shell = Shell { process: child.as_handle().try_clone_to_owned()?, job };
            shell.limit(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)?;
            let (job, process) = (shell.job.as_raw_handle(), shell.process.as_raw_handle());
            if unsafe { AssignProcessToJobObject(job as HANDLE, process as HANDLE) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(shell)
        }

        fn limit(&self, flags: u32) -> io::Result<()> {
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            limits.BasicLimitInformation.LimitFlags = flags;
            let set = unsafe {
                SetInformationJobObject(
                    self.job.as_raw_handle() as HANDLE,
                    JobObjectExtendedLimitInformation,
                    &limits as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if set == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        /// End it, and all that it has started, too, or leave that alone.
        fn end(self, all: bool) {
            unsafe {
                if all {
                    TerminateJobObject(self.job.as_raw_handle() as HANDLE, 1);
                } else {
                    let _ = self.limit(0);
                    TerminateProcess(self.process.as_raw_handle() as HANDLE, 1);
                }
            }
        }
    }

    /// By default, such a pipe is open to the user, administrators and the
    /// system only, which is who the other side can be.
    fn create_pipe(name: &str) -> Result<File, String> {
        let pipe = unsafe {
            CreateNamedPipeW(
                wide(OsStr::new(name)).as_ptr(),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                64 * 1024,
                64 * 1024,
                0,
                std::ptr::null(),
            )
        };
        if pipe == INVALID_HANDLE_VALUE {
            return Err(format!("no named pipe: {}", io::Error::last_os_error()));
        }
        Ok(unsafe { File::from_raw_handle(pipe) })
    }

    /// Wait for the process that was started. Another program that finds the pipe
    /// first does not know the token and is sent away.
    fn accept(
        mut pipe: File,
        token: &str,
        limit: Option<Duration>,
        wanted: &dyn Fn() -> bool,
    ) -> Result<File, String> {
        let handle = pipe.as_raw_handle() as HANDLE;
        let mut hello = Vec::new();
        send(&mut hello, tag::HELLO, token.as_bytes()).map_err(|e| e.to_string())?;
        let started = Instant::now();
        while wanted() && limit.map_or(true, |limit| started.elapsed() < limit) {
            // As the pipe does not wait, success only means that it listens now.
            let state = match unsafe { ConnectNamedPipe(handle, std::ptr::null_mut()) } {
                0 => unsafe { GetLastError() },
                _ => ERROR_PIPE_LISTENING,
            };
            if state == ERROR_PIPE_CONNECTED && available(&pipe) >= Some(hello.len() as u32) {
                let mut got = vec![0; hello.len()];
                if pipe.read_exact(&mut got).is_ok() && got == hello {
                    // From here on, reading and writing wait for the other side.
                    let mode = PIPE_READMODE_BYTE | PIPE_WAIT;
                    let set = unsafe {
                        SetNamedPipeHandleState(handle, &mode, std::ptr::null(), std::ptr::null())
                    };
                    if set == 0 {
                        return Err(format!("no connection: {}", io::Error::last_os_error()));
                    }
                    return Ok(pipe);
                }
                unsafe { DisconnectNamedPipe(handle) };
            } else if state != ERROR_PIPE_CONNECTED && state != ERROR_PIPE_LISTENING {
                // Somebody came and left.
                unsafe { DisconnectNamedPipe(handle) };
            }
            std::thread::sleep(POLL);
        }
        Err("the elevated process did not start".to_string())
    }

    /// The other side of [`accept`], which may not be there yet.
    fn connect(call: &Call) -> Result<File, String> {
        let deadline = Instant::now() + PIPE_TIMEOUT;
        let mut pipe = loop {
            let open = File::options()
                .read(true)
                .write(true)
                // Whoever has the pipe must not act with the rights of this side.
                .security_qos_flags(SECURITY_IDENTIFICATION)
                .open(&call.pipe);
            match open {
                Ok(pipe) => break pipe,
                Err(e)
                    if e.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32)
                        && Instant::now() < deadline =>
                {
                    std::thread::sleep(POLL)
                }
                Err(e) => return Err(e.to_string()),
            }
        };
        send(&mut pipe, tag::HELLO, call.token.as_bytes()).map_err(|e| e.to_string())?;
        Ok(pipe)
    }

    /// Jan's window. Without it, Windows takes the request for one from the
    /// background and only lets the prompt blink in the taskbar.
    fn main_window(process: u32) -> HWND {
        struct Search {
            process: u32,
            found: HWND,
        }
        unsafe extern "system" fn look(window: HWND, search: LPARAM) -> BOOL {
            let search = &mut *(search as *mut Search);
            let mut owner = 0;
            GetWindowThreadProcessId(window, &mut owner);
            if owner == search.process
                && IsWindowVisible(window) != 0
                && GetWindow(window, GW_OWNER).is_null()
            {
                search.found = window;
                return 0;
            }
            1
        }
        let mut search = Search {
            process,
            found: std::ptr::null_mut(),
        };
        unsafe { EnumWindows(Some(look), &mut search as *mut Search as LPARAM) };
        search.found
    }

    const REFUSED: &str =
        "the user answered No to the Windows administrator prompt, so this command was not \
         run. That goes for this command only: the next one brings up the prompt again. Ask \
         the user before you repeat this one.";

    /// Start `program` elevated. This is where the UAC prompt shows, and the
    /// call returns once the user has answered it. Gives the process, or `None` if the
    /// answer was No.
    fn run_as_administrator(program: &Path, args: &str) -> Result<Option<OwnedHandle>, String> {
        let verb = wide(OsStr::new("runas"));
        let file = wide(program.as_os_str());
        let parameters = wide(OsStr::new(args));
        let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
        info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI | SEE_MASK_NOCLOSEPROCESS;
        info.hwnd = main_window(std::process::id());
        info.lpVerb = verb.as_ptr();
        info.lpFile = file.as_ptr();
        info.lpParameters = parameters.as_ptr();
        info.nShow = SW_HIDE;
        let started = unsafe {
            CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
            ShellExecuteExW(&mut info)
        };
        if started != 0 {
            return Ok(Some(unsafe { OwnedHandle::from_raw_handle(info.hProcess as _) }));
        }
        let error = unsafe { GetLastError() };
        if error == ERROR_CANCELLED {
            return Ok(None);
        }
        Err(format!(
            "could not start {}: {}",
            program.display(),
            io::Error::from_raw_os_error(error as i32)
        ))
    }

    /// Run `program` elevated, if the user agrees, until it has ended.
    pub fn run_and_wait(program: &Path, args: &str) -> Result<(), String> {
        if let Some(process) = run_as_administrator(program, args)? {
            unsafe { WaitForSingleObject(process.as_raw_handle() as HANDLE, INFINITE) };
        }
        Ok(())
    }

    /// How much there is to read, or `None` if the other side is gone.
    fn available(pipe: &File) -> Option<u32> {
        let mut bytes = 0;
        let open = unsafe {
            PeekNamedPipe(
                pipe.as_raw_handle() as HANDLE,
                std::ptr::null_mut(),
                0,
                std::ptr::null_mut(),
                &mut bytes,
                std::ptr::null_mut(),
            )
        };
        (open != 0).then_some(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};

    fn call() -> Call {
        Call { pipe: r"\\.\pipe\x".to_string(), token: "t".to_string() }
    }

    fn parse(argv: &[&str]) -> Option<Option<Call>> {
        parse_killer(argv.iter().map(|s| s.to_string()))
    }

    /// Anything else would start Jan itself with the elevated rights.
    #[test]
    fn a_killer_that_was_called_wrong_is_no_ordinary_start() {
        assert_eq!(parse(&[]), None);
        assert_eq!(parse(&["--version", KILLER_FLAG]), None);
        assert_eq!(parse(&[KILLER_FLAG]), Some(None));
        assert_eq!(parse(&[KILLER_FLAG, "pipe"]), Some(None));
        assert_eq!(parse(&[KILLER_FLAG, &call().pipe, "t"]), Some(Some(call())));
    }

    #[test]
    fn nsudo_starts_the_same_killer() {
        let jan = Path::new(r"C:\Program Files\Jan\Jan-Desktop.exe");
        let (program, args) = launch(jan, None, &call());
        assert_eq!(program, jan);
        assert_eq!(args, r"--internal-elevated-killer \\.\pipe\x t");

        let nsudo = Path::new(r"C:\Program Files\Jan\resources\nsudo\NSudoLG.exe");
        let (program, args) = launch(jan, Some(nsudo), &call());
        assert_eq!(program, nsudo);
        assert_eq!(
            args,
            r#"/U:T /P:E /M:S /ShowWindowMode:Hide "C:\Program Files\Jan\Jan-Desktop.exe" --internal-elevated-killer \\.\pipe\x t"#
        );
    }

    /// Stands in for the elevated process: alive until somebody ends it.
    #[derive(Debug)]
    struct FakeKiller(Arc<AtomicBool>);

    impl Alive for FakeKiller {
        fn alive(&self) -> bool {
            self.0.load(SeqCst)
        }
    }

    impl Drop for FakeKiller {
        fn drop(&mut self) {
            self.0.store(false, SeqCst);
        }
    }

    /// The user at the UAC prompt: counts how often it shows.
    #[derive(Default)]
    struct User {
        asked: AtomicUsize,
        killers: Mutex<Vec<Arc<AtomicBool>>>,
    }

    impl User {
        fn answer(&self, yes: bool) -> Result<FakeKiller, String> {
            self.asked.fetch_add(1, SeqCst);
            if !yes {
                return Err("No".to_string());
            }
            let alive = Arc::new(AtomicBool::new(true));
            self.killers.lock().unwrap().push(alive.clone());
            Ok(FakeKiller(alive))
        }

        /// The place in the list of the only one that runs.
        fn running(&self) -> Option<usize> {
            let killers = self.killers.lock().unwrap();
            let running: Vec<_> = (0..killers.len()).filter(|&i| killers[i].load(SeqCst)).collect();
            assert!(running.len() < 2, "more than one: {running:?}");
            running.first().copied()
        }

        async fn command(&self, all: &Permissions<FakeKiller>, thread: &str, yes: bool) -> bool {
            let ask = || async { self.answer(yes) };
            all.get(thread, &Elevation::Administrator, &|| true, ask).await.is_ok()
        }
    }

    #[tokio::test]
    async fn every_conversation_asks_once_and_all_share_one_killer() {
        let (user, all) = (User::default(), Permissions::new());
        for (thread, asked) in [("a", 1), ("a", 1), ("b", 2), ("a", 2), ("b", 2)] {
            assert!(user.command(&all, thread, true).await);
            assert_eq!(user.asked.load(SeqCst), asked, "{thread}");
            assert_eq!(user.running(), Some(0));
        }
    }

    #[tokio::test]
    async fn a_no_counts_for_one_command_only() {
        let (user, all) = (User::default(), Permissions::new());
        assert!(!user.command(&all, "a", false).await);
        assert!(!user.command(&all, "a", false).await);
        assert!(user.command(&all, "a", true).await);
        assert!(user.command(&all, "a", false).await, "asked although it was allowed");
        assert_eq!(user.asked.load(SeqCst), 3);
        assert!(!user.command(&all, "b", false).await);
        assert_eq!(user.running(), Some(0));
    }

    #[tokio::test]
    async fn the_killer_goes_with_the_last_permission() {
        let (user, all) = (User::default(), Permissions::new());
        for thread in ["a", "b"] {
            assert!(user.command(&all, thread, true).await);
        }
        all.revoke(Some("a"));
        all.revoke(Some("unknown"));
        assert_eq!(user.running(), Some(0));
        assert!(user.command(&all, "a", true).await);
        assert_eq!(user.asked.load(SeqCst), 3);
        all.revoke(Some("b"));
        assert_eq!(user.running(), Some(0));
        all.revoke(Some("a"));
        assert_eq!(user.running(), None);

        for thread in ["a", "b"] {
            assert!(user.command(&all, thread, true).await);
        }
        all.revoke(None);
        assert_eq!(user.running(), None);
        assert!(!user.command(&all, "a", false).await, "allowed without a question");
    }

    #[tokio::test]
    async fn a_killer_that_is_gone_or_has_other_rights_is_replaced() {
        let (user, all) = (User::default(), Permissions::new());
        assert!(user.command(&all, "a", true).await && user.command(&all, "b", true).await);
        user.killers.lock().unwrap()[0].store(false, SeqCst);
        assert!(user.command(&all, "a", true).await);
        assert_eq!((user.asked.load(SeqCst), user.running()), (3, Some(2)));
        assert!(!user.command(&all, "b", false).await, "that permission went with the killer");

        let other = Elevation::TrustedInstaller("nsudo".into());
        all.get("a", &other, &|| true, || async { user.answer(true) }).await.unwrap();
        assert_eq!(user.running(), Some(3));
    }

    /// The prompt can stay up after Stop, or after the switch was turned off. A
    /// late Yes must not run the command, nor count for the next one.
    #[tokio::test]
    async fn a_late_yes_allows_nothing() {
        let (user, all) = (User::default(), Permissions::new());
        let on = AtomicBool::new(true);
        let wanted = || on.load(SeqCst);
        let late = all.get("a", &Elevation::Administrator, &wanted, || async {
            on.store(false, SeqCst);
            user.answer(true)
        });
        assert_eq!(late.await.unwrap_err(), TAKEN_BACK);
        assert_eq!(user.running(), None);
        assert!(!user.command(&all, "a", false).await);
        assert_eq!(user.asked.load(SeqCst), 2);
    }

    #[tokio::test]
    async fn one_prompt_at_a_time() {
        let (user, all) = (User::default(), Permissions::new());
        let up = AtomicBool::new(false);
        let command = |thread: &'static str| {
            let (user, all, up) = (&user, &all, &up);
            async move {
                let ask = || async {
                    assert!(!up.swap(true, SeqCst), "two prompts at once");
                    tokio::task::yield_now().await;
                    up.store(false, SeqCst);
                    user.answer(true)
                };
                all.get(thread, &Elevation::Administrator, &|| true, ask).await.is_ok()
            }
        };
        assert_eq!(tokio::join!(command("a"), command("b")), (true, true));
        assert_eq!((user.asked.load(SeqCst), user.running()), (2, Some(0)));
    }

    #[test]
    fn messages_come_through() {
        let mut sent = Vec::new();
        send(&mut sent, tag::START, "héllo".as_bytes()).unwrap();
        send(&mut sent, tag::KILL, &7u64.to_le_bytes()).unwrap();
        let mut from = &sent[..];
        assert_eq!(receive(&mut from).unwrap(), (tag::START, "héllo".into()));
        assert_eq!(receive(&mut from).unwrap(), (tag::KILL, 7u64.to_le_bytes().into()));
        assert!(receive(&mut from).is_err());
        assert!(receive(&mut &sent[..7]).is_err());
        assert!(receive(&mut &[tag::START, 255, 255, 255, 255][..]).is_err());
    }

    #[test]
    fn the_environment_for_an_unconfined_shell_carries_no_secrets() {
        let names: Vec<String> = UNCONFINED_ENV.iter().map(|s| s.to_string()).collect();
        let env = crate::tools::proc::ShellEnv { passthrough: &names, set: &[] };
        let host = ["USERNAME", "ProgramFiles(x86)", "PROCESSOR_ARCHITECTURE", "OPENAI_API_KEY", "JAN_DATA_FOLDER"]
            .map(|n| (n.to_string(), "x".to_string()));
        let got = crate::tools::proc::resolve_env_overrides(host, env);
        let got: Vec<_> = got.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(got, ["USERNAME", "ProgramFiles(x86)", "PROCESSOR_ARCHITECTURE"]);
    }
}
