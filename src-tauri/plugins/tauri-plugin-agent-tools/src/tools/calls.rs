//! Calls that take longer than the model waits for them.
//!
//! Neither a command nor a tool of an MCP server is ended because the model no longer
//! waits. It goes on, and the model gets what there is to say so far. The rest it gets
//! once the call has ended, as a [`Report`], unless it is waiting for the call again by
//! then or has stopped it, with [`super::RUNNING_CALL_TOOL`]. Nothing is told twice.

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use tokio::sync::{oneshot, Notify};

use super::ImageContentPart;
use crate::notes::{note, with_note};

/// What has come of a call.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Outcome {
    pub text: String,
    pub images: Vec<ImageContentPart>,
    pub failed: bool,
}

pub type SoFar = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = String> + Send>> + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Of the shell. It ends with that, or with [`super::proc::kill_thread`].
    Command,
    /// Of an MCP server, which has to be told to stop.
    Tool,
}

/// A call that has just begun.
pub struct Call {
    pub kind: Kind,
    /// The command, or the name of the tool.
    pub what: String,
    /// For a command.
    pub shell: Option<InShell>,
    /// How long the model waits if it does not say, or `None` for as long as it takes.
    pub wait: Option<Duration>,
    /// Gives what there is to tell since this was last asked for. It is not in the
    /// result then.
    pub so_far: SoFar,
    /// Asks it to end, which then comes with a result.
    pub stop: Arc<dyn Fn() + Send + Sync>,
    pub result: oneshot::Receiver<Outcome>,
    pub tell: Tell,
}

/// The shell a command is for. It waits there for those before it.
#[derive(Debug, Clone)]
pub struct InShell {
    pub handle: u64,
    /// Since when the shell is at it.
    pub begun: Arc<OnceLock<Instant>>,
}

/// Who is told that a call has ended without the model waiting for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tell {
    /// Nobody, so that the model has to fetch the result.
    Nobody,
    /// Whoever called [`on_ended`], who then has to take the [`reports`].
    App,
}

struct Entry {
    kind: Kind,
    what: String,
    shell: Option<InShell>,
    wait: Option<Duration>,
    started: Instant,
    so_far: SoFar,
    stop: Arc<dyn Fn() + Send + Sync>,
    tell: Tell,
    ended: Arc<Notify>,
    outcome: Option<Outcome>,
    seconds: u64,
    /// How many wait for it right now.
    waiting: usize,
    /// Whether the model knows that it has ended, but has yet to fetch the images.
    told: bool,
    /// Whether the model has got an answer before it has ended.
    late: bool,
}

impl Entry {
    /// How long it has been running. A command that waits for others has not yet begun.
    fn elapsed(&self) -> u64 {
        let begun = self.shell.as_ref().and_then(|shell| shell.begun.get());
        begun.unwrap_or(&self.started).elapsed().as_secs()
    }
}

/// By conversation and number.
type Calls = HashMap<String, BTreeMap<u64, Entry>>;

fn calls() -> MutexGuard<'static, Calls> {
    static CALLS: OnceLock<Mutex<Calls>> = OnceLock::new();
    CALLS.get_or_init(Default::default).lock().unwrap()
}

type OnEnded = Box<dyn Fn(&str) + Send + Sync>;
static ON_ENDED: OnceLock<OnEnded> = OnceLock::new();

/// Have `ring` called with the conversation whenever [`reports`] has something new.
pub fn on_ended(ring: impl Fn(&str) + Send + Sync + 'static) {
    let _ = ON_ENDED.set(Box::new(ring));
}

/// What a call has said by the time the model has waited long enough.
#[derive(Debug, PartialEq)]
pub enum Waited {
    Ended(Outcome),
    /// What there is so far, together with what the model has to know.
    StillRunning(String),
}

impl Waited {
    pub fn outcome(self) -> Outcome {
        match self {
            Waited::Ended(outcome) => outcome,
            Waited::StillRunning(text) => Outcome { text, ..Default::default() },
        }
    }
}

/// Two may have waited for it.
const GONE: &str = "ERROR: you already have the result of this call.";

