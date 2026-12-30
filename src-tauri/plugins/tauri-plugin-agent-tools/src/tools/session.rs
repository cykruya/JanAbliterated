//! The shell each conversation keeps.
//!
//! The `shell` tool of the desktop's chats does not start a shell for every
//! command, but writes the commands to one that stays, as a terminal does. So the
//! folder and the variables a command sets are there for the next one, without
//! anybody saving and restoring them.
//!
//! A shell stays until the conversation is over, its switch is turned off or the
//! settings of the shell change ([`close`]). It may also end itself, with `exit`,
//! or with a command the user stops; the next command then starts another. While
//! a command goes on after the model has stopped waiting for it, the next one gets a
//! new shell, and the old one ends with its command. If there is none in the meantime,
//! the shell stays.
//!
//! What Jan has to do to run a command in it, and to tell where its output ends, is
//! what the user has set, see [`Terminal`].

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot, OwnedMutexGuard};
use tokio::time::Instant;

use super::elevated::{self, Elevation};
use super::calls;
use super::handlers::{Ending, Output};
use super::proc::{self, Interrupt, Kill, Listed, Process, ShellConfig};
use super::terminal::{self, Terminal};
use crate::notes::note;

/// Where the shell of a conversation is, if it has one. Commands of the same
/// conversation wait here for each other.
type Place = tokio::sync::Mutex<Option<Shell>>;

/// By conversation. A place that is no longer in here has been closed, even if a
/// command still waits at it.
fn places() -> &'static Mutex<HashMap<String, Arc<Place>>> {
    static PLACES: OnceLock<Mutex<HashMap<String, Arc<Place>>>> = OnceLock::new();
    PLACES.get_or_init(Default::default)
}

const TAKEN_BACK: &str = "ERROR: the shell of this conversation was stopped or turned off before the \
                          command ran, so it was not run.";

