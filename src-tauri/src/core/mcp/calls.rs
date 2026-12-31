//! Calls to the tools of servers, which go on when the model no longer waits for them
//! (see [`running`]).

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rmcp::model::{
    CallToolRequest, CallToolRequestParams, CallToolResult, CancelledNotificationParam,
    ClientNotification, ClientRequest, ContentBlock, CustomNotification, CustomRequest,
    CustomResult, ProgressToken, ServerResult, Tool,
};
use rmcp::service::{Peer, PeerRequestOptions, RoleClient, ServiceError};
use serde::Deserialize;
use serde_json::json;
use tauri_plugin_agent_tools::notes::{note, with_note};
use tauri_plugin_agent_tools::tools::calls::{self as running, Outcome, Tell, Waited};
use tauri_plugin_agent_tools::tools::{ImageContentPart, ShellBackgrounded, ShellEvent};
use tokio::sync::{oneshot, Notify};
use tokio::time::{error::Elapsed, timeout};

use super::models::McpSettings;
use super::truncate::truncate_tool_result;

/// An extension of the protocol by Jan: a server that declares it as one of its
/// `experimental` capabilities can be asked with a request of this name for what a call
/// has to say so far. See "Extensions for MCP Servers" in the help.
const PROGRESS: &str = "jan/progress";

/// What a server has answered to the request `name`, which is one of Jan's own. With the
/// protocol of July 2026, servers write a `_meta` into every result. The SDK takes all of
/// those for results of tools, so only what is in there is left, and the answer has to be.
pub(super) fn own_answer(result: ServerResult, name: &str) -> Option<serde_json::Value> {
    match result {
        ServerResult::CustomResult(CustomResult(answer)) => Some(answer),
        ServerResult::CallToolResult(result) => result.meta?.get(name).cloned(),
        _ => None,
    }
}

/// Another one: a server that declares this is told with each call, in its `_meta`, which
/// conversation it is from, and by [`CHAT_CLOSED`] when that is over, so that it can keep
/// something for each.
const CHAT: &str = "jan/chat";
const CHAT_CLOSED: &str = "jan/chat/closed";

/// The servers that have been told of a conversation, by its id and their names.
static TOLD: Mutex<BTreeMap<String, HashMap<String, Peer<RoleClient>>>> =
    Mutex::new(BTreeMap::new());

fn can(peer: &Peer<RoleClient>, extension: &str) -> bool {
    let info = peer.peer_info();
    let extensions = info.as_ref().and_then(|info| info.capabilities.experimental.as_ref());
    extensions.is_some_and(|extensions| extensions.contains_key(extension))
}

/// Tells a server that wants to know which conversation a call is from.
pub(crate) fn name_chat(
    server: &str,
    peer: &Peer<RoleClient>,
    id: &str,
    params: &mut CallToolRequestParams,
) {
    if can(peer, CHAT) {
        params.meta.get_or_insert_default().insert(CHAT.to_string(), json!({ "id": id }));
        let mut told = TOLD.lock().unwrap();
        told.entry(id.to_string()).or_default().insert(server.to_string(), peer.clone());
    }
}

/// Tells the servers that have had calls from a conversation that it is over, and those of
/// the `running` ones that want to know: it may have had calls before the app was started.
pub(crate) async fn close_chat(id: &str, running: HashMap<String, Peer<RoleClient>>) {
    let mut servers = TOLD.lock().unwrap().remove(id).unwrap_or_default();
    servers.extend(running.into_iter().filter(|(_, peer)| can(peer, CHAT)));
    for (server, peer) in servers {
        let closed = CustomNotification::new(CHAT_CLOSED, Some(json!({ "id": id })));
        let closed = ClientNotification::CustomNotification(closed);
        if let Err(e) = peer.send_notification(closed).await {
            log::debug!("MCP server {server} was not told of the end of a chat: {e}");
        }
    }
}