/// Wait for a call for `limit`, or as long as it takes. If this is dropped before it has an
/// answer, nobody wants one, and a tool is stopped.
pub async fn attend(thread: Option<&str>, call: Call, limit: Option<Duration>) -> Waited {
    let thread = thread.unwrap_or_default().to_string();
    let reported = call.tell == Tell::App && ON_ENDED.get().is_some() && !thread.is_empty();
    let shell = call.shell.clone();
    let (id, _waiting) = begin(&thread, call);
    let mut unanswered = Unanswered(Some((&thread, id)));
    let waited = wait_for(&thread, id, limit).await;
    unanswered.0 = None;
    match waited {
        None => Waited::Ended(Outcome { text: GONE.into(), images: Vec::new(), failed: true }),
        Some(Waited::StillRunning(so_far)) => {
            if let Some(entry) = entry(&mut calls(), &thread, id) {
                entry.late = true;
            }
            Waited::StillRunning(still_running(&so_far, limit, id, shell, reported))
        }
        Some(ended) => ended,
    }
}

struct Unanswered<'a>(Option<(&'a str, u64)>);

impl Drop for Unanswered<'_> {
    fn drop(&mut self) {
        let Some((thread, id)) = self.0 else { return };
        let gone = remove(&mut calls(), thread, id);
        if let Some(entry) = gone.filter(|e| e.kind == Kind::Tool && e.outcome.is_none()) {
            (entry.stop)();
        }
    }
}

fn begin(thread: &str, call: Call) -> (u64, Waiting) {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let new = Entry {
        kind: call.kind,
        what: call.what,
        shell: call.shell,
        wait: call.wait,
        started: Instant::now(),
        so_far: call.so_far,
        stop: call.stop,
        tell: call.tell,
        ended: Default::default(),
        outcome: None,
        seconds: 0,
        waiting: 1,
        told: false,
        late: false,
    };
    calls().entry(thread.to_string()).or_default().insert(id, new);
    let (thread, result) = (thread.to_string(), call.result);
    let waiting = Waiting { thread: thread.clone(), id };
    tokio::spawn(async move {
        let outcome = result.await.unwrap_or_else(|_| Outcome {
            text: "ERROR: it ended without a result.".to_string(),
            failed: true,
            ..Default::default()
        });
        {
            let mut calls = calls();
            let Some(entry) = entry(&mut calls, &thread, id) else { return };
            entry.seconds = entry.elapsed();
            entry.outcome = Some(outcome);
            entry.ended.notify_waiters();
        }
        ring(&thread, id);
    });
    (id, waiting)
}

fn entry<'a>(calls: &'a mut Calls, thread: &str, id: u64) -> Option<&'a mut Entry> {
    calls.get_mut(thread)?.get_mut(&id)
}

fn remove(calls: &mut Calls, thread: &str, id: u64) -> Option<Entry> {
    let entries = calls.get_mut(thread)?;
    let entry = entries.remove(&id);
    if entries.is_empty() {
        calls.remove(thread);
    }
    entry
}

/// Say that a call has ended, unless somebody waits for it, who then knows.
fn ring(thread: &str, id: u64) {
    let news = entry(&mut calls(), thread, id).is_some_and(|entry| {
        entry.outcome.is_some() && entry.waiting == 0 && !entry.told && entry.tell == Tell::App
    });
    if let Some(ring) = ON_ENDED.get().filter(|_| news) {
        ring(thread)
    }
}

/// Somebody waits for a call, as long as this is there.
struct Waiting {
    thread: String,
    id: u64,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        if let Some(entry) = entry(&mut calls(), &self.thread, self.id) {
            entry.waiting -= 1;
        }
        ring(&self.thread, self.id);
    }
}

/// `None` if there is no such call, or no longer.
async fn wait_for(thread: &str, id: u64, limit: Option<Duration>) -> Option<Waited> {
    let deadline = limit.map(|limit| tokio::time::Instant::now() + limit);
    let mut so_far: Option<String> = None;
    loop {
        let (ended, ask) = {
            let mut calls = calls();
            let entry = entry(&mut calls, thread, id)?;
            if entry.outcome.is_some() {
                let entry = remove(&mut calls, thread, id)?;
                let mut outcome = entry.outcome?;
                if let Some(before) = so_far.filter(|text| !text.is_empty()) {
                    outcome.text = format!("{before}\n{}", outcome.text);
                }
                return Some(Waited::Ended(outcome));
            }
            // Registered while the call cannot end, so that its end is not missed.
            (entry.ended.clone().notified_owned(), entry.so_far.clone())
        };
        if let Some(so_far) = so_far {
            return Some(Waited::StillRunning(so_far));
        }
        match deadline {
            None => ended.await,
            Some(deadline) => {
                if tokio::time::timeout_at(deadline, ended).await.is_err() {
                    // It may end while it is asked, hence another look at it.
                    so_far = Some(ask().await);
                }
            }
        }
    }
}