/// End the shell of one conversation, or of all of them, together with the command
/// that runs in it. Programs that earlier commands have started go on, as they do
/// when a terminal is closed. Rights the user gave are taken back.
pub fn close(thread: Option<&str>) {
    let closed: Vec<_> = {
        let mut places = places().lock().unwrap();
        match thread {
            Some(thread) => places.remove_entry(thread).into_iter().collect(),
            None => places.drain().collect(),
        }
    };
    for (thread, place) in &closed {
        if let Some(shell) = place.try_lock().ok().and_then(|mut shell| shell.take()) {
            shell.end();
        }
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

/// The user pressed Stop: a command that still waits, be it for the one before it
/// or for the answer to a UAC prompt, must not run. [`proc::kill_thread`] ends the
/// ones that run. A shell without a command stays.
pub fn cancel(thread: &str) {
    let mut places = places().lock().unwrap();
    if places.get(thread).is_some_and(|place| place.try_lock().is_err()) {
        places.remove(thread);
    }
}

/// Tells the model that nothing of what earlier commands have set is there. In
/// front of the first output of a shell.
fn new_shell_note() -> String {
    match note("newShell", &[]) {
        note if note.is_empty() => note,
        note => note + "\n",
    }
}

/// What a command needs its shell to be.
#[derive(Clone, PartialEq, Eq)]
pub(super) struct Wanted {
    pub terminal: Terminal,
    /// Its program, already in the wrapper of the sandbox, if there is one.
    pub shell: ShellConfig,
    pub elevation: Option<Elevation>,
    /// The folder of the chat.
    pub cwd: PathBuf,
    /// For temporary files.
    pub folder: PathBuf,
    /// Where the shell finds that, if not at the same path.
    pub folder_there: Option<PathBuf>,
}

/// A command that runs.
pub(super) struct Running {
    pub pid: u32,
    /// Presses Ctrl+C.
    pub interrupt: Interrupt,
    /// What the model gets to read, once the command has ended.
    pub result: oneshot::Receiver<String>,
}

/// The turn of one command at the shell of its conversation.
pub(super) struct Turn {
    thread: String,
    place: Arc<Place>,
    shell: OwnedMutexGuard<Option<Shell>>,
}

impl Turn {
    pub async fn new(thread: &str) -> Result<Turn, String> {
        let place = places().lock().unwrap().entry(thread.to_string()).or_default().clone();
        let shell = place.clone().lock_owned().await;
        let turn = Turn { thread: thread.to_string(), place, shell };
        turn.wanted().then_some(turn).ok_or_else(|| TAKEN_BACK.to_string())
    }

    /// Whether nobody has pressed Stop or closed the shell since.
    fn wanted(&self) -> bool {
        let places = places().lock().unwrap();
        places.get(&self.thread).is_some_and(|now| Arc::ptr_eq(now, &self.place))
    }

    /// Run `command` in the conversation's shell, and start that if need be, which may
    /// take no longer than `start`.
    pub async fn run(
        &mut self,
        wanted: Wanted,
        start: Option<Duration>,
        env: Vec<(std::ffi::OsString, std::ffi::OsString)>,
        command: &str,
        output: Output,
    ) -> Result<Running, String> {
        if let Some(old) = self.shell.take() {
            match (old.busy(), old.wanted == wanted && old.runs()) {
                // Without this, it ends once it is done.
                (true, _) => {}
                (false, true) => *self.shell = Some(old),
                (false, false) => old.end(),
            }
        }
        let (done, result) = oneshot::channel();
        let answer = self.shell.as_ref().map(|shell| shell.answer.clone()).unwrap_or_default();
        let new_shell = self.shell.is_none() && wanted.terminal.stays();
        let (pid, kill, interrupt, once) = match self.shell.as_ref() {
            Some(shell) => (shell.pid, shell.kill.clone(), shell.interrupt.clone(), None),
            None => {
                let process = self.start(&wanted, start, env).await?;
                let (pid, kill) = (process.pid, process.kill.clone());
                let interrupt = process.interrupt.clone();
                if new_shell {
                    output.lock().unwrap().head = new_shell_note();
                    *self.shell = Some(Shell::new(wanted.clone(), process, start, answer.clone()));
                    (pid, kill, interrupt, None)
                } else {
                    (pid, kill, interrupt, Some(process))
                }
            }
        };
        // From here on, Stop finds it.
        let listed = Listed::new(Some(&self.thread), pid, command, Some(kill.clone()));
        if !self.wanted() {
            kill(true);
            return Err(TAKEN_BACK.to_string());
        }
        match (once, self.shell.as_ref()) {
            (Some(process), _) => {
                let text = Text::new(&wanted, true, Some(command));
                *answer.lock().unwrap() = text.as_ref().ok().and_then(Text::answer);
                tokio::spawn(async move {
                    let said = match text {
                        Ok(text) => run_once(process, &text.lines, output).await,
                        Err(e) => failed(e),
                    };
                    drop(listed);
                    done.send(said)
                });
            }
            // If the shell is gone, `done` is dropped, which says so.
            (None, shell) => {
                let job = Job { command: command.to_string(), output, done, listed };
                let _ = shell.map(|shell| shell.give(job));
            }
        }
        Ok(Running { pid, interrupt: stopper(interrupt, answer), result })
    }

    async fn start(
        &self,
        wanted: &Wanted,
        limit: Option<Duration>,
        env: Vec<(std::ffi::OsString, std::ffi::OsString)>,
    ) -> Result<Process, String> {
        let process = match &wanted.elevation {
            Some(elevation) => {
                let start = elevated::Start { shell: &wanted.shell, cwd: &wanted.cwd, env, limit };
                elevated::start(start, elevation, &self.thread, &|| self.wanted()).await
            }
            None => proc::open(&wanted.shell, &wanted.cwd, env).map_err(|e| e.to_string()),
        };
        process.map_err(failed)
    }
}

fn failed(e: impl std::fmt::Display) -> String {
    format!("ERROR: failed to run command: {e}")
}

/// Run a program that takes one command and ends with it.
pub(super) async fn run_once(mut process: Process, input: &str, output: Output) -> String {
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
    /// The lines with the terminator in them, unless there is nothing else.
    shown: Vec<String>,
    files: Vec<PathBuf>,
    empty_file: Option<PathBuf>,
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
            shown: [&frame.prefix, &frame.postfix]
                .into_iter()
                .flat_map(|text| text.lines().map(str::trim))
                .filter(|line| line.contains(&frame.terminator) && *line != frame.terminator)
                .map(str::to_string)
                .collect(),
            terminator: frame.terminator,
            files: Vec::new(),
            empty_file: None,
            interrupt: frame.line_end.of(&frame.interrupt),
        };
        if frame.write_to_file {
            let name = terminal::command_file(&number) + &frame.command_ext;
            text.add_file(&wanted.folder, name, &frame.line_end.of(command.unwrap_or_default()))?;
        }
        if wanted.terminal.wants_empty_file() {
            text.add_file(&wanted.folder, terminal::empty_file(&number), "")?;
            text.empty_file = text.files.last().cloned();
        }
        Ok(text)
    }

    fn answer(&self) -> Option<(PathBuf, String)> {
        let file = self.empty_file.clone().filter(|_| !self.interrupt.is_empty())?;
        Some((file, self.interrupt.clone()))
    }

    fn add_file(&mut self, folder: &Path, name: String, text: &str) -> std::io::Result<()> {
        let path = folder.join(name);
        let mut file = super::spill::open_excl(&path)?;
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

/// The empty file of the command that runs, and what to write to it on Ctrl+C, if there is
/// anything.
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

/// A shell that stays. Without this, it still finishes the command it is at.
struct Shell {
    wanted: Wanted,
    pid: u32,
    kill: Kill,
    interrupt: Interrupt,
    answer: Answer,
    jobs: mpsc::UnboundedSender<Job>,
    /// Whether it is at a command.
    busy: Arc<AtomicBool>,
}

struct Job {
    command: String,
    output: Output,
    done: oneshot::Sender<String>,
    listed: Listed,
}

impl Shell {
    fn new(wanted: Wanted, process: Process, start: Option<Duration>, answer: Answer) -> Shell {
        let (jobs, queue) = mpsc::unbounded_channel();
        let (pid, kill) = (process.pid, process.kill.clone());
        let interrupt = process.interrupt.clone();
        let busy = Arc::new(AtomicBool::new(false));
        let talk = Talk::new(process, wanted.clone(), answer.clone());
        tokio::spawn(attend(talk, start, queue, busy.clone()));
        Shell { wanted, pid, kill, interrupt, answer, jobs, busy }
    }

    fn give(&self, job: Job) {
        self.busy.store(true, Ordering::SeqCst);
        let _ = self.jobs.send(job);
    }

    fn busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    fn runs(&self) -> bool {
        !self.jobs.is_closed()
    }

    /// End it now, but not what it has started. Not left to [`attend`], which may
    /// not get to it before Jan itself has ended.
    fn end(self) {
        if self.runs() {
            (self.kill)(false);
        }
    }
}

/// How long the rest of the output may take after the shell itself has ended.
const GRACE: Duration = Duration::from_secs(1);
/// How long to wait for what may come after the terminator, such as a prompt, so that it
/// is not taken for output of the next command.
const PAUSE: Duration = Duration::from_millis(200);

/// Hand the shell its commands, until it ends or nobody has any more for it, which
/// ends it.
async fn attend(
    mut talk: Talk,
    start: Option<Duration>,
    mut jobs: mpsc::UnboundedReceiver<Job>,
    busy: Arc<AtomicBool>,
) {
    while let Some(Job { command, output, done, listed }) = talk.next(&mut jobs).await {
        let (text, stays) = talk.run(&command, start, &output).await;
        // Whoever hears that the command has ended may give it the next one at once.
        if !stays {
            jobs.close();
        }
        drop(listed);
        busy.store(false, Ordering::SeqCst);
        let _ = done.send(text);
        if !stays {
            return;
        }
    }
}

/// A shell and what is known about it.
struct Talk {
    process: Process,
    wanted: Wanted,
    /// Whether there may be more to read.
    open: bool,
    /// Whether it has shown that it works.
    ready: bool,
    /// Whether it shows what it reads. Assumed until it is known.
    echoes: bool,
    answer: Answer,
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
    fn new(process: Process, wanted: Wanted, answer: Answer) -> Talk {
        Talk { process, wanted, open: true, ready: false, echoes: true, answer }
    }

    /// The next command. Until there is one, what still runs in the background may go
    /// on writing.
    async fn next(&mut self, jobs: &mut mpsc::UnboundedReceiver<Job>) -> Option<Job> {
        let mut buffer = [0u8; 8192];
        loop {
            tokio::select! {
                job = jobs.recv() => return job,
                _ = &mut self.process.exit => return None,
                n = self.process.output.read(&mut buffer), if self.open => {
                    self.open = matches!(n, Ok(1..));
                }
            }
        }
    }

    /// Run a command. Gives what there is to say about it, and whether the shell stays.
    async fn run(&mut self, command: &str, start: Option<Duration>, output: &Output) -> (String, bool) {
        if !self.ready {
            if let Err(e) = self.start(start).await {
                (self.process.kill)(true);
                return (e, false);
            }
        }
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
            Said::All => {
                self.ready = true;
                return Ok(());
            }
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
        Err(format!(
            "ERROR: the command was not run, because the shell {what}. How it is started and \
             talked to is set in Settings > Shell. Tell the user. {printed}"
        ))
    }

    /// Give the shell something to read, and read what it prints in return.
    async fn say(
        &mut self,
        text: &Text,
        timeout: Option<Duration>,
        output: &mut (dyn FnMut(&[u8]) + Send),
    ) -> Said {
        let mut buffer = [0u8; 8192];
        let mut search = Search::new(text, self.echoes);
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
        while !(written && search.over) && (self.open || ended.is_none()) {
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
                deadline = Some(Instant::now() + if search.found { PAUSE } else { GRACE });
            }
        }
        search.finish(output);
        self.echoes = search.echoed || (self.echoes && self.ready);
        match (search.found, ended) {
            (true, None) if written => Said::All,
            (_, None) if self.open => Said::TooLate,
            (_, code) => Said::Ended(code.flatten()),
        }
    }
}

/// Finds the end of the output in what the shell writes.
struct Search<'a> {
    text: &'a Text,
    /// Do not pass on a line before it is known whether it is one the shell has read.
    echoes: bool,
    /// Read, but not passed on yet.
    held: Vec<u8>,
    /// Whether the terminator was there.
    found: bool,
    /// Whether that was the shell showing what it had read.
    echoed: bool,
    /// Whether nothing more is to come. Not every shell lets one know.
    over: bool,
}