/// What is known of a server that is at a call.
#[derive(Default)]
struct Busy {
    calls: usize,
    /// The latest that it has said by itself of each call.
    said: HashMap<ProgressToken, (String, Instant)>,
}

static BUSY: Mutex<BTreeMap<String, Busy>> = Mutex::new(BTreeMap::new());

/// Tells that a server is at a call, for as long as this lives. Many do only one thing
/// at a time, so that they answer nothing else meanwhile, and are not dead for that.
pub(crate) struct Call(String);

impl Call {
    pub(crate) fn of(server: &str) -> Call {
        BUSY.lock().unwrap().entry(server.to_string()).or_default().calls += 1;
        Call(server.to_string())
    }

    pub(super) fn is_running(server: &str) -> bool {
        BUSY.lock().unwrap().contains_key(server)
    }
}

impl Drop for Call {
    fn drop(&mut self) {
        let mut busy = BUSY.lock().unwrap();
        if let Some(server) = busy.get_mut(&self.0) {
            server.calls -= 1;
            if server.calls == 0 {
                busy.remove(&self.0);
            }
        }
    }
}

/// Keep what a server says of a call by itself, until the model is to be told.
#[cfg(not(feature = "cli"))]
pub(super) fn reported(server: &str, progress: &rmcp::model::ProgressNotificationParam) {
    if let Some(server) = BUSY.lock().unwrap().get_mut(server) {
        let said = Progress {
            message: progress.message.clone(),
            progress: Some(progress.progress),
            total: progress.total,
        };
        server.said.insert(progress.progress_token.clone(), (said.text(), Instant::now()));
    }
}

/// The latest that a server has said by itself of a call, and how many seconds ago.
fn said(server: &str, token: &ProgressToken) -> Option<(String, u64)> {
    let busy = BUSY.lock().unwrap();
    let (text, at) = busy.get(server)?.said.get(token)?;
    Some((text.clone(), at.elapsed().as_secs()))
}

/// The tools of a server, which are those of the last time while it is at a call.
pub(crate) async fn list_tools(
    server: &str,
    peer: &Peer<RoleClient>,
    limit: Duration,
) -> Result<Result<Vec<Tool>, ServiceError>, Elapsed> {
    static LISTED: Mutex<BTreeMap<String, Vec<Tool>>> = Mutex::new(BTreeMap::new());
    if Call::is_running(server) {
        if let Some(tools) = LISTED.lock().unwrap().get(server) {
            return Ok(Ok(tools.clone()));
        }
    }
    let tools = timeout(limit, peer.list_all_tools()).await?;
    if let Ok(tools) = &tools {
        LISTED.lock().unwrap().insert(server.to_string(), tools.clone());
    }
    Ok(tools)
}

/// How far a call has come, as in `notifications/progress`.
#[derive(Debug, Default, Deserialize)]
struct Progress {
    message: Option<String>,
    progress: Option<f64>,
    total: Option<f64>,
}

impl Progress {
    fn text(&self) -> String {
        let count = match (self.progress, self.total.filter(|total| *total > 0.0)) {
            (Some(progress), Some(total)) => {
                let values = [progress.to_string().into(), total.to_string().into()];
                note("progressOfTotal", &values)
            }
            (Some(progress), None) => note("progress", &[progress.to_string().into()]),
            (None, _) => String::new(),
        };
        let message = self.message.as_deref().unwrap_or_default();
        with_note(message.trim_end(), "\n", &count)
    }
}

type Answer = oneshot::Receiver<Result<ServerResult, ServiceError>>;

/// A call that has been sent, and what there is to learn of it before it ends.
struct Sent {
    server: String,
    peer: Peer<RoleClient>,
    token: ProgressToken,
    /// Whether the server answers [`PROGRESS`].
    answers: bool,
    /// How long that may take.
    limit: Duration,
    max_chars: u64,
    /// The answer to [`PROGRESS`] that has not come in time.
    pending: tokio::sync::Mutex<Option<Answer>>,
    ended: Notify,
}