fn still_running(
    so_far: &str,
    limit: Option<Duration>,
    id: u64,
    shell: Option<InShell>,
    reported: bool,
) -> String {
    let waited = limit.unwrap_or_default().as_secs();
    let which = match &shell {
        Some(shell) if shell.begun.get().is_none() => "commandWaits",
        Some(_) if reported => "commandRuns",
        Some(_) => "commandRunsUnreported",
        None if reported => "stillRunning",
        None => "stillRunningUnreported",
    };
    let number = shell.map_or(id, |shell| shell.handle);
    with_note(so_far.trim_end(), "\n\n", &note(which, &[waited.into(), number.into()]))
}

/// A command the model has yet to hear the end of.
pub struct Command {
    pub id: u64,
    pub what: String,
    pub seconds: u64,
    pub has_begun: bool,
    pub has_ended: bool,
}

/// Those of one shell: first those that have ended, and then in the order in which they run.
pub fn of_shell(thread: &str, shell: u64) -> Vec<Command> {
    let is_there = |entry: &Entry| entry.shell.as_ref().is_some_and(|of| of.handle == shell) && !entry.told;
    let mut commands: Vec<Command> = calls()
        .get(thread)
        .into_iter()
        .flatten()
        .filter(|(_, entry)| is_there(entry))
        .map(|(id, entry)| Command {
            id: *id,
            what: entry.what.clone(),
            seconds: if entry.outcome.is_some() { entry.seconds } else { entry.elapsed() },
            has_begun: entry.shell.as_ref().is_some_and(|shell| shell.begun.get().is_some()),
            has_ended: entry.outcome.is_some(),
        })
        .collect();
    commands.sort_by_key(|command| (!command.has_ended, !command.has_begun, command.id));
    commands
}

/// The tool [`RUNNING_CALL_TOOL`].
pub async fn running_call(thread: Option<&str>, args: &serde_json::Value) -> Outcome {
    let stop = match args.get("action").and_then(|action| action.as_str()) {
        None | Some("wait") => false,
        Some("stop") => true,
        Some(other) => {
            let text = format!("ERROR: 'action' is \"wait\" or \"stop\", not {other:?}");
            return Outcome { text, failed: true, ..Default::default() };
        }
    };
    // Models like to quote numbers.
    let number = |name: &str| match args.get(name)? {
        serde_json::Value::String(number) => number.trim().parse().ok(),
        number => number.as_u64(),
    };
    let limit = number("timeout").map(Duration::from_secs);
    again(thread, number("id"), stop, limit).await
}

/// Wait for a call again, after having asked it to end if `stop`. `None` if there is no such
/// call, or no longer.
pub async fn look(thread: &str, id: u64, stop: bool, limit: Option<Duration>) -> Option<Waited> {
    let (_waiting, asked) = {
        let mut calls = calls();
        let entry = entry(&mut calls, thread, id)?;
        entry.waiting += 1;
        let asked = (stop && entry.outcome.is_none()).then(|| entry.stop.clone());
        (Waiting { thread: thread.to_string(), id }, asked)
    };
    if let Some(stop) = asked {
        stop();
    }
    wait_for(thread, id, limit).await
}

/// The same for the model, which may leave out what it does not know.
async fn again(
    thread: Option<&str>,
    id: Option<u64>,
    stop: bool,
    limit: Option<Duration>,
) -> Outcome {
    let thread = thread.unwrap_or_default();
    let found = {
        let mut calls = calls();
        // The latest, if the model does not say which.
        let latest = || calls.get(thread)?.keys().next_back().copied();
        let id = id.or_else(latest);
        id.and_then(|id| Some((id, limit.or(entry(&mut calls, thread, id)?.wait))))
    };
    let Some((id, limit)) = found else { return no_such_call(thread, id) };
    match look(thread, id, stop, limit).await {
        None => Outcome { text: GONE.to_string(), failed: true, ..Default::default() },
        Some(Waited::Ended(outcome)) => outcome,
        Some(Waited::StillRunning(so_far)) => {
            let which = if stop { "notStopped" } else { "stillRunningAgain" };
            let note = note(which, &[id.into(), limit.unwrap_or_default().as_secs().into()]);
            Outcome { text: with_note(so_far.trim_end(), "\n\n", &note), ..Default::default() }
        }
    }
}