impl<'a> Search<'a> {
    /// No more than this much of a line is waited for.
    const MAX_LINE: usize = 4096;

    fn new(text: &'a Text, echoes: bool) -> Self {
        Search { text, echoes, held: Vec::new(), found: false, echoed: false, over: false }
    }

    fn read(&mut self, bytes: &[u8], output: &mut dyn FnMut(&[u8])) {
        self.held.extend_from_slice(bytes);
        let terminator = self.text.terminator.as_bytes();
        if !self.found {
            let Some(at) = find(&self.held, terminator) else {
                // What could be the beginning of it.
                let begun = (1..terminator.len().min(self.held.len() + 1))
                    .rev()
                    .find(|&n| self.held.ends_with(&terminator[..n]))
                    .unwrap_or(0);
                let mut end = self.held.len() - begun;
                if self.echoes {
                    end = line_start(&self.held, end).max(end.saturating_sub(Self::MAX_LINE));
                }
                output(&self.held[..end]);
                self.held.drain(..end);
                return;
            };
            self.found = true;
            // The command has ended, too, if the shell shows that it reads what comes
            // after it.
            let start = line_start(&self.held, at);
            let shown = &self.text.shown;
            let echo = |line: &String| {
                find(line.as_bytes(), terminator)
                    .is_some_and(|n| self.held[start..at].ends_with(&line.as_bytes()[..n]) && n > 0)
            };
            self.echoed = shown.iter().any(echo);
            output(&self.held[..if self.echoed { start } else { at }]);
            self.held.drain(..at + terminator.len());
        }
        // One that shows what it reads has yet to print it, and then a prompt.
        self.over = !self.echoes && !self.echoed && self.held.contains(&b'\n');
    }