impl Sent {
    /// What there is to say since the last time.
    async fn so_far(&self) -> String {
        if !self.answers {
            // How often a server says something is up to it alone, so the model has to
            // know how old that is.
            let Some((text, seconds)) = said(&self.server, &self.token) else {
                return String::new();
            };
            return with_note(self.capped(text), "\n", &note("oldProgress", &[seconds.into()]));
        }
        let mut pending = self.pending.lock().await;
        let mut answer = match pending.take() {
            Some(answer) => answer,
            None => match self.ask().await {
                Ok(answer) => answer,
                Err(e) => {
                    log::warn!("MCP server {}: {PROGRESS} failed: {e}", self.server);
                    return note("noAnswer", &[]);
                }
            },
        };
        tokio::select! {
            biased;
            result = &mut answer => self.read(result.ok()),
            _ = self.ended.notified() => {
                *pending = Some(answer);
                String::new()
            }
            _ = tokio::time::sleep(self.limit) => {
                log::warn!("MCP server {} does not say how far it is", self.server);
                *pending = Some(answer);
                note("noAnswer", &[])
            }
        }
    }

    async fn ask(&self) -> Result<Answer, ServiceError> {
        let params = json!({ "progressToken": self.token });
        let request = ClientRequest::CustomRequest(CustomRequest::new(PROGRESS, Some(params)));
        let sent = self.peer.send_cancellable_request(request, PeerRequestOptions::no_options());
        Ok(sent.await?.rx)
    }

    /// What has come as an answer only after nobody waited for it any more. The server
    /// takes it as told, so it is not in the result.
    async fn missed(&self) -> String {
        self.ended.notify_one();
        let answer = self.pending.lock().await.take();
        self.read(answer.and_then(|mut answer| answer.try_recv().ok()))
    }

    fn read(&self, answer: Option<Result<ServerResult, ServiceError>>) -> String {
        let progress = match answer {
            Some(Ok(result)) => match own_answer(result, PROGRESS) {
                Some(progress) => progress,
                // One that has nothing to say.
                None => return String::new(),
            },
            None => return String::new(),
            Some(Err(e)) => {
                log::warn!("MCP server {}: {PROGRESS} failed: {e}", self.server);
                return String::new();
            }
        };
        match serde_json::from_value::<Progress>(progress) {
            Ok(progress) => self.capped(progress.text()),
            Err(e) => {
                log::warn!("MCP server {}: {PROGRESS} got a wrong answer: {e}", self.server);
                String::new()
            }
        }
    }

    fn capped(&self, text: String) -> String {
        let text = CallToolResult::success(vec![ContentBlock::text(text)]);
        outcome(&truncate_tool_result(&text, self.max_chars)).text
    }
}

/// How the model gets to see a result that is not the direct answer to its call.
fn outcome(result: &CallToolResult) -> Outcome {
    let mut text: Vec<String> = Vec::new();
    let mut images = Vec::new();
    for block in &result.content {
        match block {
            ContentBlock::Text(part) => text.push(part.text.clone()),
            ContentBlock::Image(image) => images.push(ImageContentPart {
                data_url: format!("data:{};base64,{}", image.mime_type, image.data),
                name: format!("image {}", images.len() + 1),
            }),
            other => text.extend(serde_json::to_string(other).ok()),
        }
    }
    Outcome { text: text.join("\n"), images, failed: result.is_error == Some(true) }
}

/// The other way round, for what the model gets as the answer to its call.
fn result(outcome: Outcome) -> CallToolResult {
    let mut content = vec![ContentBlock::text(outcome.text)];
    for image in outcome.images {
        let data = image.data_url.strip_prefix("data:").and_then(|url| url.split_once(";base64,"));
        if let Some((mime_type, data)) = data {
            content.push(ContentBlock::image(data, mime_type));
        }
    }
    match outcome.failed {
        true => CallToolResult::error(content),
        false => CallToolResult::success(content),
    }
}

