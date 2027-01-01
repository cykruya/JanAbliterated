//! Starts the shells on Windows, and stops and ends them, through ssh-bridge: the program that does
//! the same on other computers over SSH (offline/bridge). There is one with the rights of Jan, as
//! long as any shell of that kind is open, and one with those the user has given (see
//! [`super::elevated`]).
//!
//! ```text
//! Jan --two named pipes--> ssh-bridge
//!  ^                          | starts it, presses Ctrl+C, and ends it
//!  |                          v
//!  +----two for each------> shell
//! ```
//!
//! A shell has Jan's pipes as its input and output, with nobody in between. If Jan closes those to
//! ssh-bridge, or itself ends in whatever way, that ends all shells and goes. Should somebody end
//! ssh-bridge, Windows ends the shells.
//!
//! The pipes have random names. ssh-bridge presents a random token, and the pipes of
//! a shell are only good for its process. That keeps out mistakes and other users, but not
//! programs of the same user: those can reach into Jan itself, as into any program without
//! extra rights.
//!
//! What they say to each other is in offline/bridge/protocol.h.
#![cfg_attr(not(windows), allow(dead_code))]

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use super::breaking::{Break, Key};
use super::proc::ShellConfig;

/// Where ssh-bridge is, if not where the installer puts it. For the tests. It is no setting: whoever
/// could change that would have a program of their own started with the rights of an administrator.
pub static PROGRAM: OnceLock<PathBuf> = OnceLock::new();

pub(super) fn program() -> PathBuf {
    let installed = || {
        let exe = std::env::current_exe().unwrap_or_default();
        exe.with_file_name("resources").join("mcp").join("ssh-bridge-windows.exe")
    };
    PROGRAM.get().cloned().unwrap_or_else(installed)
}

/// What it takes to start a shell.
pub(super) struct Start<'a> {
    pub shell: &'a ShellConfig,
    pub cwd: &'a Path,
    pub env: Vec<(OsString, OsString)>,
    pub breaking: Break,
    /// How long each step may take in which ssh-bridge does its part. The answer of the user
    /// is none of them.
    pub limit: Option<Duration>,
}

/// The functions of Windows that this has ssh-bridge call: the CRC-32 of the name of each in UTF-16,
/// its two halves put together with xor.
mod method {
    /// No function, but what ssh-bridge says first.
    pub const HELLO: u16 = 0x6B40;
    pub const CREATE_PROCESS: u16 = 0xE3F2;
    pub const TERMINATE_PROCESS: u16 = 0x78DD;
    pub const GET_EXIT_CODE_PROCESS: u16 = 0x34E2;
    pub const REGISTER_WAIT_FOR_SINGLE_OBJECT: u16 = 0x6325;
    /// What it says when such a wait is over.
    pub const WAIT_FOR_SINGLE_OBJECT_CALLBACK: u16 = 0x5F69;
    pub const UNREGISTER_WAIT: u16 = 0x4F80;
    pub const RESUME_THREAD: u16 = 0x8D01;
    pub const CREATE_JOB_OBJECT: u16 = 0xDF9C;
    pub const SET_INFORMATION_JOB_OBJECT: u16 = 0xFC61;
    pub const ASSIGN_PROCESS_TO_JOB_OBJECT: u16 = 0xA663;
    pub const TERMINATE_JOB_OBJECT: u16 = 0xE907;
    pub const ATTACH_CONSOLE: u16 = 0x357A;
    pub const FREE_CONSOLE: u16 = 0xBA84;
    pub const GENERATE_CONSOLE_CTRL_EVENT: u16 = 0xD33A;
    pub const WRITE_CONSOLE_INPUT: u16 = 0x125D;
    pub const SET_HANDLE_INFORMATION: u16 = 0xFF8E;
    pub const CREATE_FILE: u16 = 0x1CCD;
    pub const CLOSE_HANDLE: u16 = 0x81A7;
}

const MAGIC: u32 = 0x4248_5353; // SSHB
const VERSION: u32 = 1;

/// A question. All numbers are little-endian, and what a pointer leads to is in its place.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Message(Vec<u8>);

impl Message {
    fn new(method: u16) -> Message {
        Message([&method.to_le_bytes()[..], &[0; 4]].concat())
    }

    fn number(mut self, number: u32) -> Message {
        self.0.extend(number.to_le_bytes());
        self
    }

