//! The shells of a conversation.
//!
//! The model opens them, and it decides which of them a command is for: each has a handle, a
//! number that no other one of that conversation gets. The user says how many there may be. As
//! in a terminal, the commands go to a shell that stays, so the folder and the variables a
//! command sets are there for the next one in the same shell.
//!
//! A shell stays until it ends itself, with `exit`, say, or because the model has killed it.
//! Jan only ends it when the conversation is over, when its switch is turned off, when the
//! user changes what a shell may do ([`close`]), or with a command the user stops.
//!
//! What Jan has to do to run a command in it, and to tell where its output ends, is
//! what the user has set, see [`Terminal`]. One without a terminator takes one command and
//! ends with it.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

use super::elevated::{self, Elevation};
use super::calls;
use super::jail;
use super::shell::{open_new, Ending, Output};
use super::breaking::Break;
use super::bridge;
use super::proc::{self, Interrupt, Kill, Listed, Process, ShellConfig};
use super::terminal::{self, Terminal};
use super::ShellLimits;
use crate::notes::{note, with_note};

/// The shells of a conversation, by their handles. One that has yet to start is `None`.
#[derive(Default)]
struct Chat {
    shells: BTreeMap<u64, Option<Arc<Shell>>>,
    /// How often the user has pressed Stop. What waits since before that must not run.
    stops: u64,
}

impl Chat {
    fn forget_ended(&mut self) {
        self.shells.retain(|_, shell| shell.as_ref().is_none_or(|shell| shell.runs()));
    }
}

/// By conversation. One that is no longer in here has been closed.
fn chats() -> MutexGuard<'static, HashMap<String, Chat>> {
    static CHATS: OnceLock<Mutex<HashMap<String, Chat>>> = OnceLock::new();
    CHATS.get_or_init(Default::default).lock().unwrap()
}

/// A handle that conversation has not had yet, also if all of its shells were closed since: what
/// the model remembers must not be another shell now.
fn next_handle(thread: &str) -> u64 {
    static LAST: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    let mut last = LAST.get_or_init(Default::default).lock().unwrap();
    let last = last.entry(thread.to_string()).or_default();
    *last += 1;
    *last
}

fn taken_back() -> String {
    "ERROR: the shell was stopped or turned off before that, so nothing was run.".to_string()
}

/// End the shells of one conversation, or of all of them, together with the commands
/// that run in them. Programs that earlier commands have started go on, as they do
/// when a terminal is closed. Rights the user gave are taken back.
pub fn close(thread: Option<&str>) {
    let closed: Vec<_> = {
        let mut chats = chats();
        match thread {
            Some(thread) => chats.remove_entry(thread).into_iter().collect(),
            None => chats.drain().collect(),
        }
    };
    for (thread, chat) in &closed {
        chat.shells.values().flatten().filter(|shell| !shell.busy()).for_each(|shell| shell.end());
        proc::kill_thread(thread);
        calls::close(Some(thread), Some(calls::Kind::Command));
    }
    elevated::revoke(thread);
}

/// Jan ends: no shell may go on without it, whoever started it.
pub fn close_all() {
    close(None);
    proc::kill_all();
}

/// The user pressed Stop: a shell that still waits for the answer to a UAC prompt must not
/// open. [`proc::kill_thread`] ends those that are at a command, with the commands that wait
/// there. A shell without a command stays.
pub fn cancel(thread: &str) {
    if let Some(chat) = chats().get_mut(thread) {
        chat.stops += 1;
    }
}

/// Whether nobody has pressed Stop or closed the shells since there were so many `stops`.
fn is_wanted(thread: &str, stops: u64) -> bool {
    chats().get(thread).is_some_and(|chat| chat.stops == stops)
}

/// What a shell is to be.
#[derive(Clone)]
pub(super) struct Wanted {
    pub terminal: Terminal,
    /// Its program, already in the wrapper of the sandbox, if there is one.
    pub shell: ShellConfig,
    /// How to stop a command.
    pub breaking: Break,
    pub elevation: Option<Elevation>,
    /// The folder of the chat.
    pub cwd: PathBuf,
    /// For temporary files.
    pub folder: PathBuf,
    /// Where the shell finds that, if not at the same path.
    pub folder_there: Option<PathBuf>,
    /// What it is confined by, if it is.
    pub policy: Option<jail::Policy>,
}

/// The place of a shell that has yet to start. Without this, there is none.
struct Starting<'a> {
    thread: &'a str,
    handle: u64,
}

impl Drop for Starting<'_> {
    fn drop(&mut self) {
        if let Some(chat) = chats().get_mut(self.thread) {
            if matches!(chat.shells.get(&self.handle), Some(None)) {
                chat.shells.remove(&self.handle);
            }
        }
    }
}

/// Opens a shell, and gives its handle once it is ready for a command. `idle` gets what it
/// prints while it is at none.
pub(super) async fn open(
    thread: &str,
    wanted: Wanted,
    limits: ShellLimits,
    env: Vec<(std::ffi::OsString, std::ffi::OsString)>,
    idle: Output,
) -> Result<u64, String> {
    let (handle, stops) = {
        let mut chats = chats();
        let chat = chats.entry(thread.to_string()).or_default();
        chat.forget_ended();
        if limits.most_shells > 0 && chat.shells.len() as u64 >= limits.most_shells {
            drop(chats);
            return Err(format!("ERROR: {}", note("tooManyShells", &[limits.most_shells.into(), list(thread).into()])));
        }
        let handle = next_handle(thread);
        chat.shells.insert(handle, None);
        (handle, chat.stops)
    };
    let _starting = Starting { thread, handle };
    let is_wanted = || is_wanted(thread, stops);
    let start = bridge::Start {
        shell: &wanted.shell,
        cwd: &wanted.cwd,
        env,
        breaking: wanted.breaking.clone(),
        limit: limits.start(),
    };
    let process = match &wanted.elevation {
        Some(elevation) => elevated::start(start, elevation, thread, &is_wanted).await,
        #[cfg(windows)]
        None => bridge::start_own(start).await,
        #[cfg(unix)]
        None => proc::open(start.shell, start.cwd, start.env, start.breaking).map_err(|e| e.to_string()),
    };
    let process = process.map_err(failed)?;
    // From here on, Stop finds it.
    let kill = process.kill.clone();
    let listed = Listed::new(thread, process.pid, kill.clone());
    if !is_wanted() {
        kill(true);
        return Err(taken_back());
    }
    let (shell, ready) = Shell::new(wanted, process, limits, idle);
    ready.await.unwrap_or_else(|_| Err(taken_back()))?;
    drop(listed);
    let mut chats = chats();
    match chats.get_mut(thread).filter(|chat| chat.stops == stops) {
        Some(chat) => {
            chat.shells.insert(handle, Some(Arc::new(shell)));
            Ok(handle)
        }
        None => {
            kill(true);
            Err(taken_back())
        }
    }
}

/// One of the shells that are open, or what to tell the model if it is not.
fn shell(thread: &str, handle: u64) -> Result<Arc<Shell>, String> {
    let found = chats().get(thread).and_then(|chat| chat.shells.get(&handle).cloned().flatten());
    found
        .filter(|shell| shell.runs())
        .ok_or_else(|| format!("ERROR: {}", note("noSuchShell", &[handle.into(), list(thread).into()])))
}

/// The shells of a conversation, a line for each, with what it is at.
pub fn list(thread: &str) -> String {
    let handles: Vec<u64> = match chats().get_mut(thread) {
        None => Vec::new(),
        Some(chat) => {
            chat.forget_ended();
            chat.shells.iter().filter(|(_, shell)| shell.is_some()).map(|(handle, _)| *handle).collect()
        }
    };
    if handles.is_empty() {
        return note("noShells", &[]);
    }
    let lines = handles.into_iter().map(|handle| state(thread, handle));
    lines.collect::<Vec<_>>().join("\n")
}

/// What a shell is at, and a line for each command that waits there.
fn state(thread: &str, handle: u64) -> String {
    let line: Vec<Arc<Task>> =
        shell(thread, handle).map(|shell| shell.line.lock().unwrap().iter().cloned().collect()).unwrap_or_default();
    let Some((first, rest)) = line.split_first() else { return note("shellIsFree", &[handle.into()]) };
    let seconds = first.begun.get().map(|begun| begun.elapsed().as_secs()).unwrap_or_default();
    let mut lines = vec![note("shellRuns", &[handle.into(), calls::short(&first.command).into(), seconds.into()])];
    lines.extend(rest.iter().map(|task| note("shellQueue", &[handle.into(), calls::short(&task.command).into()])));
    lines.retain(|line| !line.is_empty());
    lines.join("\n")
}