fn no_such_call(thread: &str, id: Option<u64>) -> Outcome {
    let calls = calls();
    let running: Vec<String> = calls
        .get(thread)
        .into_iter()
        .flatten()
        .map(|(id, entry)| format!("{id} ({})", short(&entry.what)))
        .collect();
    let running = match running.is_empty() {
        true => "No call is running.".to_string(),
        false => format!("Running: {}.", running.join(", ")),
    };
    let which = id.map(|id| {
        format!("there is no call {id}, or it has ended and you already have its result. ")
    });
    let text = format!("ERROR: {}{running}", which.unwrap_or_default());
    Outcome { text, failed: true, ..Default::default() }
}

/// A call that has ended without the model waiting for it.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Report {
    pub id: u64,
    pub what: String,
    pub seconds: u64,
    pub failed: bool,
    /// What to tell the model, with the rest of what the call has to say.
    pub text: String,
}

/// Tells the model that a call has ended, and `rest`.
pub fn has_ended(id: u64, what: &str, seconds: u64, failed: bool, rest: &str, shell: Option<u64>) -> String {
    let which = match shell {
        Some(_) => "commandEnded",
        None if failed => "callFailed",
        None => "callEnded",
    };
    let rest = match rest.trim() {
        "" => note("noOutput", &[]),
        _ => rest.to_string(),
    };
    note(which, &[shell.unwrap_or(id).into(), short(what).into(), seconds.into(), rest.into()])
}

/// What is new for the model of a conversation. It is not in the next answer.
pub fn reports(thread: &str) -> Vec<Report> {
    let mut calls = calls();
    let ended: Vec<u64> = calls
        .get(thread)
        .into_iter()
        .flatten()
        .filter(|(_, entry)| entry.outcome.is_some() && entry.waiting == 0 && !entry.told)
        .map(|(id, _)| *id)
        .collect();
    let mut reports = Vec::new();
    for id in ended {
        let Some(entry) = entry(&mut calls, thread, id) else { continue };
        let Some(outcome) = &entry.outcome else { continue };
        // A message to the model cannot carry images, but the result of a tool can.
        let images = outcome.images.len();
        let rest = match images {
            0 => outcome.text.clone(),
            _ => note("callImages", &[images.into()]),
        };
        reports.push(Report {
            id,
            what: entry.what.clone(),
            seconds: entry.seconds,
            failed: outcome.failed,
            text: has_ended(id, &entry.what, entry.seconds, outcome.failed, &rest, entry.shell.as_ref().map(|shell| shell.handle)),
        });
        entry.told = true;
        if images == 0 {
            remove(&mut calls, thread, id);
        }
    }
    reports
}

/// A call that goes on although the model no longer waits for it.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Running {
    pub id: u64,
    pub what: String,
    pub seconds: u64,
}

pub fn running(thread: &str) -> Vec<Running> {
    calls()
        .get(thread)
        .into_iter()
        .flatten()
        .filter(|(_, entry)| entry.late && entry.outcome.is_none())
        .map(|(id, entry)| Running {
            id: *id,
            what: entry.what.clone(),
            seconds: entry.elapsed(),
        })
        .collect()
}

/// Ask a call to end, which the model then hears of as of any other end.
pub fn stop(thread: &str, id: u64) {
    let stop = entry(&mut calls(), thread, id)
        .filter(|entry| entry.outcome.is_none())
        .map(|entry| entry.stop.clone());
    if let Some(stop) = stop {
        stop();
    }
}

/// Stop the calls of a conversation, or of all of them, and forget those that nobody
/// waits for: nobody wants to hear of them any more. With a `kind`, only those.
pub fn close(thread: Option<&str>, kind: Option<Kind>) {
    let mut stops = Vec::new();
    calls().retain(|of, entries| {
        if thread.is_some_and(|thread| thread != of) {
            return true;
        }
        entries.retain(|_, entry| {
            if kind.is_some_and(|kind| kind != entry.kind) {
                return true;
            }
            if entry.kind == Kind::Tool && entry.outcome.is_none() {
                stops.push(entry.stop.clone());
            }
            entry.waiting > 0
        });
        !entries.is_empty()
    });
    stops.into_iter().for_each(|stop| stop());
}