    /// Where a pointer leads to. Nothing stands for one that leads nowhere.
    fn flat(self, bytes: &[u8]) -> Message {
        let mut all = self.number(bytes.len() as u32);
        all.0.extend(bytes);
        all
    }

    fn wide(self, text: &[u16]) -> Message {
        self.flat(&text.iter().flat_map(|unit| unit.to_le_bytes()).collect::<Vec<u8>>())
    }

    fn text(self, text: &str) -> Message {
        self.wide(&text.encode_utf16().collect::<Vec<u16>>())
    }

    fn method(&self) -> u16 {
        u16::from_le_bytes([self.0[0], self.0[1]])
    }

    fn finished(mut self) -> Vec<u8> {
        let length = self.0.len() as u32 - 6;
        self.0[2..6].copy_from_slice(&length.to_le_bytes());
        self.0
    }
}

/// What is in an answer, one after the other. If there is less than somebody wants, it is 0 or nothing.
struct Fields<'a>(&'a [u8]);

impl<'a> Fields<'a> {
    fn take(&mut self, count: usize) -> &'a [u8] {
        let (now, rest) = self.0.split_at(count.min(self.0.len()));
        self.0 = rest;
        now
    }

    fn number(&mut self) -> u32 {
        self.take(4).try_into().map_or(0, u32::from_le_bytes)
    }

    fn flat(&mut self) -> &'a [u8] {
        let count = self.number() as usize;
        self.take(count)
    }
}

/// The process that says hello with this token, or why it is not the one.
fn hello(message: &[u8], token: &str) -> Result<u32, String> {
    let mut fields = Fields(message.get(6..).unwrap_or_default());
    if message[..2] != method::HELLO.to_le_bytes() || fields.number() != MAGIC {
        return Err("another program answers".to_string());
    }
    if fields.number() != VERSION {
        return Err("ssh-bridge has another version".to_string());
    }
    let process = fields.number();
    let _methods = fields.flat();
    let expected: Vec<u8> = token.encode_utf16().flat_map(u16::to_le_bytes).collect();
    match fields.flat() == expected {
        true => Ok(process),
        false => Err("another program answers".to_string()),
    }
}

/// `STARTUPINFOW`: with these handles, and without a window.
fn startup(input: u32, output: u32) -> Vec<u8> {
    const STARTF_USESHOWWINDOW: u32 = 1;
    const STARTF_USESTDHANDLES: u32 = 0x100;
    let mut all = Message(Vec::new()).number(68).flat(&[]).flat(&[]).flat(&[]);
    for number in [0, 0, 0, 0, 0, 0, 0, STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES] {
        all = all.number(number);
    }
    // wShowWindow, which is SW_HIDE, and cbReserved2.
    all = all.number(0).flat(&[]);
    // Both what it writes and its error messages.
    all.number(input).number(output).number(output).0
}

/// `CreateProcessW` with this command line, in a console of its own. It does nothing before
/// [`method::RESUME_THREAD`].
fn create_process(line: &str, env: &[u16], dir: &str, input: u32, output: u32) -> Message {
    const CREATE_SUSPENDED: u32 = 4;
    const CREATE_NEW_CONSOLE: u32 = 0x10;
    const CREATE_UNICODE_ENVIRONMENT: u32 = 0x400;
    Message::new(method::CREATE_PROCESS)
        .flat(&[])
        .text(line)
        .flat(&[])
        .flat(&[])
        .number(1)
        .number(CREATE_SUSPENDED | CREATE_NEW_CONSOLE | CREATE_UNICODE_ENVIRONMENT)
        .wide(env)
        .text(dir)
        .flat(&startup(input, output))
}

/// `CreateFileW` of what is there already. With `is_inherited`, other processes get the handle as well.
fn open_file(name: &str, access: u32, share: u32, flags: u32, is_inherited: bool) -> Message {
    const OPEN_EXISTING: u32 = 3;
    // SECURITY_ATTRIBUTES
    let security = Message(Vec::new()).number(12).flat(&[]).number(1).0;
    Message::new(method::CREATE_FILE)
        .text(name)
        .number(access)
        .number(share)
        .flat(if is_inherited { &security } else { &[] })
        .number(OPEN_EXISTING)
        .number(flags)
        .number(0)
}