/// What a shell has printed since the model has last heard of it, and whether it is at a
/// command. With a `limit`, that has as long to end. If `stop`, Ctrl+C is pressed first.
pub async fn status(
    thread: &str,
    handle: u64,
    stop: bool,
    limit: Option<Duration>,
) -> Result<calls::Outcome, String> {
    // Also those of a shell that has ended with its command.
    let commands = calls::of_shell(thread, handle);
    if commands.is_empty() {
        let shell = shell(thread, handle)?;
        let idle = shell.idle.lock().unwrap().take();
        let text = with_note(idle.trim_end(), "\n\n", &state(thread, handle));
        return Ok(calls::Outcome { text, ..Default::default() });
    }
    let mut parts = Vec::new();
    let mut failed = false;
    let is_alone = commands.len() == 1;
    for command in commands {
        let calls::Command { id, what, seconds, .. } = command;
        let text = match calls::look(thread, id, stop && !command.has_ended, limit).await {
            None => continue,
            Some(calls::Waited::Ended(outcome)) if command.has_ended && !is_alone => {
                calls::has_ended(id, &what, seconds, outcome.failed, &outcome.text, Some(handle))
            }
            Some(calls::Waited::Ended(outcome)) => {
                failed = outcome.failed;
                // There is another one now.
                let next = if is_alone { String::new() } else { state(thread, handle) };
                with_note(outcome.text.trim_end(), "\n\n", &next)
            }
            Some(calls::Waited::StillRunning(so_far)) => {
                let seconds = limit.unwrap_or_default().as_secs();
                let now = match stop {
                    true => note("commandNotStopped", &[handle.into(), seconds.into()]),
                    false => state(thread, handle),
                };
                with_note(so_far.trim_end(), "\n\n", &now)
            }
        };
        parts.push(text);
        // What waits for that one has nothing to say.
        if !command.has_ended {
            break;
        }
    }
    Ok(calls::Outcome { text: parts.join("\n\n"), failed, images: Vec::new() })
}

/// Ends a shell by force, with the command it is at and everything that was started in it. Those
/// that wait there are not run. Gives what there still is to say of all of them. It has as long
/// as `limit` to be gone.
pub async fn kill(thread: &str, handle: u64, limit: Option<Duration>) -> Result<calls::Outcome, String> {
    let shell = shell(thread, handle)?;
    let commands = calls::of_shell(thread, handle);
    (shell.kill)(true);
    let gone = shell.jobs.closed();
    let is_gone = match limit {
        Some(limit) => tokio::time::timeout(limit, gone).await.is_ok(),
        None => {
            gone.await;
            true
        }
    };
    if !is_gone {
        let seconds = limit.unwrap_or_default().as_secs();
        return Err(format!("ERROR: {}", note("shellNotKilled", &[handle.into(), seconds.into()])));
    }
    let is_alone = commands.len() == 1;
    let mut parts = Vec::new();
    for calls::Command { id, what, seconds, .. } in commands {
        if let Some(calls::Waited::Ended(outcome)) = calls::look(thread, id, false, limit).await {
            parts.push(match is_alone {
                true => outcome.text.trim_end().to_string(),
                false => calls::has_ended(id, &what, seconds, outcome.failed, &outcome.text, Some(handle)),
            });
        }
    }
    parts.push(note("shellKilled", &[handle.into()]));
    parts.retain(|part| !part.is_empty());
    Ok(calls::Outcome { text: parts.join("\n\n"), ..Default::default() })
}

/// A command from when the model gives it to a shell until it has ended.
struct Task {
    command: String,
    begun: Arc<OnceLock<std::time::Instant>>,
    /// Gets what there is to say. It is gone as soon as the shell comes to the command.
    done: Mutex<Option<oneshot::Sender<String>>>,
}

impl Task {
    /// Ends it before the shell has come to it. Says whether that was so.
    fn drop_with(&self, text: impl FnOnce() -> String) -> bool {
        let Some(done) = self.done.lock().unwrap().take() else { return false };
        let _ = done.send(text());
        true
    }
}

pub(super) fn shell_gone() -> String {
    format!("ERROR: {}", note("shellGone", &[]))
}

/// A command that runs, or waits for those the shell has got before it.
pub(super) struct Running {
    /// Presses Ctrl+C, or takes the command back if the shell has not come to it.
    pub interrupt: Interrupt,
    pub begun: Arc<OnceLock<std::time::Instant>>,
    /// What the model gets to read, once the command has ended.
    pub result: oneshot::Receiver<String>,
    pub policy: Option<jail::Policy>,
}

/// Gives a command to a shell, which runs them one after the other.
pub(super) fn run(
    thread: &str,
    handle: u64,
    limits: ShellLimits,
    command: &str,
    output: Output,
) -> Result<Running, String> {
    let shell = shell(thread, handle)?;
    let (done, result) = oneshot::channel();
    let begun = Arc::new(OnceLock::new());
    let task = Arc::new(Task { command: command.to_string(), begun: begun.clone(), done: Some(done).into() });
    let listed = Listed::new(thread, shell.pid, shell.kill.clone());
    shell.give(Job { task: task.clone(), limits, output, listed });
    let press = stopper(shell.interrupt.clone(), shell.answer.clone());
    let line = shell.line.clone();
    let interrupt = Arc::new(move || {
        if task.drop_with(|| note("commandDropped", &[])) {
            line.lock().unwrap().retain(|one| !Arc::ptr_eq(one, &task));
        } else {
            press();
        }
    });
    Ok(Running { interrupt, begun, result, policy: shell.policy.clone() })
}

fn failed(e: impl std::fmt::Display) -> String {
    format!("ERROR: failed to run command: {e}")
}

/// Run a program that takes one command and ends with it.
async fn run_once(mut process: Process, input: &str, output: Output) -> String {
    let mut writer = process.input;
    let write = async move {
        // It may well end before it has read everything.
        let _ = writer.write_all(input.as_bytes()).await;
        let _ = writer.shutdown().await;
    };
    let read = async {
        let mut buffer = [0u8; 8192];
        while let Ok(n @ 1..) = process.output.read(&mut buffer).await {
            output.lock().unwrap().push(&buffer[..n]);
        }
        process.exit.await
    };
    let ((), code) = tokio::join!(write, read);
    output.lock().unwrap().finish(code.map_or(Ending::Signal, Ending::Exit))
}

/// What the shell reads to run one command, together with the files that takes. They
/// go with it.
struct Text {
    lines: String,
    terminator: String,
    files: Vec<PathBuf>,
    response_file: Option<PathBuf>,
    /// What to write to that on Ctrl+C.
    interrupt: String,
}

impl Text {
    /// For a `new` shell, one that has not read anything yet, with what initializes it.
    fn new(wanted: &Wanted, new: bool, command: Option<&str>) -> std::io::Result<Text> {
        let number = terminal::random_number();
        let there = wanted.folder_there.as_ref().unwrap_or(&wanted.folder);
        let frame = wanted.terminal.frame(&wanted.cwd, there, &number);
        let mut text = Text {
            lines: frame.text(new, command),
            terminator: frame.terminator,
            files: Vec::new(),
            response_file: None,
            interrupt: frame.line_end.of(&frame.interrupt),
        };
        if frame.write_to_file {
            let name = terminal::command_file(&number) + &frame.command_ext;
            text.add_file(&wanted.folder, name, &frame.line_end.of(command.unwrap_or_default()))?;
        }
        if wanted.terminal.wants_response() {
            text.add_file(&wanted.folder, terminal::response_file(&number), "")?;
            text.response_file = text.files.last().cloned();
        }
        Ok(text)
    }

    fn answer(&self) -> Option<(PathBuf, String)> {
        let file = self.response_file.clone().filter(|_| !self.interrupt.is_empty())?;
        Some((file, self.interrupt.clone()))
    }

    fn add_file(&mut self, folder: &Path, name: String, text: &str) -> std::io::Result<()> {
        let path = folder.join(name);
        let mut file = open_new(&path)?;
        self.files.push(path);
        std::io::Write::write_all(&mut file, text.as_bytes())
    }
}

impl Drop for Text {
    fn drop(&mut self) {
        for file in &self.files {
            let _ = std::fs::remove_file(file);
        }
    }
}

/// The file with the response of the command that runs, and what to write to it on Ctrl+C,
/// if there is anything.
type Answer = Arc<Mutex<Option<(PathBuf, String)>>>;

/// Presses Ctrl+C, with the answer to what the shell may ask then at hand, in the file it
/// reads from.
fn stopper(press: Interrupt, answer: Answer) -> Interrupt {
    Arc::new(move || {
        if let Some((file, text)) = &*answer.lock().unwrap() {
            // If that fails, the shell finds nothing to read, as before.
            let _ = std::fs::write(file, text);
        }
        press()
    })
}

/// A shell that is open.
struct Shell {
    pid: u32,
    kill: Kill,
    interrupt: Interrupt,
    answer: Answer,
    jobs: mpsc::UnboundedSender<Job>,
    /// The command it is at, and those that wait for that.
    line: Line,
    /// What it prints while it is at none: of programs in the background, say.
    idle: Output,
    policy: Option<jail::Policy>,
}