    /// There is no more to come.
    fn finish(&mut self, output: &mut dyn FnMut(&[u8])) {
        if !self.found {
            output(&std::mem::take(&mut self.held));
        }
    }
}

/// Where the line begins that `at` is in.
fn line_start(text: &[u8], at: usize) -> usize {
    text[..at].iter().rposition(|&b| b == b'\n').map_or(0, |end| end + 1)
}

fn find(text: &[u8], what: &[u8]) -> Option<usize> {
    text.windows(what.len()).position(|part| part == what)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(terminator: &str, shown: &str) -> Text {
        let shown = shown.lines().map(str::to_string).collect();
        Text {
            lines: String::new(),
            terminator: terminator.into(),
            shown,
            files: Vec::new(),
            empty_file: None,
            interrupt: String::new(),
        }
    }

    /// What is taken for output of `chunks`, whether the terminator was found, and whether
    /// nothing else is waited for.
    fn read(text: &Text, echoes: bool, chunks: &[&[u8]]) -> (String, bool, bool) {
        let mut output = Vec::new();
        let mut search = Search::new(text, echoes);
        for chunk in chunks {
            search.read(chunk, &mut |bytes| output.extend_from_slice(bytes));
        }
        search.finish(&mut |bytes| output.extend_from_slice(bytes));
        (String::from_utf8(output).unwrap(), search.found, search.over)
    }

    /// Checks it for `printed` in one piece, cut in two anywhere, and byte by byte.
    fn check(text: &Text, echoes: bool, printed: &str, expected: (&str, bool, bool)) {
        let expected = (expected.0.to_string(), expected.1, expected.2);
        let bytes = printed.as_bytes();
        assert_eq!(read(text, echoes, &[bytes]), expected);
        for cut in 0..bytes.len() {
            let chunks = [&bytes[..cut], &bytes[cut..]];
            assert_eq!(read(text, echoes, &chunks), expected, "cut at {cut}");
        }
        assert_eq!(read(text, echoes, &bytes.chunks(1).collect::<Vec<_>>()), expected);
    }

    #[test]
    fn the_output_ends_at_the_terminator_wherever_it_is_cut() {
        let text = text("123", "");
        check(&text, false, "12 中 1 12\n123\r\nlate", ("12 中 1 12\n", true, true));
        check(&text, false, "no line end123 x\n", ("no line end", true, true));
        check(&text, false, "x\n123", ("x\n", true, false));
        check(&text, false, "x\n12", ("x\n12", false, false));
    }

    /// As cmd does without `/Q`.
    #[test]
    fn a_shell_may_show_what_it_reads() {
        let text = text("123", "echo 123");
        let printed = "dir\r\n a b\r\n\r\nC:\\x>echo 123\r\n";
        let output = "dir\r\n a b\r\n\r\n";
        check(&text, true, printed, (output, true, false));
        check(&text, true, &format!("{printed}123\r\n\r\nC:\\x>"), (output, true, false));
        // `set -x` in bash puts it in other words.
        check(&text, false, "+ ls\na\n+ echo '123'\n123\n", ("+ ls\na\n+ echo '", true, true));
    }

    #[test]
    fn a_long_line_is_not_held_back_for_ever() {
        let text = text("123", "echo 123");
        let mut shown = 0;
        let mut search = Search::new(&text, true);
        for _ in 0..100 {
            search.read(&[b'x'; 1000], &mut |bytes| shown += bytes.len());
        }
        assert!(shown > 90_000, "{shown}");
    }

    fn wanted(terminal: Terminal, folder: &Path) -> Wanted {
        Wanted {
            terminal,
            shell: ShellConfig::new("cmd.exe".into()),
            elevation: None,
            cwd: folder.to_path_buf(),
            folder: folder.to_path_buf(),
            folder_there: None,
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
        use crate::tools::{handlers::execute_builtin, lookup, ShellLimits, ToolContext};
        use serde_json::json;

        /// A conversation of its own for each test.
        struct Chat {
            thread: String,
            folder: PathBuf,
            terminal: Terminal,
            sandbox: bool,
            limits: ShellLimits,
        }

        impl Chat {
            /// With one of the presets, or `None` if this computer does not have the
            /// shell.
            fn new(preset: &str) -> Option<Chat> {
                let mut terminal = terminal::preset(preset).unwrap();
                terminal.shell = match preset.trim_end_matches("-file") {
                    "bash" => {
                        terminal = Terminal::bash(preset, "bash");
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
                Some(Chat { thread, folder, terminal, sandbox: false, limits: ShellLimits::default() })
            }

            async fn run_for(&self, command: &str, timeout: u64) -> String {
                self.call(json!({ "command": command, "timeout": timeout })).await
            }

            async fn call(&self, args: serde_json::Value) -> String {
                self.use_tool("shell", args).await
            }

            async fn running_call(&self, action: &str, timeout: u64) -> String {
                let args = json!({ "action": action, "timeout": timeout });
                self.use_tool("running_call", args).await
            }

            async fn use_tool(&self, tool: &str, args: serde_json::Value) -> String {
                // Otherwise .NET reserves a file larger than a shell on Linux may write.
                let env = [("DOTNET_EnableWriteXorExecute".to_string(), "0".to_string())];
                let ctx = ToolContext::new(&self.folder, &self.folder, &[])
                    .with_env_set(&env)
                    .with_sandbox(self.sandbox)
                    .with_scratch_root(&self.folder)
                    .with_thread_id(Some(&self.thread))
                    .with_limits(self.limits)
                    .with_terminal(Some(self.terminal.clone()));
                execute_builtin(lookup(tool).unwrap(), &args, &ctx).await.0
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
            let traced = chat.run("set -x; true").await;
            assert!(traced.contains("++ true\n") && traced.ends_with("\nExit code: 0"), "{traced}");
            let traced = chat.run("set +x").await;
            assert!(traced.ends_with("\nExit code: 0"), "{traced}");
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
                let out = chat.running_call("stop", 30).await;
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

        /// One that greets, prompts and shows what it reads, as cmd does.
        #[tokio::test]
        async fn a_greeting_and_a_prompt_are_no_output() {
            let shell = "print 'Hello'; $| = 1; while (print(\"\\n$n> \"), defined($_ = <STDIN>)) \
                         { print; ++$n; exit $1 if /^exit (.*)/; print $1, qq(\\n) if /^echo (.*)/ }";
            let form = terminal("perl", [&format!("-e '{shell}'"), "", "echo $(RNG)", "$(RNG)"]);
            let Some(chat) = Chat::with(form) else { return };
            chat.check(&[
                ("echo a", "[new shell]\necho a\na"),
                ("echo b\nnothing", "echo b\nb\n\n4> nothing"),
                ("exit 3", "exit 3\n[exit 3]"),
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
            assert!(out.starts_with("ERROR: the command was not run"), "{out}");
            for part in ["exit code 4", "Settings > Shell", "It printed:\noops"] {
                assert!(out.contains(part), "{out}");
            }
            chat.terminal.shell = "no-such-shell".to_string();
            let out = chat.run("touch it").await;
            assert!(out.contains("was not run") && out.contains("no-such-shell was not found"), "{out}");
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
            assert!(out.contains("Still running after 1 seconds,") && started.elapsed().as_secs() < 4, "{out}");
            // The model may ask for another time.
            let out = chat.run_for("sleep 1.5; seq 9", 60).await;
            assert!(out.starts_with("[new shell]\n9\n\nExit code: 0\n[output truncated"), "{out}");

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
            assert!(out.starts_with("ERROR: the command was not run") && out.contains("so far"), "{out}");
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
            assert!(out.starts_with("first\n\n[Still running after 1 seconds, as call "), "{out}");
            let rest = chat.running_call("wait", 60).await;
            assert_eq!(rest, "x is 5\n\nExit code: 0");
            // Nothing else was run meanwhile, so it is the same shell.
            assert_eq!(chat.run("echo \"[$x]\"").await, "[6]\n\nExit code: 0");

            chat.run_for("sleep 1; echo \"x is $x\"", 0).await;
            assert_eq!(chat.run("echo \"[$x]\"").await, "[new shell]\n[]\n\nExit code: 0");
            assert_eq!(chat.running_call("wait", 60).await, "x is 6\n\nExit code: 0");
            assert!(chat.running_call("wait", 60).await.contains("No call is running"));
            assert_eq!(chat.run("echo \"[$x]\"").await, "[]\n\nExit code: 0");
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
                let out = chat.running_call("stop", 30).await;
                assert!(out.ends_with(stopped) && !out.contains("no\n"), "{shell}: {out}");
                assert!(started.elapsed().as_secs() < 20, "{shell}");
                assert_eq!(chat.run(get).await, "5\n\nExit code: 0", "{shell}");
            }
            assert!(!runs("sleep 75.25"));
        }

        /// As cmd does within a batch file.
        #[tokio::test]
        async fn a_shell_that_asks_on_ctrl_c_gets_the_answer() {
            let Some(mut chat) = Chat::new("bash-file") else { return };
            let prefix = chat.terminal.prefix.replace("</dev/null", "<\"$(EMPTYFILE)\"");
            assert_ne!(prefix, chat.terminal.prefix);
            chat.terminal.prefix = prefix;
            chat.terminal.interrupt = "Y\n$(CHATDIR)".into();
            let ask = "trap 'read a; read b; echo \"[$a] [$b]\"; exit 3' INT";
            let out = chat.run_for(&format!("{ask}; cat; echo on; sleep 77.25; echo no"), 1).await;
            assert!(out.contains("on\n\n[Still running"), "{out}");
            let out = chat.running_call("stop", 30).await;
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
            let (first, second, ()) =
                tokio::join!(chat.run("sleep 71.25"), chat.run("touch second"), stop);
            assert!(first.contains("[terminated by signal]"), "{first}");
            assert!(second.contains("was not run"), "{second}");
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
            chat.terminal.prefix.insert_str(0, "true\n");
            assert_eq!(chat.run("echo \"[$x]\"").await, "[new shell]\n[]\n\nExit code: 0");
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