/// A command in one line, without all of it if it is long.
pub fn short(what: &str) -> String {
    const MAX: usize = 60;
    let flat = what.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= MAX {
        return flat;
    }
    let head: String = flat.chars().take(MAX - 3).collect();
    format!("{head}...")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A call that a test has say and end what it likes.
    struct Fake {
        thread: String,
        said: Arc<Mutex<String>>,
        stopped: Arc<Mutex<usize>>,
        end: Option<oneshot::Sender<Outcome>>,
    }

    fn fake(name: &str) -> (Fake, Call) {
        let (end, result) = oneshot::channel();
        let said = Arc::new(Mutex::new(String::new()));
        let stopped = Arc::new(Mutex::new(0));
        let call = Call {
            kind: Kind::Tool,
            what: "build".to_string(),
            shell: None,
            wait: None,
            so_far: {
                let said = said.clone();
                Arc::new(move || {
                    let said = std::mem::take(&mut *said.lock().unwrap());
                    Box::pin(async move { said })
                })
            },
            stop: {
                let stopped = stopped.clone();
                Arc::new(move || *stopped.lock().unwrap() += 1)
            },
            result,
            tell: Tell::App,
        };
        (Fake { thread: name.to_string(), said, stopped, end: Some(end) }, call)
    }

    impl Fake {
        fn say(&self, text: &str) {
            self.said.lock().unwrap().push_str(text);
        }

        fn end(&mut self, text: &str) {
            let outcome = Outcome { text: text.to_string(), ..Default::default() };
            let _ = self.end.take().unwrap().send(outcome);
        }

        async fn attend(&self, call: Call, limit: Option<u64>) -> (Option<u64>, String) {
            let limit = limit.map(Duration::from_secs);
            let waited = attend(Some(&self.thread), call, limit).await;
            let late = match &waited {
                Waited::Ended(_) => None,
                Waited::StillRunning(text) => {
                    let (_, rest) = text.split_once(" as call ").unwrap();
                    rest.split('.').next().unwrap().parse().ok()
                }
            };
            (late, waited.outcome().text)
        }
    }

    async fn reported(thread: &str) -> Vec<Report> {
        for _ in 0..100 {
            let reports = reports(thread);
            if !reports.is_empty() {
                return reports;
            }
            tokio::task::yield_now().await;
        }
        Vec::new()
    }

    #[tokio::test(start_paused = true)]
    async fn a_quick_call_is_told_at_once_and_only_then() {
        let (mut fake, call) = fake("quick");
        fake.end("done");
        assert_eq!(fake.attend(call, Some(5)).await, (None, "done".to_string()));
        assert!(reported("quick").await.is_empty());
        assert!(!calls().contains_key("quick"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_call_goes_on_and_is_reported_once() {
        let (mut fake, call) = fake("slow");
        fake.say("one\n");
        let (id, text) = fake.attend(call, Some(5)).await;
        let id = id.unwrap();
        assert!(text.starts_with(&format!("one\n\n[Still running after 5 seconds, as call {id}.")));
        assert_eq!(*fake.stopped.lock().unwrap(), 0);
        assert!(reports("slow").is_empty());

        fake.end("two");
        let reports = reported("slow").await;
        let text = format!(
            "Call {id} (build) has ended after 0 seconds. What it has said since the last time:\ntwo"
        );
        assert_eq!((reports[0].id, &reports[0].text), (id, &text));
        assert_eq!(reports.len(), 1);
        assert!(reported("slow").await.is_empty());
        let late = again(Some("slow"), Some(id), false, None).await;
        assert!(late.failed && late.text.contains("already have its result"), "{}", late.text);
    }

    #[tokio::test(start_paused = true)]
    async fn the_model_can_wait_again_or_stop_it() {
        let (mut fake, call) = fake("again");
        let id = fake.attend(call, Some(1)).await.0.unwrap();
        fake.say("more");
        let limit = Some(Duration::from_secs(1));
        // Without a number, it is the latest.
        let text = again(Some("again"), None, false, limit).await.text;
        assert_eq!(text, format!("more\n\n[Call {id} is still running.]"));
        assert_eq!(*fake.stopped.lock().unwrap(), 0);
        let text = again(Some("again"), Some(id), true, limit).await.text;
        assert_eq!(text, format!("[Call {id} was asked to stop 1 seconds ago, but is still running.]"));
        assert_eq!(*fake.stopped.lock().unwrap(), 1);

        let other = again(Some("other"), Some(id), true, limit).await;
        assert!(other.failed && other.text.contains("No call is running"), "{}", other.text);
        assert_eq!(*fake.stopped.lock().unwrap(), 1, "it belongs to another conversation");

        let wait = again(Some("again"), Some(id), false, Some(Duration::from_secs(9)));
        let end = async {
            tokio::time::sleep(Duration::from_secs(2)).await;
            fake.end("the end");
        };
        assert_eq!(tokio::join!(wait, end).0.text, "the end");
        assert!(reported("again").await.is_empty(), "it has been told");
    }

    /// Between the end of the wait and the answer to what there is so far.
    #[tokio::test(start_paused = true)]
    async fn a_call_that_ends_while_it_is_asked_is_told_whole() {
        let (mut fake, mut call) = fake("asked");
        let end = Arc::new(Mutex::new(fake.end.take()));
        call.so_far = Arc::new(move || {
            let end = end.lock().unwrap().take().unwrap();
            Box::pin(async move {
                let _ = end.send(Outcome { text: "two".to_string(), ..Default::default() });
                tokio::time::sleep(Duration::from_millis(10)).await;
                "one".to_string()
            })
        });
        assert_eq!(fake.attend(call, Some(1)).await, (None, "one\ntwo".to_string()));
        assert!(reported("asked").await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn images_have_to_be_fetched() {
        let (mut fake, call) = fake("images");
        let id = fake.attend(call, Some(1)).await.0.unwrap();
        let image = ImageContentPart { data_url: "data:".to_string(), name: "a".to_string() };
        let outcome = Outcome { text: "see".into(), images: vec![image], failed: false };
        let _ = fake.end.take().unwrap().send(outcome.clone());
        let reports = reported("images").await;
        assert!(reports[0].text.contains("1 image(s)"), "{reports:?}");
        assert!(reported("images").await.is_empty(), "told once");
        assert_eq!(again(Some("images"), Some(id), false, None).await, outcome);
        assert!(!calls().contains_key("images"));
    }

    #[tokio::test(start_paused = true)]
    async fn the_user_sees_what_goes_on_and_can_stop_it() {
        let (mut fake, call) = fake("user");
        let id = fake.attend(call, Some(3)).await.0.unwrap();
        let shown = running("user");
        assert_eq!((shown.len(), shown[0].id, shown[0].what.as_str()), (1, id, "build"));
        stop("other", id);
        assert_eq!(*fake.stopped.lock().unwrap(), 0);
        stop("user", id);
        assert_eq!(*fake.stopped.lock().unwrap(), 1);
        fake.end("stopped");
        assert!(reported("user").await[0].text.ends_with("\nstopped"));
        assert!(running("user").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_tool_whose_first_answer_nobody_wants_any_more_is_stopped() {
        let (mut fake, call) = fake("gone");
        let wait = attend(Some("gone"), call, None);
        assert!(tokio::time::timeout(Duration::from_secs(1), wait).await.is_err());
        assert_eq!(*fake.stopped.lock().unwrap(), 1);
        fake.end("late");
        assert!(reported("gone").await.is_empty());
        assert!(!calls().contains_key("gone"));
    }

    #[tokio::test(start_paused = true)]
    async fn nobody_hears_of_what_the_user_has_stopped() {
        let (mut fake, call) = fake("stop");
        fake.attend(call, Some(1)).await;
        close(Some("stop"), Some(Kind::Command));
        assert_eq!(*fake.stopped.lock().unwrap(), 0);
        close(Some("stop"), None);
        assert_eq!(*fake.stopped.lock().unwrap(), 1);
        fake.end("late");
        assert!(reported("stop").await.is_empty());

        // One that is waited for says itself how it has ended.
        let (mut fake, call) = self::fake("stop");
        let stop = async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            close(Some("stop"), None);
        };
        let stopped = fake.stopped.clone();
        let end = async {
            while *stopped.lock().unwrap() == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let _ = fake.end.take().unwrap().send(Outcome { text: "stopped".into(), ..Default::default() });
        };
        let wait = attend(Some("stop"), call, None);
        assert_eq!(tokio::join!(wait, stop, end).0.outcome().text, "stopped");
    }

    #[test]
    fn a_long_command_line_is_flattened_and_capped() {
        assert_eq!(short("  echo   hello \n world "), "echo hello world");
        let long = short(&"x".repeat(200));
        assert_eq!(long.chars().count(), 60);
        assert!(long.ends_with("..."));
    }
}