type Line = Arc<Mutex<VecDeque<Arc<Task>>>>;

struct Job {
    task: Arc<Task>,
    limits: ShellLimits,
    output: Output,
    listed: Listed,
}

impl Shell {
    /// Also gives whether it does what it is set to, once that is known.
    fn new(
        wanted: Wanted,
        process: Process,
        limits: ShellLimits,
        idle: Output,
    ) -> (Shell, oneshot::Receiver<Result<(), String>>) {
        let (jobs, queue) = mpsc::unbounded_channel();
        let (pid, kill) = (process.pid, process.kill.clone());
        let interrupt = process.interrupt.clone();
        let line = Line::default();
        let answer = Answer::default();
        let policy = wanted.policy.clone();
        let (ready, is_ready) = oneshot::channel();
        let talk = Talk::new(process, wanted, answer.clone(), limits, idle.clone());
        tokio::spawn(attend(talk, queue, line.clone(), ready));
        (Shell { pid, kill, interrupt, answer, jobs, line, idle, policy }, is_ready)
    }

    fn give(&self, job: Job) {
        let task = job.task.clone();
        // Together, so that they are in the same order.
        let mut line = self.line.lock().unwrap();
        match self.jobs.send(job) {
            Ok(()) => line.push_back(task),
            Err(_) => {
                task.drop_with(shell_gone);
            }
        }
    }

    fn busy(&self) -> bool {
        !self.line.lock().unwrap().is_empty()
    }

    fn runs(&self) -> bool {
        !self.jobs.is_closed()
    }

    /// End it now, but not what it has started. Not left to [`attend`], which may
    /// not get to it before Jan itself has ended.
    fn end(&self) {
        if self.runs() {
            (self.kill)(false);
        }
    }
}

/// Get the shell ready and hand it its commands, until it ends or nobody has any more for it,
/// which ends it.
async fn attend(
    mut talk: Talk,
    mut jobs: mpsc::UnboundedReceiver<Job>,
    line: Line,
    ready: oneshot::Sender<Result<(), String>>,
) {
    let stays = talk.wanted.terminal.stays();
    let is_ready = if stays { talk.start(talk.limits.start()).await } else { Ok(()) };
    let failed = is_ready.is_err();
    let _ = ready.send(is_ready);
    if failed {
        (talk.process.kill)(true);
        return;
    }
    let mut talk = Some(talk);
    while let Some(next) = &mut talk {
        let Some(Job { task, limits, output, listed }) = next.next(&mut jobs).await else { break };
        let Some(done) = task.done.lock().unwrap().take() else { continue };
        let _ = task.begun.set(std::time::Instant::now());
        next.limits = limits;
        let (text, goes_on) = if stays {
            next.run(&task.command, &output).await
        } else {
            // It takes no other one.
            jobs.close();
            let text = Text::new(&next.wanted, true, Some(&task.command));
            *next.answer.lock().unwrap() = text.as_ref().ok().and_then(Text::answer);
            let process = talk.take().expect("a program").process;
            let said = match text {
                Ok(text) => run_once(process, &text.lines, output).await,
                Err(e) => self::failed(e),
            };
            (said, false)
        };
        // Whoever hears that the command has ended may give it the next one at once.
        if !goes_on {
            jobs.close();
        }
        drop(listed);
        line.lock().unwrap().retain(|one| !Arc::ptr_eq(one, &task));
        let _ = done.send(text);
        if !goes_on {
            break;
        }
    }
    jobs.close();
    while let Some(Job { task, .. }) = jobs.recv().await {
        task.drop_with(shell_gone);
    }
    line.lock().unwrap().clear();
}

/// A shell and what is known about it.
struct Talk {
    process: Process,
    wanted: Wanted,
    /// Whether there may be more to read.
    open: bool,
    /// Whether it prints something after the line with the terminator, such as a prompt.
    /// Assumed until it is known.
    prompts: bool,
    answer: Answer,
    limits: ShellLimits,
    idle: Output,
}

/// How the shell has reacted to a [`Text`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Said {
    /// All up to the terminator.
    All,
    /// It has ended, with this exit code.
    Ended(Option<i32>),
    TooLate,
}

impl Talk {
    fn new(process: Process, wanted: Wanted, answer: Answer, limits: ShellLimits, idle: Output) -> Talk {
        Talk { process, wanted, open: true, prompts: true, answer, limits, idle }
    }

    /// The next command. Until there is one, what still runs in the background may go
    /// on writing.
    async fn next(&mut self, jobs: &mut mpsc::UnboundedReceiver<Job>) -> Option<Job> {
        let mut buffer = [0u8; 8192];
        loop {
            tokio::select! {
                job = jobs.recv() => return job,
                _ = &mut self.process.exit => return None,
                n = self.process.output.read(&mut buffer), if self.open => match n {
                    Ok(n @ 1..) => self.idle.lock().unwrap().push(&buffer[..n]),
                    _ => self.open = false,
                }
            }
        }
    }

    /// Run a command. Gives what there is to say about it, and whether the shell stays.
    async fn run(&mut self, command: &str, output: &Output) -> (String, bool) {
        let text = match Text::new(&self.wanted, false, Some(command)) {
            Ok(text) => text,
            Err(e) => return (failed(e), true),
        };
        *self.answer.lock().unwrap() = text.answer();
        let said = self.say(&text, None, &mut |bytes| output.lock().unwrap().push(bytes)).await;
        *self.answer.lock().unwrap() = None;
        let ending = match said {
            Said::All => Ending::Stays,
            // With `exit`, say, or killed.
            Said::Ended(code) => code.map_or(Ending::Signal, Ending::Exit),
            Said::TooLate => Ending::Signal,
        };
        let text = output.lock().unwrap().finish(ending);
        (text, said == Said::All)
    }

    /// Initialize the shell, see whether it does what it is set to, and pass over its
    /// greeting.
    async fn start(&mut self, timeout: Option<Duration>) -> Result<(), String> {
        /// Enough for an error message.
        const MAX: usize = 4096;
        let text = Text::new(&self.wanted, true, None).map_err(failed)?;
        let mut printed = Vec::new();
        let said = self
            .say(&text, timeout, &mut |bytes| {
                printed.extend_from_slice(bytes);
                let excess = printed.len().saturating_sub(MAX);
                printed.drain(..excess);
            })
            .await;
        let what = match said {
            Said::All => return Ok(()),
            Said::Ended(Some(code)) => format!("ended with exit code {code} right after its start"),
            Said::Ended(None) => "ended right after its start".to_string(),
            Said::TooLate => format!(
                "did not print the terminator `{}` within {} seconds after its start",
                self.wanted.terminal.terminator,
                timeout.unwrap_or_default().as_secs()
            ),
        };
        let printed = String::from_utf8_lossy(&printed);
        let printed = match printed.trim() {
            "" => "It printed nothing.".to_string(),
            printed => format!("It printed:\n{printed}"),
        };
        Err(format!("ERROR: {}", note("shellNotReady", &[what.into(), printed.into()])))
    }

    /// Give the shell something to read, and read what it prints in return.
    async fn say(
        &mut self,
        text: &Text,
        timeout: Option<Duration>,
        output: &mut (dyn FnMut(&[u8]) + Send),
    ) -> Said {
        let mut buffer = [0u8; 8192];
        let mut search = Search::new(&text.terminator);
        let input = &mut self.process.input;
        let write = async {
            input.write_all(text.lines.as_bytes()).await?;
            input.flush().await
        };
        tokio::pin!(write);
        let mut written = false;
        let mut ended = None;
        let too_late = timeout.map(|timeout| Instant::now() + timeout);
        let mut deadline = None;
        while !(written && search.rest().is_some() && !self.prompts) && (self.open || ended.is_none()) {
            let until = deadline.or(too_late);
            tokio::select! {
                _ = &mut write, if !written => written = true,
                n = self.process.output.read(&mut buffer), if self.open => match n {
                    Ok(n @ 1..) => search.read(&buffer[..n], output),
                    _ => self.open = false,
                },
                code = &mut self.process.exit, if ended.is_none() => ended = Some(code),
                _ = tokio::time::sleep_until(until.unwrap_or_else(Instant::now)), if until.is_some() => break,
            }
            if deadline.is_none() && (search.found || ended.is_some() || !self.open) {
                let ShellLimits { terminator_milliseconds, end_milliseconds, .. } = self.limits;
                let wait = if search.found { terminator_milliseconds } else { end_milliseconds };
                deadline = Some(Instant::now() + Duration::from_millis(wait));
            }
        }
        if search.rest() == Some(b"") {
            self.prompts = false;
        }
        search.finish(output);
        match (search.found, ended) {
            (true, None) if written => Said::All,
            (_, None) if self.open => Said::TooLate,
            (_, code) => Said::Ended(code.flatten()),
        }
    }
}