fn read_answer(answer: Result<ServerResult, ServiceError>) -> Result<CallToolResult, String> {
    match answer.map_err(|e| e.to_string())? {
        ServerResult::CallToolResult(result) => Ok(result),
        _ => Err(ServiceError::UnexpectedResponse.to_string()),
    }
}

/// What the settings say of calls.
pub(crate) struct Limits {
    /// How long the model waits, or `None` for as long as it takes.
    wait: Option<Duration>,
    /// How long a server may take for other answers.
    answers: Duration,
    max_chars: u64,
}

impl Limits {
    pub(crate) fn of(settings: &McpSettings, max_chars: Option<u64>) -> Limits {
        Limits {
            wait: settings.tool_call_wait(),
            answers: settings.list_tools_timeout_duration(),
            max_chars: settings.tool_output_cap(max_chars),
        }
    }
}

/// The conversation that a call is from.
#[derive(Clone)]
pub(crate) struct Caller<'a> {
    pub thread: Option<&'a str>,
    /// Who is told if the call ends after the model has stopped waiting for it.
    pub tell: Tell,
}

/// One that ends with this, together with the calls that still run. Nobody is told when
/// they end, so the model has to fetch their results.
pub(crate) struct Conversation(String);

impl Conversation {
    pub(crate) fn new() -> Conversation {
        Conversation(format!("mcp-{}", uuid::Uuid::new_v4()))
    }

    pub(crate) fn caller(&self) -> Caller<'_> {
        Caller { thread: Some(&self.0), tell: Tell::Nobody }
    }
}

impl Drop for Conversation {
    fn drop(&mut self) {
        running::close(Some(&self.0), None);
        let id = std::mem::take(&mut self.0);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move { close_chat(&id, HashMap::new()).await });
        }
    }
}