/// `SetHandleInformation`: whatever is started next gets this handle as well.
fn inherit(handle: u32) -> Message {
    const HANDLE_FLAG_INHERIT: u32 = 1;
    let message = Message::new(method::SET_HANDLE_INFORMATION).number(handle);
    message.number(HANDLE_FLAG_INHERIT).number(HANDLE_FLAG_INHERIT)
}

fn close(handle: u32) -> Message {
    Message::new(method::CLOSE_HANDLE).number(handle)
}

/// `SetInformationJobObject`: whether all that is in there ends with ssh-bridge.
fn limit(job: u32, ends_with_it: bool) -> Message {
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
    let mut limits = [0; 112];
    if ends_with_it {
        limits[16..20].copy_from_slice(&JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.to_le_bytes());
    }
    let message = Message::new(method::SET_INFORMATION_JOB_OBJECT).number(job);
    message.number(JOB_OBJECT_EXTENDED_LIMIT_INFORMATION).flat(&limits).number(112)
}

/// `RegisterWaitForSingleObject`: ssh-bridge says `callback` once the process has ended.
fn wait_for(process: u32, callback: u32) -> Message {
    const INFINITE: u32 = u32::MAX;
    const WT_EXECUTEONLYONCE: u32 = 8;
    let message = Message::new(method::REGISTER_WAIT_FOR_SINGLE_OBJECT).number(process);
    // There is no need for a context.
    let message = message.number(callback).number(0);
    message.number(INFINITE).number(WT_EXECUTEONLYONCE)
}

fn attach_console(process: u32) -> Message {
    Message::new(method::ATTACH_CONSOLE).number(process)
}

fn free_console() -> Message {
    Message::new(method::FREE_CONSOLE)
}

/// For all that is at the console.
fn console_event(event: u32) -> Message {
    Message::new(method::GENERATE_CONSOLE_CTRL_EVENT).number(event).number(0)
}

/// `INPUT_RECORD[]`
fn records(keys: &[Key]) -> Vec<u8> {
    let mut all = Vec::with_capacity(keys.len() * 20);
    for key in keys {
        // KEY_EVENT, as a number of 32 bits.
        all.extend(1u32.to_le_bytes());
        all.extend(key.key_down.to_le_bytes());
        for short in [key.repeat_count, key.virtual_key_code, key.virtual_scan_code, key.unicode_char] {
            all.extend(short.to_le_bytes());
        }
        all.extend(key.control_key_state.to_le_bytes());
    }
    all
}

#[cfg(windows)]
pub(super) use win::*;