/// Finds the end of the output in what the shell writes.
struct Search<'a> {
    terminator: &'a [u8],
    /// Read, but not passed on.
    held: Vec<u8>,
    /// Whether the terminator was there.
    found: bool,
}

impl<'a> Search<'a> {
    fn new(terminator: &'a str) -> Self {
        Search { terminator: terminator.as_bytes(), held: Vec::new(), found: false }
    }

    fn read(&mut self, bytes: &[u8], output: &mut dyn FnMut(&[u8])) {
        self.held.extend_from_slice(bytes);
        if self.found {
            return;
        }
        let terminator = self.terminator;
        let at = self.held.windows(terminator.len()).position(|part| part == terminator);
        self.found = at.is_some();
        let end = at.unwrap_or_else(|| {
            // What could be the beginning of it.
            let begun = (1..terminator.len().min(self.held.len() + 1))
                .rev()
                .find(|&n| self.held.ends_with(&terminator[..n]));
            self.held.len() - begun.unwrap_or(0)
        });
        output(&self.held[..end]);
        self.held.drain(..end + if self.found { terminator.len() } else { 0 });
    }

    /// What has come after the line with the terminator, once that has ended.
    fn rest(&self) -> Option<&[u8]> {
        let end = self.held.iter().position(|&b| b == b'\n').filter(|_| self.found)?;
        Some(&self.held[end + 1..])
    }