/// Call a tool. If it takes longer than the model waits for it, the answer is what
/// there is to say so far, and the call goes on. Dropping this cancels it.
pub(crate) async fn call_tool(
    server: &str,
    peer: &Peer<RoleClient>,
    mut params: CallToolRequestParams,
    limits: &Limits,
    caller: Caller<'_>,
    failed: impl FnOnce(&str) + Send + 'static,
) -> Result<CallToolResult, String> {
    let at_it = Call::of(server);
    let what = params.name.to_string();
    if let Some(id) = caller.thread {
        name_chat(server, peer, id, &mut params);
    }
    let request = ClientRequest::CallToolRequest(CallToolRequest::new(params));
    let sent = peer.send_cancellable_request(request, PeerRequestOptions::no_options()).await;
    let sent = match sent {
        Ok(sent) => sent,
        Err(e) => {
            failed(&e.to_string());
            return Err(e.to_string());
        }
    };
    let (mut answer, id) = (sent.rx, sent.id);
    let sent = Arc::new(Sent {
        server: server.to_string(),
        peer: sent.peer,
        token: sent.progress_token,
        answers: can(peer, PROGRESS),
        limit: limits.answers,
        max_chars: limits.max_chars,
        pending: Default::default(),
        ended: Notify::new(),
    });

    // The result as it came, for the model that has waited for it.
    let whole = Arc::new(Mutex::new(None));
    let stop = Arc::new(Notify::new());
    let (done, result_of_it) = oneshot::channel();
    tokio::spawn({
        let (sent, stop, whole) = (sent.clone(), stop.clone(), whole.clone());
        async move {
            let _at_it = at_it;
            let mut before = String::new();
            let answer = tokio::select! {
                answer = &mut answer => Some(answer),
                _ = stop.notified() => {
                    // Asked first, because there may be no answer once it is cancelled.
                    before = sent.so_far().await;
                    answer.try_recv().ok().map(Ok)
                }
            };
            let Some(answer) = answer else {
                let reason = Some("The user or the model has stopped it".to_string());
                let cancelled = CancelledNotificationParam::new(Some(id), reason);
                let _ = sent.peer.notify_cancelled(cancelled).await;
                let text = with_note(before.trim_end(), "\n", &note("stopped", &[]));
                let _ = done.send(Outcome { text, ..Default::default() });
                return;
            };
            let answer = read_answer(answer.unwrap_or(Err(ServiceError::TransportClosed)));
            if let Err(e) = &answer {
                failed(e);
            }
            let answer = answer.map(|result| truncate_tool_result(&result, sent.max_chars));
            let mut outcome = match &answer {
                Ok(result) => self::outcome(result),
                Err(e) => {
                    Outcome { text: format!("ERROR: {e}"), failed: true, ..Default::default() }
                }
            };
            let missed = sent.missed().await;
            let text = with_note(missed.trim_end(), "\n", &outcome.text);
            outcome.text = with_note(before.trim_end(), "\n", &text);
            *whole.lock().unwrap() = Some((answer, outcome.clone()));
            let _ = done.send(outcome);
        }
    });

    let call = running::Call {
        kind: running::Kind::Tool,
        what,
        wait: limits.wait,
        so_far: {
            let sent = sent.clone();
            Arc::new(move || {
                let sent = sent.clone();
                Box::pin(async move { sent.so_far().await })
            })
        },
        stop: Arc::new(move || stop.notify_one()),
        result: result_of_it,
        tell: caller.tell.clone(),
    };
    let late = |id| {
        if let Tell::Sink(sink) = &caller.tell {
            let timeout_secs = limits.wait.unwrap_or_default().as_secs();
            sink(ShellEvent::Backgrounded(ShellBackgrounded { id, timeout_secs }));
        }
    };
    match running::attend(caller.thread, call, limits.wait, late).await {
        Waited::StillRunning(text) => Ok(CallToolResult::success(vec![ContentBlock::text(text)])),
        Waited::Ended(outcome) => match whole.lock().unwrap().take() {
            Some((answer, same)) if same == outcome => answer,
            _ => Ok(result(outcome)),
        },
    }
}