#[cfg(windows)]
mod win {
    use super::*;
    use crate::notes::note;
    use crate::tools::appcontainer::{command_line, environment_block};
    use crate::tools::proc::{no_window, without_verbatim_prefix, Process, PIPE_MACRO};
    use std::collections::{BTreeMap, HashMap, VecDeque};
    use std::ffi::OsStr;
    use std::fs::File;
    use std::io::{self, Read, Write};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use std::os::windows::process::CommandExt;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Arc, Mutex, Weak};
    use std::time::Instant;

    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
    use tokio::sync::oneshot;

    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_PIPE_CONNECTED, ERROR_PIPE_LISTENING, GENERIC_READ,
        GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Security::Cryptography::{
        BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE,
        FILE_WRITE_ATTRIBUTES, PIPE_ACCESS_DUPLEX, SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
    };
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId,
        PeekNamedPipe, SetNamedPipeHandleState, PIPE_NOWAIT, PIPE_READMODE_BYTE,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };

    const POLL: Duration = Duration::from_millis(5);

    /// What ssh-bridge says to a question.
    struct Answer {
        /// What the function has returned.
        result: u32,
        /// What `GetLastError` had to say then, or 0 if it has worked.
        error: u32,
        /// What it has written to where its pointer leads.
        output: Vec<u8>,
    }

    impl Answer {
        fn worked(self) -> io::Result<Answer> {
            match self.error {
                0 => Ok(self),
                error => Err(io::Error::from_raw_os_error(error as i32)),
            }
        }
    }

    /// Those who wait for something.
    #[derive(Default)]
    struct Asked {
        /// The method of each question without an answer, and who has asked.
        questions: VecDeque<(u16, oneshot::Sender<Answer>)>,
        /// Who is to be told once a wait is over, by the number of its callback.
        callbacks: HashMap<u32, oneshot::Sender<()>>,
    }

    /// `None` once ssh-bridge is gone.
    type Waiting = Mutex<Option<Asked>>;

    /// One that runs. It goes once this is dropped.
    pub struct Bridge {
        to: Mutex<File>,
        waiting: Arc<Waiting>,
        process: u32,
        /// Held by whoever has it at a console. It can only be at one.
        console: Mutex<()>,
    }

    impl Bridge {
        pub fn alive(&self) -> bool {
            self.waiting.lock().unwrap().is_some()
        }

        /// Ask, without waiting for the answers. It does all of these with nothing in between.
        fn ask_all<const N: usize>(&self, messages: [Message; N]) -> [oneshot::Receiver<Answer>; N] {
            // Together, so that they are in the same order.
            let mut to = self.to.lock().unwrap();
            let mut waiting = self.waiting.lock().unwrap();
            let mut all = Vec::new();
            let told = messages.map(|message| {
                let (tell, told) = oneshot::channel();
                if let Some(asked) = &mut *waiting {
                    asked.questions.push_back((message.method(), tell));
                }
                all.extend(message.finished());
                told
            });
            drop(waiting);
            // If that fails, it is gone, which whoever reads finds out.
            let _ = to.write_all(&all);
            told
        }

        fn ask(&self, message: Message) -> oneshot::Receiver<Answer> {
            let [told] = self.ask_all([message]);
            told
        }

        async fn does(&self, message: Message, limit: Duration) -> Result<io::Result<Answer>, String> {
            answer(self.ask(message), limit).await
        }

        /// What comes once the wait with this callback is over.
        fn until(&self, callback: u32) -> oneshot::Receiver<()> {
            let (tell, told) = oneshot::channel();
            if let Some(asked) = &mut *self.waiting.lock().unwrap() {
                asked.callbacks.insert(callback, tell);
            }
            told
        }

        /// Stop what is at the console of `process`, as the user has chosen.
        fn stop(self: Arc<Self>, process: u32, breaking: &Break) {
            let event = |event| {
                let _console = self.console.lock().unwrap();
                // It has none, as a rule.
                self.ask_all([free_console(), attach_console(process), console_event(event), free_console()]);
            };
            match breaking {
                Break::CtrlC => event(0),
                Break::CtrlBreak => event(1),
                Break::Keys(keys) => {
                    let (bridge, keys) = (self.clone(), keys.clone());
                    // It takes an answer to go on.
                    std::thread::spawn(move || {
                        let _console = bridge.console.lock().unwrap();
                        let share = FILE_SHARE_READ | FILE_SHARE_WRITE;
                        let keyboard = open_file("CONIN$", GENERIC_READ | GENERIC_WRITE, share, 0, false);
                        let [_, _, opened] = bridge.ask_all([free_console(), attach_console(process), keyboard]);
                        if let Some(keyboard) = opened.blocking_recv().ok().and_then(|it| it.worked().ok()) {
                            let keyboard = keyboard.result;
                            let typed = Message::new(method::WRITE_CONSOLE_INPUT).number(keyboard);
                            let typed = typed.flat(&records(&keys)).number(keys.len() as u32);
                            bridge.ask_all([typed, close(keyboard)]);
                        }
                        bridge.ask(free_console());
                    });
                }
            }
        }
    }

    /// Wait for what it says. The outer error is that it does not.
    async fn answer(told: oneshot::Receiver<Answer>, limit: Duration) -> Result<io::Result<Answer>, String> {
        let late = |_| "ssh-bridge does not answer".to_string();
        let gone = |_| "ssh-bridge is gone".to_string();
        Ok(tokio::time::timeout(limit, told).await.map_err(late)?.map_err(gone)?.worked())
    }

    /// Pass on what it says, until it is gone.
    fn listen(mut from: File, waiting: Arc<Waiting>) {
        let mut next = || -> io::Result<(u16, Vec<u8>)> {
            let mut head = [0u8; 6];
            from.read_exact(&mut head)?;
            let mut fields = Fields(&head[2..]);
            let mut body = vec![0u8; fields.number() as usize];
            from.read_exact(&mut body)?;
            Ok((u16::from_le_bytes([head[0], head[1]]), body))
        };
        while let Ok((method, body)) = next() {
            let mut fields = Fields(&body);
            let mut waiting = waiting.lock().unwrap();
            let Some(all) = &mut *waiting else { break };
            if method == method::WAIT_FOR_SINGLE_OBJECT_CALLBACK {
                if let Some(over) = all.callbacks.remove(&fields.number()) {
                    let _ = over.send(());
                }
                continue;
            }
            // Its answers come in the order of the questions.
            let next = all.questions.pop_front().filter(|(asked, _)| *asked == method);
            let Some((_, tell)) = next else { break };
            let (result, error) = (fields.number(), fields.number());
            let _ = tell.send(Answer { result, error, output: fields.flat().to_vec() });
        }
        *waiting.lock().unwrap() = None;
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

    /// By default, such a pipe is open to the user, administrators and the
    /// system only, which is who the other side can be. Each is only used in one direction, but
    /// one that can only be read cannot be told to wait later on.
    fn create_pipe(name: &str) -> Result<File, String> {
        let name: Vec<u16> = OsStr::new(name).encode_wide().chain([0]).collect();
        let pipe = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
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

    /// The process at the other end.
    fn client(pipe: &impl AsRawHandle) -> Option<u32> {
        let mut id = 0;
        let found = unsafe { GetNamedPipeClientProcessId(pipe.as_raw_handle() as HANDLE, &mut id) };
        (found != 0).then_some(id)
    }

    /// Have ssh-bridge started, and give it once it is there, for which it has until `limit`, or
    /// as long as it is `wanted`. `launch` gets its arguments, and says whether it has started.
    pub fn begin(
        limit: Option<Duration>,
        wanted: &dyn Fn() -> bool,
        launch: impl FnOnce(&Path, &str) -> Result<bool, String>,
    ) -> Result<Option<Bridge>, String> {
        let program = without_verbatim_prefix(&program());
        if !program.is_file() {
            return Err(note("nsudoMissing", &[program.display().to_string().into()]));
        }
        let (name, token) = (new_pipe()?, random_hex()?);
        let to = create_pipe(&format!("{name}-in"))?;
        let from = create_pipe(&format!("{name}-out"))?;
        if !launch(&program, &format!("{name} {token}"))? {
            return Ok(None);
        }
        let process = accept(&to, &from, &token, limit, wanted)?;
        let waiting: Arc<Waiting> = Mutex::new(Some(Default::default())).into();
        let known = waiting.clone();
        std::thread::spawn(move || listen(from, known));
        Ok(Some(Bridge { to: to.into(), waiting, process, console: Mutex::new(()) }))
    }

    /// Wait for the process that was started. Another program that finds the pipes
    /// first does not know the token and is sent away.
    fn accept(
        to: &File,
        mut from: &File,
        token: &str,
        limit: Option<Duration>,
        wanted: &dyn Fn() -> bool,
    ) -> Result<u32, String> {
        let handles = [to, from].map(|pipe| pipe.as_raw_handle() as HANDLE);
        let leave = || {
            for pipe in handles {
                unsafe { DisconnectNamedPipe(pipe) };
            }
        };
        let started = Instant::now();
        while wanted() && limit.map_or(true, |limit| started.elapsed() < limit) {
            let states = handles.map(|pipe| {
                // As the pipe does not wait, success only means that it listens now.
                match unsafe { ConnectNamedPipe(pipe, std::ptr::null_mut()) } {
                    0 => unsafe { GetLastError() },
                    _ => ERROR_PIPE_LISTENING,
                }
            });
            if states.iter().any(|state| ![ERROR_PIPE_CONNECTED, ERROR_PIPE_LISTENING].contains(state)) {
                // Somebody came and left.
                leave();
            } else if states == [ERROR_PIPE_CONNECTED; 2] {
                let mut head = [0u8; 6];
                let mut there = 0;
                let is_open = unsafe {
                    PeekNamedPipe(handles[1], head.as_mut_ptr().cast(), 6, std::ptr::null_mut(), &mut there, std::ptr::null_mut())
                };
                let length = 6 + u64::from(Fields(&head[2..]).number());
                if is_open == 0 || length > 4096 {
                    leave();
                } else if there >= 6 && u64::from(there) >= length {
                    let mut message = vec![0u8; length as usize];
                    from.read_exact(&mut message).map_err(|e| e.to_string())?;
                    match hello(&message, token) {
                        Ok(process) if [to, from].iter().all(|pipe| client(*pipe) == Some(process)) => {
                            // From here on, reading and writing wait for the other side.
                            let mode = PIPE_READMODE_BYTE | PIPE_WAIT;
                            for pipe in handles {
                                let set = unsafe {
                                    SetNamedPipeHandleState(pipe, &mode, std::ptr::null(), std::ptr::null())
                                };
                                if set == 0 {
                                    return Err(format!("no connection: {}", io::Error::last_os_error()));
                                }
                            }
                            return Ok(process);
                        }
                        _ => leave(),
                    }
                }
            }
            std::thread::sleep(POLL);
        }
        Err("ssh-bridge did not start".to_string())
    }

    /// The one with the rights of Jan. It is there as long as anybody uses it.
    async fn own(limit: Option<Duration>) -> Result<Arc<Bridge>, String> {
        static OWN: tokio::sync::Mutex<Weak<Bridge>> = tokio::sync::Mutex::const_new(Weak::new());
        let mut own = OWN.lock().await;
        if let Some(bridge) = own.upgrade().filter(|bridge| bridge.alive()) {
            return Ok(bridge);
        }
        let launch = |program: &Path, args: &str| {
            let mut command = std::process::Command::new(program);
            let started = command.raw_arg(args).creation_flags(no_window()).spawn();
            started.map(|_| true).map_err(|e| format!("could not start {}: {e}", program.display()))
        };
        let begun = tokio::task::spawn_blocking(move || begin(limit, &|| true, launch)).await;
        let bridge = begun.map_err(|e| e.to_string())??.ok_or("ssh-bridge did not start")?;
        let bridge = Arc::new(bridge);
        *own = Arc::downgrade(&bridge);
        Ok(bridge)
    }

    /// Start a shell with the rights of Jan.
    pub async fn start_own(start: Start<'_>) -> Result<Process, String> {
        start_with(own(start.limit).await?, start).await
    }

    /// What there is of a shell in ssh-bridge.
    struct Handles {
        process: u32,
        /// With all that it starts.
        job: u32,
        wait: u32,
    }

    /// A shell. Once this is dropped, it ends, but not what it has started.
    struct Held {
        bridge: Arc<Bridge>,
        /// Nothing once they are closed. Others may have the same numbers then.
        handles: Arc<Mutex<Option<Handles>>>,
    }

    impl Drop for Held {
        fn drop(&mut self) {
            if let Some(Handles { process, job, wait }) = self.handles.lock().unwrap().take() {
                self.bridge.ask_all([
                    Message::new(method::UNREGISTER_WAIT).number(wait),
                    limit(job, false),
                    // It may have ended already.
                    terminate(process),
                    close(job),
                    close(process),
                ]);
            }
        }
    }

    fn terminate(process: u32) -> Message {
        Message::new(method::TERMINATE_PROCESS).number(process).number(1)
    }

    /// Have `bridge` start a shell.
    pub async fn start_with(bridge: Arc<Bridge>, start: Start<'_>) -> Result<Process, String> {
        let shell = NewShell {
            line: command_line(&start.shell.program, &start.shell.args, start.shell.verbatim),
            env: environment_block(last_of_each(start.env)),
            dir: without_verbatim_prefix(start.cwd).to_string_lossy().into_owned(),
            program: start.shell.program.clone(),
            breaking: start.breaking,
            limit: start.limit.unwrap_or(Duration::MAX),
        };
        // To its end, also if nobody waits for it any more: what it gives then ends what has begun.
        tokio::spawn(shell.open(bridge)).await.map_err(|e| e.to_string())?
    }

    struct NewShell {
        line: String,
        env: Vec<u16>,
        dir: String,
        program: PathBuf,
        breaking: Break,
        limit: Duration,
    }

    impl NewShell {
        async fn open(self, bridge: Arc<Bridge>) -> Result<Process, String> {
            let mut handles = Vec::new();
            let opened = self.open_with(&bridge, &mut handles).await;
            // The shell has its own of them.
            for handle in handles {
                bridge.ask(close(handle));
            }
            opened
        }

        /// `handles` are those to be closed after this.
        async fn open_with(mut self, bridge: &Arc<Bridge>, handles: &mut Vec<u32>) -> Result<Process, String> {
            let limit_of_time = self.limit;
            let name = new_pipe()?;
            let server = |what: &str, is_input: bool| {
                ServerOptions::new()
                    .first_pipe_instance(true)
                    .max_instances(1)
                    .access_inbound(!is_input)
                    .access_outbound(is_input)
                    .create(format!("{name}{what}"))
                    .map_err(|e| format!("no named pipe: {e}"))
            };
            let (input, output) = (server("-in", true)?, server("-out", false)?);
            // As Windows itself opens the two ends of a pipe without a name.
            let come = async |pipe: &NamedPipeServer, what: &str, access: u32| -> Result<u32, String> {
                let flags = SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION;
                let open = open_file(&format!("{name}{what}"), access, 0, flags, false);
                let there = bridge.does(open, limit_of_time).await?.map_err(|e| e.to_string())?;
                let late = |_| "ssh-bridge does not answer".to_string();
                let connected = tokio::time::timeout(limit_of_time, pipe.connect()).await;
                connected.map_err(late)?.map_err(|e| e.to_string())?;
                if client(pipe) != Some(bridge.process) {
                    return Err("another program has taken a pipe of the shell".to_string());
                }
                Ok(there.result)
            };
            let from = come(&input, "-in", GENERIC_READ | FILE_WRITE_ATTRIBUTES).await?;
            handles.push(from);
            let to = come(&output, "-out", GENERIC_WRITE | FILE_READ_ATTRIBUTES).await?;
            handles.push(to);
            let mut stdin = from;
            if self.line.contains(PIPE_MACRO) {
                self.line = self.line.replace(PIPE_MACRO, &from.to_string());
                let nothing = open_file("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, 0, true);
                stdin = bridge.does(nothing, limit_of_time).await?.map_err(|e| e.to_string())?.result;
                handles.push(stdin);
            }
            let job = Message::new(method::CREATE_JOB_OBJECT).flat(&[]).flat(&[]);
            let job = bridge.does(job, limit_of_time).await?.map_err(|e| e.to_string())?.result;
            // With nothing in between, so that no other shell gets these handles.
            let create = create_process(&self.line, &self.env, &self.dir, stdin, to);
            let [_, _, begun, _, _] = bridge.ask_all([inherit(from), inherit(to), create, close(from), close(to)]);
            handles.retain(|handle| ![from, to].contains(handle));
            let begun = match answer(begun, limit_of_time).await? {
                Ok(begun) => begun,
                Err(why) => {
                    bridge.ask(close(job));
                    return Err(format!("could not run {}: {why}", self.program.display()));
                }
            };
            // PROCESS_INFORMATION
            let mut fields = Fields(&begun.output);
            let (process, thread, pid) = (fields.number(), fields.number(), fields.number());
            static LAST: AtomicU32 = AtomicU32::new(1);
            let callback = LAST.fetch_add(1, Ordering::Relaxed);
            let over = bridge.until(callback);
            let assign = Message::new(method::ASSIGN_PROCESS_TO_JOB_OBJECT).number(job).number(process);
            let resume = Message::new(method::RESUME_THREAD).number(thread);
            let [_, _, wait, _, _] =
                bridge.ask_all([limit(job, true), assign, wait_for(process, callback), resume, close(thread)]);
            let all = Arc::new(Mutex::new(Some(Handles { process, job, wait: 0 })));
            let held = Held { bridge: bridge.clone(), handles: all.clone() };
            let wait = answer(wait, limit_of_time).await?.map_err(|e| e.to_string())?;
            if let Some(handles) = &mut *all.lock().unwrap() {
                handles.wait = Fields(&wait.output).number();
            }
            let (killer, presser) = (bridge.clone(), bridge.clone());
            let breaking = self.breaking;
            Ok(Process {
                pid,
                input: Box::new(input),
                output: Box::new(output),
                exit: Box::pin(async move {
                    over.await.ok()?;
                    let code = Message::new(method::GET_EXIT_CODE_PROCESS).number(process);
                    let code = held.bridge.does(code, limit_of_time).await.ok()?.ok()?;
                    Some(Fields(&code.output).number() as i32)
                }),
                kill: Arc::new(move |is_tree| {
                    if let Some(Handles { process, job, .. }) = &*all.lock().unwrap() {
                        killer.ask(match is_tree {
                            true => Message::new(method::TERMINATE_JOB_OBJECT).number(*job).number(1),
                            false => terminate(*process),
                        });
                    }
                }),
                interrupt: Arc::new(move || {
                    // In the AppContainer, `pid` is only the one that waits for the shell.
                    let shell = started_by_helper(pid).unwrap_or(pid);
                    presser.clone().stop(shell, &breaking);
                }),
            })
        }
    }

    /// Of a variable that is there twice, the last one counts. Windows does not tell capital
    /// letters from small ones in their names.
    fn last_of_each(env: Vec<(OsString, OsString)>) -> impl Iterator<Item = (OsString, OsString)> {
        let named = env.into_iter().map(|(name, value)| (name.to_ascii_uppercase(), (name, value)));
        named.collect::<BTreeMap<_, _>>().into_values()
    }

    /// The process that `pid` has started, if that is a helper of the AppContainer, which is
    /// this very binary. Not the one Windows adds for its console.
    fn started_by_helper(pid: u32) -> Option<u32> {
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
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As offline/bridge/protocol.h says it.
    fn crc_of(name: &str) -> u16 {
        let mut crc = !0u32;
        for byte in name.encode_utf16().flat_map(u16::to_le_bytes) {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                crc = if crc & 1 == 1 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
            }
        }
        (!crc ^ (!crc >> 16)) as u16
    }

    #[test]
    fn methods_have_the_numbers_of_their_names() {
        for (name, number) in [
            ("Hello", method::HELLO),
            ("CreateProcessW", method::CREATE_PROCESS),
            ("TerminateProcess", method::TERMINATE_PROCESS),
            ("GetExitCodeProcess", method::GET_EXIT_CODE_PROCESS),
            ("RegisterWaitForSingleObject", method::REGISTER_WAIT_FOR_SINGLE_OBJECT),
            ("WaitForSingleObjectCallback", method::WAIT_FOR_SINGLE_OBJECT_CALLBACK),
            ("UnregisterWait", method::UNREGISTER_WAIT),
            ("ResumeThread", method::RESUME_THREAD),
            ("CreateJobObjectW", method::CREATE_JOB_OBJECT),
            ("SetInformationJobObject", method::SET_INFORMATION_JOB_OBJECT),
            ("AssignProcessToJobObject", method::ASSIGN_PROCESS_TO_JOB_OBJECT),
            ("TerminateJobObject", method::TERMINATE_JOB_OBJECT),
            ("AttachConsole", method::ATTACH_CONSOLE),
            ("FreeConsole", method::FREE_CONSOLE),
            ("GenerateConsoleCtrlEvent", method::GENERATE_CONSOLE_CTRL_EVENT),
            ("WriteConsoleInputW", method::WRITE_CONSOLE_INPUT),
            ("SetHandleInformation", method::SET_HANDLE_INFORMATION),
            ("CreateFileW", method::CREATE_FILE),
            ("CloseHandle", method::CLOSE_HANDLE),
        ] {
            assert_eq!(crc_of(name), number, "{name}");
        }
    }

    #[test]
    fn pointers_are_laid_flat() {
        let message = Message::new(method::CREATE_FILE).text("é").flat(&[]).number(7).finished();
        assert_eq!(message, [0xCD, 0x1C, 14, 0, 0, 0, 2, 0, 0, 0, 0xe9, 0, 0, 0, 0, 0, 7, 0, 0, 0]);
        let mut fields = Fields(&message[6..]);
        assert_eq!((fields.flat(), fields.flat(), fields.number()), (&[0xe9, 0][..], &[][..], 7));
        // There is no more.
        assert_eq!((fields.number(), fields.flat()), (0, &[][..]));
        assert_eq!(startup(1, 2).len(), 68);
        assert_eq!(limit(1, true).0[6 + 4 + 4 + 4 + 16..][..4], [0, 0x20, 0, 0]);
    }

    #[test]
    fn only_who_knows_the_token_is_let_in() {
        let from = |token: &str, version| {
            let hello = Message::new(method::HELLO).number(MAGIC).number(version).number(42);
            hello.flat(&[1, 2]).text(token).finished()
        };
        assert_eq!(hello(&from("abc", VERSION), "abc"), Ok(42));
        for wrong in [from("abd", VERSION), from("", VERSION), from("abc", VERSION + 1), from("abc", VERSION)[..20].to_vec()] {
            assert!(hello(&wrong, "abc").is_err());
        }
    }

    #[test]
    fn keys_are_records_of_windows() {
        let key = Key {
            key_down: 1,
            repeat_count: 2,
            virtual_key_code: 3,
            virtual_scan_code: 4,
            unicode_char: 5,
            control_key_state: 6,
        };
        assert_eq!(records(&[key]), [1, 0, 0, 0, 1, 0, 0, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0, 0, 0]);
    }
}