    /// There is no more to come.
    fn finish(&mut self, output: &mut dyn FnMut(&[u8])) {
        if !self.found {
            output(&std::mem::take(&mut self.held));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What is taken for output of `chunks` with the terminator `123`, and what comes after
    /// the line with that.
    fn read(chunks: &[&[u8]]) -> (String, Option<String>) {
        let mut output = Vec::new();
        let mut search = Search::new("123");
        for chunk in chunks {
            search.read(chunk, &mut |bytes| output.extend_from_slice(bytes));
        }
        let rest = search.rest().map(|rest| String::from_utf8(rest.to_vec()).unwrap());
        search.finish(&mut |bytes| output.extend_from_slice(bytes));
        (String::from_utf8(output).unwrap(), rest)
    }

    /// Checks it for `printed` in one piece, cut in two anywhere, and byte by byte.
    fn check(printed: &str, output: &str, rest: Option<&str>) {
        let expected = (output.to_string(), rest.map(str::to_string));
        let bytes = printed.as_bytes();
        assert_eq!(read(&[bytes]), expected);
        for cut in 0..bytes.len() {
            assert_eq!(read(&[&bytes[..cut], &bytes[cut..]]), expected, "cut at {cut}");
        }
        assert_eq!(read(&bytes.chunks(1).collect::<Vec<_>>()), expected);
    }

    #[test]
    fn the_output_ends_at_the_terminator_wherever_it_is_cut() {
        check("12 中 1 12\n123\r\n", "12 中 1 12\n", Some(""));
        check("a\n123\r\n\r\nC:\\x>", "a\n", Some("\r\nC:\\x>"));
        check("no line end123 x\n", "no line end", Some(""));
        check("x\n123", "x\n", None);
        check("x\n12", "x\n12", None);
        check("x\n12\n3", "x\n12\n3", None);
        // Nothing but that counts, also if it is the shell that shows what it reads.
        check("C:\\x>echo 123\r\n123\r\n", "C:\\x>echo ", Some("123\r\n"));
    }

    fn wanted(terminal: Terminal, folder: &Path) -> Wanted {
        Wanted {
            terminal,
            shell: ShellConfig::new("x.exe".into(), ""),
            breaking: Break::CtrlC,
            elevation: None,
            cwd: folder.to_path_buf(),
            folder: folder.to_path_buf(),
            folder_there: None,
            policy: None,
        }
    }

    /// Otherwise the end would never be found.
    #[test]
    fn one_command_has_one_random_number_and_the_next_another() {
        let terminal = Terminal {
            prefix: "$(RNG)\n$(rng)".into(),
            postfix: "$(RNG) $(RNG)\necho <$(Rng)>".into(),
            terminator: "<$(RNG)>".into(),
            ..Default::default()
        };
        let wanted = wanted(terminal, Path::new("/chat"));
        let number = |command| {
            let text = Text::new(&wanted, false, Some(command)).unwrap();
            let number = text.terminator.trim_matches(['<', '>']).to_string();
            assert!(number.len() > 20 && number.bytes().all(|b| b.is_ascii_digit()), "{number}");
            let expected = format!("{number}\n{number}\n{command}\n{number} {number}\necho <{number}>\n");
            assert_eq!(text.lines, expected);
            number
        };
        assert_ne!(number("a"), number("a"));
    }

    #[test]
    fn a_file_holds_the_command_and_goes_afterwards() {
        let folder = std::env::temp_dir().join(format!("jan-session-{}", terminal::random_number()));
        std::fs::create_dir_all(&folder).unwrap();
        let wanted = wanted(terminal::preset("cmd-file").unwrap(), &folder);
        let new = |command| Text::new(&wanted, false, command).unwrap();

        let text = new(Some("cd 目录\nset a=1"));
        let read = |file: &PathBuf| std::fs::read_to_string(file).unwrap();
        assert_eq!(read(&text.files[0]), "cd 目录\r\nset a=1\r\n");
        assert_eq!(read(&text.files[1]), "");
        for file in &text.files {
            assert!(text.lines.contains(file.to_str().unwrap()), "{}", text.lines);
        }
        assert!(text.files[0].to_str().unwrap().ends_with(".cmd"));
        assert!(!text.lines.contains("set a=1"), "{}", text.lines);
        assert!(text.lines.ends_with(&format!("echo {}\r\n", text.terminator)));
        assert_ne!(new(None).terminator, text.terminator);
        drop(text);
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);

        let _ = std::fs::remove_dir_all(&folder);
    }

    #[cfg(unix)]
    mod with_real_shells {
        use super::super::*;
        use crate::tools::shell::{self, Sandbox, ShellContext};
        use crate::tools::breaking::BreakEvent;
        use crate::tools::terminal::unix_preset;
        use std::sync::atomic::Ordering;
        use serde_json::json;

        /// A conversation of its own for each test.
        struct Chat {
            thread: String,
            folder: PathBuf,
            terminal: Terminal,
            sandbox: bool,
            limits: ShellLimits,
            /// The shell for the next command.
            shell: std::sync::atomic::AtomicU64,
        }

        impl Chat {
            /// With one of the presets, or `None` if this computer does not have the
            /// shell.
            fn new(preset: &str) -> Option<Chat> {
                let mut terminal = terminal::preset(preset).unwrap();
                terminal.shell = match preset.trim_end_matches("-file") {
                    "bash" => {
                        terminal = unix_preset(preset, "bash");
                        terminal.shell
                    }
                    "pwsh" => {
                        // The code page is up to Windows.
                        let (_, rest) = terminal.parameters.split_once(" -NoLogo").unwrap_or(("", &terminal.parameters));
                        terminal.parameters = format!("-NoLogo {}", rest.trim_start_matches("-NoLogo"));
                        "pwsh".to_string()
                    }
                    "python" => {
                        // Windows has another kind of number for a pipe.
                        let there = "msvcrt.open_osfhandle($(PIPE), os.O_RDONLY)";
                        assert!(terminal.parameters.contains(there));
                        terminal.parameters =
                            terminal.parameters.replace(there, "$(PIPE)").replace(", msvcrt", "");
                        "python3".to_string()
                    }
                    _ => panic!("{preset} is for Windows"),
                };
                Chat::with(terminal)
            }

            fn with(terminal: Terminal) -> Option<Chat> {
                let thread = terminal::random_number();
                let folder = std::env::temp_dir().join(format!("jan session é {thread}"));
                terminal.program(&folder).ok()?;
                std::fs::create_dir_all(&folder).unwrap();
                Some(Chat { thread, folder, terminal, sandbox: false, limits: ShellLimits::default(), shell: 0.into() })
            }

            async fn run_for(&self, command: &str, timeout: u64) -> String {
                self.call(json!({ "command": command, "timeout": timeout })).await
            }

            /// Runs a command in the shell used last, or in a new one if that has ended.
            async fn call(&self, mut args: serde_json::Value) -> String {
                let mut new = "";
                if shell(&self.thread, self.shell.load(Ordering::SeqCst)).is_err() {
                    let opened = self.use_tool("NewShell", json!({})).await;
                    let Some(handle) = opened.strip_prefix("Shell ").and_then(|rest| rest.strip_suffix(" is open.")) else {
                        return opened;
                    };
                    self.shell.store(handle.parse().unwrap(), Ordering::SeqCst);
                    if self.terminal.stays() {
                        new = "[new shell]\n";
                    }
                }
                args["shell"] = self.shell.load(Ordering::SeqCst).into();
                format!("{new}{}", self.use_tool("RunCommand", args).await)
            }

            /// What comes of the command that goes on in that shell.
            async fn rest(&self, stop: bool, timeout: u64) -> String {
                let args = json!({ "shell": self.shell.load(Ordering::SeqCst), "timeout": timeout });
                self.use_tool(if stop { "InterruptShell" } else { "QueryShellStatus" }, args).await
            }

            async fn use_tool(&self, tool: &str, args: serde_json::Value) -> String {
                // Otherwise .NET reserves a file larger than a shell on Linux may write.
                std::env::set_var("DOTNET_EnableWriteXorExecute", "0");
                let variables: Vec<String> = proc::CONFINED_ENV.iter().map(|name| name.to_string()).collect();
                let sandbox = Sandbox {
                    scratch: &self.folder,
                    data_folder: None,
                    network: false,
                    local_network: false,
                    git: false,
                    variables: &variables,
                };
                let ctx = ShellContext {
                    thread: &self.thread,
                    workspace: &self.folder,
                    terminal: self.terminal.clone(),
                    sandbox: self.sandbox.then_some(sandbox),
                    elevation: None,
                    keep_cr: false,
                    limits: self.limits,
                };
                shell::use_tool(tool, &args, &ctx).await.text
            }

            async fn run(&self, command: &str) -> String {
                self.run_for(command, 60).await
            }

            async fn check(&self, commands: &[(&str, &str)]) {
                for (command, expected) in commands {
                    assert_eq!(self.run(command).await, *expected, "{command}");
                }
            }
        }

        impl Drop for Chat {
            fn drop(&mut self) {
                close(Some(&self.thread));
                let _ = std::fs::remove_dir_all(&self.folder);
            }
        }

        #[tokio::test]
        async fn bash_keeps_what_a_command_sets() {
            let Some(chat) = Chat::new("bash-file") else { return };
            chat.check(&[
                ("cd /usr; x='a  b'; f() { echo \"f $1\"; }", "[new shell]\n\nExit code: 0"),
                ("pwd; echo \"$x\"; f 中", "/usr\na  b\nf 中\n\nExit code: 0"),
                ("echo it\\'s \"\\\\\" 'q' $(echo $((1 + 1)))\n# done", "it's \\ q 2\n\nExit code: 0"),
                ("cat <<'END'\n$x\nEND", "$x\n\nExit code: 0"),
                ("cat; read y; echo \"[$y]\"", "[]\n\nExit code: 0"),
                ("printf 'no line end'; (exit 3)", "no line end\nExit code: 3"),
                ("echo $?", "0\n\nExit code: 0"),
                ("for i in 1 2; do echo out$i; echo err$i >&2; done", "out1\nerr1\nout2\nerr2\n\nExit code: 0"),
                ("echo '$(RNG)' '$(CHATDIR)' %24", "$(RNG) $(CHATDIR) %24\n\nExit code: 0"),
            ])
            .await;
            // The Postfix ends that.
            for show in ["set -x; true", "set -v; true", "set -xv\ntrue"] {
                let shown = chat.run(show).await;
                assert!(shown.ends_with("\nExit code: 0") && !shown.contains("TERMINATOR"), "{show}: {shown}");
                assert_eq!(shown.contains("+ true\n"), show.contains('x'), "{show}: {shown}");
                chat.check(&[("echo next", "next\n\nExit code: 0")]).await;
            }
            let syntax = chat.run("if (").await;
            assert!(syntax.contains("yntax") && !syntax.contains("\nExit code: 0"), "{syntax}");
            chat.check(&[
                ("echo \"$x\"", "a  b\n\nExit code: 0"),
                // Ends it, and the next one starts anew.
                ("echo bye; exit 5; echo no", "bye\n[exit 5]"),
            ])
            .await;
            let next = chat.run("echo \"[$x]\"; pwd").await;
            let folder = chat.folder.display();
            assert_eq!(next, format!("[new shell]\n[]\n{folder}\n\nExit code: 0"));
        }

        #[tokio::test]
        async fn powershell_keeps_what_a_command_sets() {
            let Some(chat) = Chat::new("pwsh-file") else { return };
            chat.check(&[
                ("$x = 'a  b'; function f($y) { \"f $y\" }; pushd /usr", "[new shell]\n\nExit code: 0"),
                ("\"$x\"; f 中; $PWD.Path; popd", "a  b\nf 中\n/usr\n\nExit code: 0"),
                ("if ($true) {\n  'in'\n}\nelse {\n  'no'\n}", "in\n\nExit code: 0"),
                ("bash -c 'echo native; exit 3'", "native\n\nExit code: 3"),
                ("$h = @'\na\n\n\nb\n'@\n$h.Length", "5\n\nExit code: 0"),
                ("return 4", "4\n\nExit code: 0"),
                ("bash -c 'exit 3'; 'on'", "on\n\nExit code: 0"),
                ("\"$x\" # comment", "a  b\n\nExit code: 0"),
                ("using namespace System.Text; [StringBuilder]::new('sb').ToString()", "sb\n\nExit code: 0"),
            ])
            .await;
            for (command, message) in [
                ("Write-Error 'nope'", "nope"),
                ("throw 'boom'; 'no'", "boom"),
                ("Get-Item /nowhere -ErrorAction Stop; 'no'", "/nowhere"),
                ("if (1 {", "Unexpected token"),
                ("'a' |", "pipeline"),
            ] {
                let out = chat.run(command).await;
                assert!(out.contains(message) && out.ends_with("\nExit code: 1"), "{command}: {out}");
                assert!(!out.contains("\nno\n"), "{command}: {out}");
            }
            chat.check(&[
                ("\"$x\"", "a  b\n\nExit code: 0"),
                ("'bye'; exit 5; 'no'", "bye\n[exit 5]"),
                ("\"[$x]\"", "[new shell]\n[]\n\nExit code: 0"),
            ])
            .await;
        }

        #[tokio::test]
        async fn python_keeps_what_a_command_sets() {
            let Some(chat) = Chat::new("python-file") else { return };
            chat.check(&[
                ("import os, sys\nx = 'a  b'\ndef f(y):\n    return 'f ' + y", "[new shell]\n\nExit code: 0"),
                ("print(x)\n\nprint(f('中'))", "a  b\nf 中\n\nExit code: 0"),
                ("os.system('cat; echo child'); print(repr(sys.stdin.read()))", "child\n''\n\nExit code: 0"),
                ("None", "\nExit code: 0"),
            ])
            .await;
            for (command, message) in [("f(1)", "TypeError"), ("if (", "SyntaxError")] {
                let out = chat.run(command).await;
                assert!(out.contains(message) && out.ends_with("\nExit code: 1"), "{command}: {out}");
                assert!(!out.contains("jan_"), "{command}: {out}");
            }
            chat.check(&[
                ("print(x)", "a  b\n\nExit code: 0"),
                ("print('bye'); quit(4)", "bye\n[exit 4]"),
                ("print('x' in globals())", "[new shell]\nFalse\n\nExit code: 0"),
            ])
            .await;
        }

        /// Nothing but the lines themselves, as somebody would type them.
        #[tokio::test]
        async fn commands_can_be_typed_line_by_line() {
            if let Some(chat) = Chat::new("bash") {
                chat.check(&[
                    ("cd /usr; x='a  b'", "[new shell]\n\nExit code: 0"),
                    ("f() {\n  echo one\n\n  echo \"$1\"\n}\nf 中; pwd; echo \"$x\"", "one\n中\n/usr\na  b\n\nExit code: 0"),
                    ("cat <<'END' | wc -l\na\n\n\nb\nEND", "4\n\nExit code: 0"),
                    ("echo a; (exit 3)", "a\n\nExit code: 3"),
                ])
                .await;
                let out = chat.run_for("echo on; sleep 79.25\necho goes on", 1).await;
                assert!(out.starts_with("on\n\n[Still running"), "{out}");
                let out = chat.rest(true, 30).await;
                // Maybe with the lines after this one.
                assert!(["Exit code: 130", "goes on\n\nExit code: 0"].contains(&out.trim_start()), "{out}");
            }
            if let Some(chat) = Chat::new("pwsh") {
                chat.check(&[
                    ("$x = 'a  b'", "[new shell]\n\nExit code: 0"),
                    ("function f($y) {\n  'one'\n\n  \"$y\"\n}\nf 中; $x", "one\n中\na  b\n\nExit code: 0"),
                    ("if ($true) {\n  'in'\n}\nelse {\n  'no'\n}", "in\n\nExit code: 0"),
                    ("bash -c 'exit 3'", "\nExit code: 3"),
                ])
                .await;
                let shown = chat.run("Set-PSDebug -Trace 1\n'a'").await;
                assert!(shown.contains("DEBUG:") && !shown.contains("TERMINATOR"), "{shown}");
                assert!(shown.contains("\nExit code: 0"), "{shown}");
                chat.check(&[("'next'", "next\n\nExit code: 0")]).await;
            }
            if let Some(chat) = Chat::new("python") {
                chat.check(&[
                    ("x = 'a  b'", "[new shell]\n\nExit code: 0"),
                    ("def f(y):\n    return 'f ' + y\n\nf('中'); print(x)", "'f 中'\na  b\n\nExit code: 0"),
                ])
                .await;
                let out = chat.run("1 / 0").await;
                assert!(out.contains("ZeroDivisionError") && out.ends_with("\nExit code: 1"), "{out}");
            }
        }

        fn terminal(shell: &str, fields: [&str; 4]) -> Terminal {
            let [parameters, prefix, postfix, terminator] = fields.map(str::to_string);
            Terminal { shell: shell.to_string(), parameters, prefix, postfix, terminator, ..Default::default() }
        }

        /// What anybody would fill in first.
        #[tokio::test]
        async fn a_postfix_that_prints_the_terminator_is_enough() {
            for shell in ["bash", "sh"] {
                let form = terminal(shell, ["", "", "echo $(RNG)", "$(RNG)"]);
                let Some(chat) = Chat::with(form) else { continue };
                let folder = chat.folder.display();
                chat.check(&[
                    ("x=5", "[new shell]\n[no output]"),
                    ("pwd; echo $x\nfalse", &format!("{folder}\n5")),
                    ("printf y", "y"),
                    ("exit 3", "[exit 3]"),
                ])
                .await;
            }
        }

        /// One that greets, prompts and shows what it reads until it is told not to, as cmd does.
        const PROMPTS: &str = "print 'Hello'; $| = $on = 1; while (print(\"\\n$n> \"), defined($_ = <STDIN>)) \
                               { print if $on; ++$n; $on = 0 if /^off/; exit $1 if /^exit (.*)/; \
                               print $1, qq(\\n) if /^echo (.*)/ }";

        #[tokio::test]
        async fn a_greeting_and_a_prompt_are_no_output() {
            let form = terminal("perl", [&format!("-e '{PROMPTS}'"), "", "off\necho $(RNG)", "$(RNG)"]);
            let Some(chat) = Chat::with(form) else { return };
            chat.check(&[
                ("echo a", "[new shell]\na\n\n3> \n4>"),
                ("echo b\nnothing", "b\n\n6> \n7> \n8>"),
                ("exit 3", "[exit 3]"),
            ])
            .await;
        }

        /// Where a Postfix does not have it stop, the first place with the terminator counts.
        /// What comes after it is no output of the next command.
        #[tokio::test]
        async fn a_terminator_that_the_shell_shows_counts_as_well() {
            let form = terminal("perl", [&format!("-e '{PROMPTS}'"), "", "echo $(RNG)", "$(RNG)"]);
            let Some(chat) = Chat::with(form) else { return };
            chat.check(&[
                ("echo a", "[new shell]\necho a\na\n\n2> echo"),
                ("echo b", "echo b\nb\n\n4> echo"),
            ])
            .await;
        }

        /// Nothing but the prompt to go by.
        #[tokio::test]
        async fn the_terminator_can_be_a_prompt() {
            let shell = "$| = 1; print q(x> ); while (<STDIN>) { chomp; print eval($_), qq(\\nx> ) }";
            let form = terminal("perl", [&format!("-e '{shell}'"), "", "", "x> "]);
            let Some(chat) = Chat::with(form) else { return };
            chat.check(&[
                ("$y = 5", "[new shell]\n5"),
                ("$y + 1", "6"),
            ])
            .await;
        }

        #[tokio::test]
        async fn without_a_terminator_every_command_gets_a_process() {
            let form = terminal("perl", ["-l", "$y = 7;", "print $y;", ""]);
            let Some(chat) = Chat::with(form) else { return };
            chat.check(&[
                ("print $x + 1; $x = 5; $y = 8;", "1\n8\n[exit 0]"),
                ("print $x + 1; exit 3;", "1\n[exit 3]"),
            ])
            .await;
        }

        #[tokio::test]
        async fn the_folder_of_the_chat_can_be_used_anywhere() {
            let form = terminal(
                "sh",
                ["-c 'cd /; x=$1; exec sh' x \"$(CHATDIR)\"", "", "echo $(RNG) \"$(ChatDir)\"", "$(RNG)"],
            );
            let Some(chat) = Chat::with(form) else { return };
            let out = chat.run("pwd").await;
            assert_eq!(out, "[new shell]\n/");
            let form = terminal("sh", ["", "cd \"$(CHATDIR)\"", "echo $(RNG)", "$(RNG)"]);
            let chat = Chat::with(form).unwrap();
            let folder = chat.folder.display();
            assert_eq!(chat.run("pwd; cd /").await, format!("[new shell]\n{folder}"));
            assert_eq!(chat.run("pwd").await, folder.to_string());
        }

        /// Once, and what it prints is no output.
        #[tokio::test]
        async fn a_new_shell_is_initialized() {
            let initialize = "echo hello\nn=$((n + 1))".to_string();
            let form = terminal("sh", ["", "", "echo $(RNG)", "$(RNG)"]);
            let Some(chat) = Chat::with(Terminal { initialize: initialize.clone(), ..form }) else { return };
            chat.check(&[("echo $n", "[new shell]\n1"), ("echo $n; exit", "1\n[exit 0]"), ("echo $n", "[new shell]\n1")])
                .await;
            // Without a terminator, there is no telling them apart.
            let form = Terminal { initialize, ..terminal("sh", ["", "", "", ""]) };
            let chat = Chat::with(form).unwrap();
            chat.check(&[("echo $n", "hello\n1\n[exit 0]"), ("echo $n", "hello\n1\n[exit 0]")]).await;
        }

        /// The error says what the shell said, and where to change it.
        #[tokio::test]
        async fn a_shell_that_does_not_do_what_it_is_set_to_runs_nothing() {
            let form = terminal("sh", ["-c 'echo oops >&2; exit 4'", "", "echo $(RNG)", "$(RNG)"]);
            let Some(mut chat) = Chat::with(form) else { return };
            let out = chat.run("touch it").await;
            assert!(out.starts_with("ERROR: the shell was not opened"), "{out}");
            for part in ["exit code 4", "Settings > Shell", "It printed:\noops"] {
                assert!(out.contains(part), "{out}");
            }
            chat.terminal.shell = "no-such-shell".to_string();
            let out = chat.run("touch it").await;
            assert!(out.contains("was not opened") && out.contains("no-such-shell was not found"), "{out}");
            assert!(!chat.folder.join("it").exists());
        }

        #[tokio::test]
        async fn a_long_output_comes_through() {
            for (shell, command) in [
                ("bash", "for i in $(seq 200000); do echo \"line $i\"; done; echo end >&2"),
                ("pwsh", "1..20000 | ForEach-Object { \"line $_\" }; 'end'"),
            ] {
                let Some(chat) = Chat::new(shell) else { continue };
                let out = chat.run(command).await;
                assert!(out.contains("end") && out.contains("\n\nExit code: 0\n[output truncated"), "{out}");
                let long = format!("echo {}", "x".repeat(300_000));
                assert!(chat.run(&long).await.contains("Exit code: 0"));
            }
        }

        #[tokio::test]
        async fn the_user_sets_the_limits() {
            let Some(mut chat) = Chat::new("bash-file") else { return };
            chat.limits = ShellLimits { wait_seconds: 1, output_lines: 3, ..chat.limits };
            let started = std::time::Instant::now();
            let out = chat.call(json!({ "command": "sleep 5" })).await;
            assert!(out.contains("Still running after 1 seconds in shell 1.") && started.elapsed().as_secs() < 4, "{out}");
            assert!(chat.rest(true, 30).await.contains("Exit code: 130"));
            // The model may ask for another time.
            let out = chat.run_for("sleep 1.5; seq 9", 60).await;
            assert!(out.starts_with("9\n\nExit code: 0\n[output truncated"), "{out}");

            chat.limits = ShellLimits { wait_seconds: 0, output_lines: 0, output_kilobytes: 1, ..chat.limits };
            let out = chat.call(json!({ "command": "sleep 1.5; seq 9999" })).await;
            assert!(out.contains("9999\n\nExit code: 0\n[output truncated"), "{out}");
            assert!(!out.contains("9000") && out.contains("9900"), "{out}");
            chat.limits = ShellLimits { output_kilobytes: 0, ..chat.limits };
            let out = chat.call(json!({ "command": "seq 99999" })).await;
            assert!(out.starts_with("1\n2\n") && out.ends_with("99999\n\nExit code: 0"), "{}", out.len());
        }

        #[tokio::test]
        async fn a_shell_that_does_not_get_ready_is_not_waited_for() {
            let form = terminal("sh", ["-c 'echo so far; sleep 74.75'", "", "echo $(RNG)", "$(RNG)"]);
            let Some(mut chat) = Chat::with(form) else { return };
            chat.limits.start_seconds = 1;
            let started = std::time::Instant::now();
            let out = chat.run("touch it").await;
            assert!(out.starts_with("ERROR: the shell was not opened") && out.contains("so far"), "{out}");
            assert!(started.elapsed().as_secs() < 10, "{out}");
        }

        /// Output of what goes on in the background belongs to no command, and
        /// must not block it either.
        #[tokio::test]
        async fn a_background_job_does_not_hold_up_the_shell() {
            let Some(chat) = Chat::new("bash-file") else { return };
            let started = std::time::Instant::now();
            let job = "(sleep 0.3; head -c 300000 /dev/zero | tr '\\0' x; touch through; sleep 60) & echo on";
            let out = chat.run(job).await;
            assert_eq!(out, "[new shell]\non\n\nExit code: 0");
            tokio::time::sleep(Duration::from_secs(1)).await;
            assert_eq!(chat.run("ls through; kill %1").await, "through\n\nExit code: 0");
            // Even if it is there still when the shell itself ends.
            chat.run("sleep 60 & exit 0").await;
            assert!(started.elapsed() < Duration::from_secs(20));
        }

        #[tokio::test]
        async fn a_command_that_takes_too_long_goes_on_in_its_shell() {
            let Some(chat) = Chat::new("bash-file") else { return };
            chat.run("x=5").await;
            let out = chat.run_for("echo first; sleep 2; echo \"x is $x\"; x=6", 1).await;
            assert!(out.starts_with("first\n\n[Still running after 1 seconds in shell 1."), "{out}");
            // Another one waits until then.
            let next = chat.run_for("echo \"now $x\"; sleep 1", 0).await;
            assert!(next.starts_with("[Not started after 0 seconds, because shell 1 is still at"), "{next}");
            let looked = chat.rest(false, 0).await;
            assert!(looked.starts_with("[Shell 1 has been at this command for"), "{looked}");
            assert!(looked.ends_with("seconds: echo first; sleep 2; echo \"x is $x\"; x=6]\n[Next in shell 1: echo \"now $x\"; sleep 1]"), "{looked}");
            let rest = chat.rest(false, 60).await;
            assert!(rest.starts_with("x is 5\n\nExit code: 0\n\n[Shell 1 has been at this command for 0 seconds: echo \"now"), "{rest}");
            assert_eq!(chat.rest(false, 60).await, "now 6\n\nExit code: 0");
            assert_eq!(chat.rest(false, 60).await, "[Shell 1 is free.]");
            assert_eq!(chat.run("echo \"[$x]\"").await, "[6]\n\nExit code: 0");
        }

        #[tokio::test]
        async fn commands_wait_in_line() {
            let Some(chat) = Chat::new("bash-file") else { return };
            chat.run_for("sleep 79.75", 0).await;
            for n in 1..=3 {
                let waits = chat.run_for(&format!("echo {n} >> line; echo {n}"), 0).await;
                assert!(waits.contains("Not started"), "{waits}");
            }
            // Somebody takes one of them back, which is no Ctrl+C for the first.
            let ids: Vec<u64> = calls::of_shell(&chat.thread, 1).into_iter().map(|command| command.id).collect();
            assert_eq!(ids.len(), 4);
            calls::stop(&chat.thread, ids[2]);
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert!(runs("sleep 79.75"));
            let looked = chat.rest(false, 0).await;
            assert!(looked.starts_with("The command in shell 1 (echo 2 >> line; echo 2) has ended"), "{looked}");
            assert!(looked.contains("[Taken back before the shell came to it, so it was not run.]"), "{looked}");
            assert_eq!(looked.matches("[Next in shell 1: ").count(), 2, "{looked}");
            // Ctrl+C is for the one that runs, and then the next one does.
            let stopped = chat.rest(true, 30).await;
            assert!(stopped.trim_start().starts_with("Exit code: 130"), "{stopped}");
            let last = chat.run("cat line").await;
            assert_eq!(last, "1\n3\n\nExit code: 0");
            // If the shell ends before that, they are not run.
            let (first, second) = tokio::join!(chat.run("sleep 0.3; exit 4"), chat.run("echo no"));
            assert_eq!((&*first, &*second), ("[exit 4]", "ERROR: the shell ended before it came to the command. Open another one for it."));
        }

        /// For one that reacts neither to Ctrl+C nor to `exit`.
        #[tokio::test]
        async fn a_shell_can_be_ended_by_force() {
            let Some(chat) = Chat::new("bash-file") else { return };
            let kill = |shell: u64| chat.use_tool("KillShell", json!({ "shell": shell }));
            chat.run_for("trap '' INT; echo on; sleep 81.25; echo no", 0).await;
            assert!(until(|| runs("sleep 81.25")).await);
            let stopped = chat.rest(true, 1).await;
            assert!(stopped.contains("but the command still runs. KillShell ends"), "{stopped}");
            chat.run_for("exit", 0).await;
            let killed = kill(1).await;
            assert!(killed.contains("[terminated by signal]") && !killed.contains("no\n"), "{killed}");
            assert!(killed.contains("(exit) has ended") && killed.contains("the shell ended before it came to"), "{killed}");
            assert!(killed.ends_with("[Shell 1 has been killed, with everything that was started in it.]"), "{killed}");
            assert!(until(|| !runs("sleep 81.25")).await);
            assert!(kill(1).await.starts_with("ERROR: there is no shell 1"));

            // Also one that is at no command, and what goes on in the background there.
            chat.run("sleep 82.25 &").await;
            assert!(until(|| runs("sleep 82.25")).await);
            assert_eq!(kill(2).await, "[Shell 2 has been killed, with everything that was started in it.]");
            assert!(until(|| !runs("sleep 82.25")).await);
            assert_eq!(chat.use_tool("QueryShells", json!({})).await, "No shell is open. NewShell opens one.");
        }

        #[tokio::test]
        async fn the_model_opens_as_many_shells_as_the_user_allows() {
            let Some(mut chat) = Chat::new("bash-file") else { return };
            chat.limits.most_shells = 2;
            let open = || chat.use_tool("NewShell", json!({}));
            let run = |shell: u64, command: &'static str, timeout: u64| {
                chat.use_tool("RunCommand", json!({ "shell": shell, "command": command, "timeout": timeout }))
            };
            let list = || chat.use_tool("QueryShells", json!({}));
            assert_eq!(list().await, "No shell is open. NewShell opens one.");
            assert!(run(1, "true", 9).await.contains("there is no shell 1"));
            // At the same time, there are no more either.
            let (first, second, third) = tokio::join!(open(), open(), open());
            let opened = [&first, &second, &third].into_iter().filter(|text| text.ends_with(" is open.")).count();
            assert_eq!(opened, 2, "{first} {second} {third}");
            let refused = [first, second, third].into_iter().find(|text| text.starts_with("ERROR")).unwrap();
            assert!(refused.contains("as many shells as the user allows (2)"), "{refused}");
            let handles: Vec<u64> = chats()[&chat.thread].shells.keys().copied().collect();
            let [a, b] = handles[..] else { panic!("{handles:?}") };

            // Each has its own, and one does not wait for the other.
            assert_eq!(run(a, "x=1; cd /", 9).await, "\nExit code: 0");
            assert_eq!(run(b, "echo \"[$x]\"", 9).await, "[]\n\nExit code: 0");
            assert!(run(a, "sleep 78.25; echo $x", 0).await.contains(&format!("in shell {a}.")));
            assert_eq!(run(b, "x=2; echo \"$x\"", 9).await, "2\n\nExit code: 0");
            let all = list().await;
            let busy = format!("[Shell {a} has been at this command for 0 seconds: sleep 78.25; echo $x]");
            assert_eq!(all, format!("{busy}\n[Shell {b} is free.]"));
            assert!(open().await.contains(&busy));
            // Ctrl+C is for this one only.
            let out = chat.use_tool("InterruptShell", json!({ "shell": a.to_string() })).await;
            assert!(out.contains("Exit code: 130"), "{out}");
            assert!(chat.use_tool("InterruptShell", json!({})).await.starts_with("ERROR: missing required argument 'shell'"));

            // What it prints meanwhile is not lost, and does not get into the next command.
            run(b, "(sleep 0.2; echo from behind) &", 9).await;
            tokio::time::sleep(Duration::from_millis(600)).await;
            let status = |shell: u64| chat.use_tool("QueryShellStatus", json!({ "shell": shell }));
            assert_eq!(status(b).await, format!("from behind\n\n[Shell {b} is free.]"));
            assert_eq!(status(b).await, format!("[Shell {b} is free.]"));

            // Nothing but the shell itself ends it, and then there is room for another one.
            assert_eq!(run(a, "exit 5", 9).await, "[exit 5]");
            assert!(run(a, "true", 9).await.contains(&format!("there is no shell {a}, or it has ended. [Shell {b} is free.]")));
            run(b, "(sleep 0.2; kill -9 $$) &", 9).await;
            tokio::time::sleep(Duration::from_millis(600)).await;
            assert_eq!(list().await, "No shell is open. NewShell opens one.");
            let next: String = open().await;
            let next: u64 = next.trim_start_matches("Shell ").trim_end_matches(" is open.").parse().unwrap();
            assert_eq!(next, b + 1, "a handle is not used twice, and a refused one does not count");

            // One at a time: the next command has to wait, or the model stops the first.
            chat.limits.most_shells = 1;
            assert!(chat.use_tool("NewShell", json!({})).await.contains("allows (1)"));
            chat.limits.most_shells = 0;
            for _ in 0..12 {
                assert!(chat.use_tool("NewShell", json!({})).await.ends_with(" is open."));
            }
        }

        /// Commands that come together, as the calls of one answer of the model do.
        #[tokio::test]
        async fn commands_for_the_same_shell_wait_for_each_other() {
            let Some(chat) = Chat::new("bash-file") else { return };
            chat.run("x=0").await;
            let next = "x=$((x + 1)); sleep 0.2; echo $x";
            let (one, two, three) = tokio::join!(chat.run(next), chat.run(next), chat.run(next));
            let mut all = [one, two, three];
            all.sort();
            assert_eq!(all, ["1", "2", "3"].map(|n| format!("{n}\n\nExit code: 0")));
        }

        /// PowerShell only stays on Windows, see `tests/elevated_spawn.rs`.
        #[tokio::test]
        async fn the_model_can_press_ctrl_c() {
            for (shell, set, command, stopped, get) in [
                (
                    "bash",
                    "x=5; f() { sleep 75.25; echo no; }",
                    "echo on; f; echo no",
                    "\nExit code: 130",
                    "echo $x",
                ),
                (
                    "python",
                    "x = 5",
                    "import time; print('on'); time.sleep(75.25); print('no')",
                    "KeyboardInterrupt\n\nExit code: 1",
                    "print(x)",
                ),
            ] {
                let Some(chat) = Chat::new(shell) else { continue };
                chat.run(set).await;
                let out = chat.run_for(command, 1).await;
                assert!(out.starts_with("on\n\n[Still running"), "{shell}: {out}");
                let started = std::time::Instant::now();
                let out = chat.rest(true, 30).await;
                assert!(out.ends_with(stopped) && !out.contains("no\n"), "{shell}: {out}");
                assert!(started.elapsed().as_secs() < 20, "{shell}");
                assert_eq!(chat.run(get).await, "5\n\nExit code: 0", "{shell}");
            }
            assert!(!runs("sleep 75.25"));
        }

        #[tokio::test]
        async fn the_user_chooses_what_stops_a_command() {
            let Some(mut chat) = Chat::new("bash-file") else { return };
            chat.terminal.break_event = BreakEvent::CtrlBreak;
            let command = "sh -c 'trap \"echo quit; exit 4\" QUIT; echo on; while :; do sleep 0.1; done'";
            let out = chat.run_for(command, 1).await;
            assert!(out.contains("on\n\n[Still running"), "{out}");
            assert!(chat.rest(true, 30).await.ends_with("quit\n\nExit code: 4"));
            // Which shell that is, and how it is stopped, stays until its end.
            chat.terminal.break_event = BreakEvent::Keys;
            chat.terminal.break_keys = "Ctrl+C".into();
            assert!(chat.run_for(command, 1).await.contains("[Still running"));
            assert!(chat.rest(true, 30).await.ends_with("quit\n\nExit code: 4"));
            chat.run("exit").await;
            let out = chat.run("echo").await;
            assert!(out.contains("Break event has a line that is no key event: Ctrl+C. Tell the user."), "{out}");
        }

        /// As cmd does within a batch file.
        #[tokio::test]
        async fn a_shell_that_asks_on_ctrl_c_gets_the_answer() {
            let Some(mut chat) = Chat::new("bash-file") else { return };
            let prefix = chat.terminal.prefix.replace("</dev/null", "<\"$(TERMINATERESPONSE)\"");
            assert_ne!(prefix, chat.terminal.prefix);
            chat.terminal.prefix = prefix;
            chat.terminal.interrupt = "Y\n$(CHATDIR)".into();
            let ask = "trap 'read a; read b; echo \"[$a] [$b]\"; exit 3' INT";
            let out = chat.run_for(&format!("{ask}; cat; echo on; sleep 77.25; echo no"), 1).await;
            assert!(out.contains("on\n\n[Still running"), "{out}");
            let out = chat.rest(true, 30).await;
            assert_eq!(out.trim_start(), format!("[Y] [{}/]\n[exit 3]", chat.folder.display()));
        }

        /// Whether a process with this text in its command line is there.
        fn runs(text: &str) -> bool {
            let found = std::process::Command::new("pgrep").args(["-f", text]).output().unwrap();
            found.status.success()
        }

        async fn until(what: impl Fn() -> bool) -> bool {
            for _ in 0..100 {
                if what() {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            false
        }

        #[tokio::test]
        async fn stop_ends_the_command_and_those_that_wait_for_it() {
            let Some(chat) = Chat::new("bash-file") else { return };
            let stop = async {
                assert!(until(|| runs("sleep 71.25")).await);
                cancel(&chat.thread);
                proc::kill_thread(&chat.thread);
            };
            chat.run("true").await;
            let (first, second, ()) =
                tokio::join!(chat.run("sleep 71.25"), chat.run("touch second"), stop);
            assert!(first.contains("[terminated by signal]"), "{first}");
            assert!(second.contains("the shell ended before it came to the command"), "{second}");
            assert!(!chat.folder.join("second").exists());
            assert!(until(|| !runs("sleep 71.25")).await);

            // It has nothing to do with a shell that is not at a command.
            chat.run("x=5").await;
            cancel(&chat.thread);
            proc::kill_thread(&chat.thread);
            assert_eq!(chat.run("echo $x").await, "5\n\nExit code: 0");
        }

        #[tokio::test]
        async fn closing_ends_the_shell_and_what_it_is_at() {
            let Some(chat) = Chat::new("bash-file") else { return };
            chat.run("setsid sleep 72.25 >/dev/null 2>&1 &").await;
            let id: u32 = chat.run("echo $$").await.lines().next().unwrap().parse().unwrap();
            let there = || Path::new(&format!("/proc/{id}")).exists();
            assert!(there());
            close(Some(&chat.thread));
            assert!(until(|| !there()).await);
            assert!(runs("sleep 72.25"), "a program that was started for good is gone");
            let _ = std::process::Command::new("pkill").args(["-f", "sleep 72.25"]).status();

            chat.run_for("sleep 73.25", 0).await;
            chat.shell.store(0, Ordering::SeqCst);
            let end = async {
                assert!(until(|| runs("sleep 74.25")).await);
                close(Some(&chat.thread));
            };
            let (out, ()) = tokio::join!(chat.run("sleep 74.25"), end);
            assert!(out.contains("[terminated by signal]"), "{out}");
            assert!(until(|| !runs("sleep 74.25") && !runs("sleep 73.25")).await);
            assert!(chat.run("echo again").await.starts_with("[new shell]\nagain"));
        }

        #[tokio::test]
        async fn conversations_and_settings_do_not_share_a_shell() {
            let (Some(mut chat), Some(other)) = (Chat::new("bash-file"), Chat::new("bash-file")) else { return };
            chat.run("x=5").await;
            assert_eq!(other.run("echo \"[$x]\"").await, "[new shell]\n[]\n\nExit code: 0");
            assert_eq!(chat.run("echo \"[$x]\"").await, "[5]\n\nExit code: 0");
            // Those that are open stay as they are.
            chat.terminal.initialize.push_str("\nx=7");
            assert_eq!(chat.run("echo \"[$x]\"").await, "[5]\n\nExit code: 0");
            chat.run("exit").await;
            assert_eq!(chat.run("echo \"[$x]\"").await, "[new shell]\n[7]\n\nExit code: 0");
        }

        #[tokio::test]
        async fn it_stays_in_the_sandbox_too() {
            if !super::super::super::jail::backend().enforces() {
                return;
            }
            for (shell, set, get) in [
                ("bash", "x=5; echo hi > \"$TMPDIR/f\"", "echo $x; cat \"$TMPDIR/f\"; touch /usr/no"),
                ("pwsh", "$x = 5; 'hi' > $env:TMPDIR/f", "$x; gc $env:TMPDIR/f; ni /usr/no -ea Stop"),
                ("python", "x = 5", "print(x, 'hi', sep='\\n'); open('/usr/no', 'w')"),
            ] {
                let Some(mut chat) = Chat::new(shell) else { continue };
                chat.sandbox = true;
                assert_eq!(chat.run(set).await, "[new shell]\n\nExit code: 0", "{shell}");
                let out = chat.run(get).await;
                assert!(out.starts_with("5\nhi\n") && out.contains("Exit code: 1"), "{shell}: {out}");
            }
        }
    }
}