#[cfg(test)]
#[cfg(not(feature = "cli"))]
mod tests {
    use super::super::progress::JanClientHandler;
    use super::*;
    use rmcp::service::RunningService;
    use rmcp::ServiceExt;
    use serde_json::Value;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, Lines, ReadHalf};
    use tokio::io::{split, WriteHalf};

    /// A server that a test speaks for.
    struct Fake {
        name: &'static str,
        input: Lines<BufReader<ReadHalf<DuplexStream>>>,
        output: WriteHalf<DuplexStream>,
    }

    impl Fake {
        async fn start(name: &'static str, asked: bool) -> (Fake, Client) {
            let (server, client) = tokio::io::duplex(64 * 1024);
            let (input, output) = split(server);
            let mut fake = Fake { name, input: BufReader::new(input).lines(), output };
            let capabilities = match asked {
                true => json!({
                    "tools": {},
                    "experimental": { "jan/progress": {}, "jan/chat": {} }
                }),
                false => json!({ "tools": {} }),
            };
            let hello = async {
                let request = fake.next("initialize").await;
                fake.answer(&request, json!({
                    "protocolVersion": "2025-11-25",
                    "capabilities": capabilities,
                    "serverInfo": { "name": name, "version": "1" }
                })).await;
                fake.next("notifications/initialized").await;
            };
            let service = JanClientHandler::silent(name).serve(client);
            let (service, ()) = tokio::join!(service, hello);
            (fake, Client(service.unwrap(), name))
        }

        async fn next(&mut self, method: &str) -> Value {
            let line = timeout(Duration::from_secs(5), self.input.next_line());
            let line = line.await.expect(method).unwrap().expect("connected");
            let message: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(message["method"], method, "{message}");
            message
        }

        async fn send(&mut self, mut message: Value) {
            message["jsonrpc"] = json!("2.0");
            self.output.write_all(format!("{message}\n").as_bytes()).await.unwrap();
        }

        async fn answer(&mut self, request: &Value, result: Value) {
            self.send(json!({ "id": request["id"], "result": result })).await;
        }

        async fn end(&mut self, call: &Value, text: &str) {
            let content = json!({ "content": [{ "type": "text", "text": text }] });
            self.answer(call, content).await;
        }

        async fn report(&mut self, call: &Value, message: &str) {
            let token = &call["params"]["_meta"]["progressToken"];
            self.send(json!({
                "method": "notifications/progress",
                "params": { "progressToken": token, "progress": 3, "total": 10, "message": message }
            })).await;
        }
    }

    struct Client(RunningService<RoleClient, JanClientHandler>, &'static str);

    impl Client {
        async fn call(&self, wait_ms: u64) -> CallToolResult {
            self.try_call(wait_ms).await.unwrap()
        }

        async fn try_call(&self, wait_ms: u64) -> Result<CallToolResult, String> {
            let limits = Limits {
                wait: (wait_ms > 0).then(|| Duration::from_millis(wait_ms)),
                answers: Duration::from_millis(300),
                max_chars: 0,
            };
            let caller = Caller { thread: Some(self.1), tell: Tell::Nobody };
            let params = CallToolRequestParams::new("build");
            call_tool(self.1, self.0.peer(), params, &limits, caller, |_| ()).await
        }

        async fn again(&self, args: Value) -> String {
            running::running_call(Some(self.1), &args).await.text
        }
    }

    fn text(result: &CallToolResult) -> String {
        outcome(result).text
    }

    #[test]
    fn a_server_answers_as_its_protocol_wants_it() {
        let answer = |result: Value| own_answer(serde_json::from_value(result).unwrap(), PROGRESS);
        let progress = json!({ "message": "one", "progress": 2 });
        assert_eq!(answer(progress.clone()), Some(progress.clone()));
        let about = json!({ "name": "remote", "version": "1" });
        let newest = json!({
            "resultType": "complete",
            "_meta": { "io.modelcontextprotocol/serverInfo": about, "jan/progress": progress },
        });
        assert_eq!(answer(newest), Some(progress));
        // Nothing to say.
        assert_eq!(answer(json!({})), None);
        assert_eq!(answer(json!({ "resultType": "complete", "_meta": {} })), None);
    }

    #[tokio::test]
    async fn a_result_in_time_stays_as_it_is() {
        let (mut fake, client) = Fake::start("quick", true).await;
        let answer = json!({
            "content": [
                { "type": "text", "text": "one" },
                { "type": "image", "data": "AAAA", "mimeType": "image/png" },
                { "type": "text", "text": "two" }
            ],
            "structuredContent": { "a": 1 }
        });
        let server = async {
            let call = fake.next("tools/call").await;
            fake.answer(&call, answer.clone()).await;
        };
        let (result, ()) = tokio::join!(client.call(0), server);
        let result = serde_json::to_value(result).unwrap();
        assert_eq!(result["content"], answer["content"]);
        assert_eq!(result["structuredContent"], answer["structuredContent"]);
        assert!(!Call::is_running(fake.name));
    }

    #[tokio::test]
    async fn a_server_that_wants_to_know_is_told_of_the_chat_and_of_its_end() {
        let (mut fake, client) = Fake::start("told", true).await;
        let server = async {
            let call = fake.next("tools/call").await;
            assert_eq!(call["params"]["_meta"]["jan/chat"], json!({ "id": "told" }));
            fake.end(&call, "done").await;
        };
        tokio::join!(client.call(0), server);
        close_chat("told", HashMap::new()).await;
        let closed = fake.next("jan/chat/closed").await;
        assert_eq!(closed["params"], json!({ "id": "told" }));

        // The app may have been started again since the last call.
        let running = HashMap::from([("told".to_string(), client.0.peer().clone())]);
        close_chat("from before", running).await;
        let closed = fake.next("jan/chat/closed").await;
        assert_eq!(closed["params"], json!({ "id": "from before" }));

        // Another program that calls tools through Jan is a conversation, too.
        let conversation = Conversation::new();
        let params = CallToolRequestParams::new("build");
        let limits = Limits { wait: None, answers: Duration::from_secs(1), max_chars: 0 };
        let peer = client.0.peer();
        let call = call_tool("told", peer, params, &limits, conversation.caller(), |_| ());
        let mut id = json!(null);
        let server = async {
            let call = fake.next("tools/call").await;
            id = call["params"]["_meta"]["jan/chat"]["id"].clone();
            fake.end(&call, "done").await;
        };
        let _ = tokio::join!(call, server);
        drop(conversation);
        assert_eq!(fake.next("jan/chat/closed").await["params"]["id"], id);
        assert!(!TOLD.lock().unwrap().contains_key(id.as_str().unwrap()));
    }

    #[tokio::test]
    async fn a_server_that_can_be_asked_is_asked_when_the_time_is_up() {
        let (mut fake, client) = Fake::start("asked", true).await;
        let server = async {
            let call = fake.next("tools/call").await;
            let ask = fake.next(PROGRESS).await;
            assert_eq!(ask["params"]["progressToken"], call["params"]["_meta"]["progressToken"]);
            fake.answer(&ask, json!({ "message": "line 1\n", "progress": 1, "total": 4 })).await;
            call
        };
        let (result, call) = tokio::join!(client.call(50), server);
        let said = text(&result);
        assert!(said.starts_with("line 1\n[Progress: 1 of 4]\n\n[Still running after "), "{said}");
        assert!(said.contains("Get the rest, or stop it, with `running_call`."), "{said}");
        assert!(Call::is_running(fake.name));

        // With nothing but a text, and with nothing at all.
        for (answer, expected) in [(json!({ "message": "line 2" }), "line 2\n\n"), (json!({}), "")] {
            let server = async {
                let ask = fake.next(PROGRESS).await;
                fake.answer(&ask, answer).await;
            };
            let (said, ()) = tokio::join!(client.again(json!({ "timeout": 0 })), server);
            assert!(said.starts_with(&format!("{expected}[Call ")), "{said}");
        }

        fake.end(&call, "line 3").await;
        assert_eq!(client.again(json!({})).await, "line 3");
        assert!(!Call::is_running(fake.name));
    }

    #[tokio::test]
    async fn the_model_is_told_how_old_the_progress_is_that_a_server_sends_by_itself() {
        let (mut fake, client) = Fake::start("alone", false).await;
        let server = async {
            let call = fake.next("tools/call").await;
            fake.report(&call, "compiling").await;
            fake.report(&call, "linking").await;
            call
        };
        let (result, call) = tokio::join!(client.call(200), server);
        let said = text(&result);
        let latest = "linking\n[Progress: 3 of 10]\n[This report is from 0 seconds ago.]\n\n[";
        assert!(said.starts_with(latest), "{said}");
        // There is nothing newer, but by then it is older.
        let said = client.again(json!({ "timeout": 1 })).await;
        assert!(said.starts_with(&latest.replace("0 seconds", "1 seconds")), "{said}");

        // The server has said nothing at all.
        let server = async { fake.next("tools/call").await };
        let (result, second) = tokio::join!(client.call(20), server);
        assert!(text(&result).starts_with("[Still running"), "{}", text(&result));
        fake.end(&second, "2").await;
        assert_eq!(client.again(json!({})).await, "2");
        fake.end(&call, "1").await;
        assert_eq!(client.again(json!({})).await, "1");
    }

    #[tokio::test]
    async fn an_answer_that_comes_late_is_not_lost() {
        let (mut fake, client) = Fake::start("late", true).await;
        let server = async { (fake.next("tools/call").await, fake.next(PROGRESS).await) };
        let (result, (call, ask)) = tokio::join!(client.call(20), server);
        assert!(text(&result).starts_with(&note("noAnswer", &[])), "{}", text(&result));
        // It is not asked again until it has answered.
        assert!(client.again(json!({ "timeout": 0 })).await.starts_with(&note("noAnswer", &[])));
        fake.answer(&ask, json!({ "message": "one" })).await;
        fake.end(&call, "two").await;
        assert_eq!(client.again(json!({})).await, "one\ntwo");
    }

    #[tokio::test]
    async fn stopping_a_call_tells_the_server() {
        let (mut fake, client) = Fake::start("stopped", true).await;
        let server = async {
            let call = fake.next("tools/call").await;
            let ask = fake.next(PROGRESS).await;
            fake.answer(&ask, json!({})).await;
            call
        };
        let (_, call) = tokio::join!(client.call(20), server);
        let server = async {
            let ask = fake.next(PROGRESS).await;
            fake.answer(&ask, json!({ "message": "half" })).await;
            fake.next("notifications/cancelled").await
        };
        let stop = client.again(json!({ "action": "stop", "timeout": 9 }));
        let (said, cancelled) = tokio::join!(stop, server);
        assert_eq!(cancelled["params"]["requestId"], call["id"]);
        assert_eq!(said, format!("half\n{}", note("stopped", &[])));
        assert!(!Call::is_running(fake.name));

        // The user presses Stop before there is any answer.
        let server = async {
            let call = fake.next("tools/call").await;
            let ask = fake.next(PROGRESS).await;
            fake.answer(&ask, json!({})).await;
            let cancelled = fake.next("notifications/cancelled").await;
            assert_eq!(cancelled["params"]["requestId"], call["id"]);
        };
        let stopped = timeout(Duration::from_millis(50), client.call(0));
        let (stopped, ()) = tokio::join!(stopped, server);
        assert!(stopped.is_err());
    }

    #[tokio::test]
    async fn calls_end_with_their_conversation() {
        let (mut fake, client) = Fake::start("conversation", false).await;
        let conversation = Conversation::new();
        let limits = Limits {
            wait: Some(Duration::from_millis(20)),
            answers: Duration::from_millis(20),
            max_chars: 0,
        };
        let params = CallToolRequestParams::new("build");
        let peer = client.0.peer();
        let call = call_tool(client.1, peer, params, &limits, conversation.caller(), |_| ());
        let (result, _) = tokio::join!(call, fake.next("tools/call"));
        assert!(text(&result.unwrap()).contains("Still running"));
        drop(conversation);
        fake.next("notifications/cancelled").await;
    }

    #[tokio::test]
    async fn a_lost_connection_ends_a_call() {
        let (mut fake, client) = Fake::start("lost", false).await;
        let server = async move {
            fake.next("tools/call").await;
        };
        let (result, ()) = tokio::join!(client.try_call(0), server);
        assert!(result.is_err(), "{result:?}");
    }

    #[tokio::test]
    async fn a_busy_server_is_not_asked_for_its_tools() {
        let (mut fake, client) = Fake::start("busy", false).await;
        let tools = json!({ "tools": [{ "name": "build", "inputSchema": { "type": "object" } }] });
        let limit = Duration::from_millis(500);
        let server = async {
            let request = fake.next("tools/list").await;
            fake.answer(&request, tools).await;
        };
        let (first, ()) = tokio::join!(list_tools("busy", client.0.peer(), limit), server);
        let first = first.unwrap().unwrap();
        let _at_it = Call::of("busy");
        let second = list_tools("busy", client.0.peer(), limit).await.unwrap().unwrap();
        assert_eq!((first.len(), &first), (1, &second));
    }
}
