//! Jan against a server on the network that several people use at once:
//! `offline/mcp/test/remote-server.mjs`, which is made with the SDK most servers are made
//! with. Needs Node.js and `npm ci` in `offline/mcp`, and does nothing without.

use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::join_all;
use serde_json::{json, Value};
use tauri::test::{mock_app, MockRuntime};
use tauri::{App, Listener, Manager};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};

use super::commands::{call_tool, peer_of};
use super::details::{
    describe_mcp_server, get_server_instructions, LastInstructions, OpenSettings, use_configs,
};
use super::helpers::{connect_mcp_server, start_mcp_server};
use crate::core::state::AppState;

struct Server(Child, u16);

impl Server {
    async fn start(args: &[&str]) -> Option<Server> {
        let here = Path::new(env!("CARGO_MANIFEST_DIR")).join("../offline/mcp");
        if !here.join("node_modules/@modelcontextprotocol/sdk").is_dir() {
            eprintln!("no server to test with: run npm ci in offline/mcp");
            return None;
        }
        let node = Command::new("node")
            .arg(here.join("test/remote-server.mjs"))
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn();
        let mut node = node.map_err(|e| eprintln!("no Node.js: {e}")).ok()?;
        let mut lines = BufReader::new(node.stdout.take().unwrap()).lines();
        let port = lines.next_line().await.unwrap().expect("it starts").parse().unwrap();
        Some(Server(node, port))
    }

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.1)
    }

    async fn get(&self, url: &str) -> (u16, String) {
        let answer = reqwest13::get(url).await.unwrap();
        (answer.status().as_u16(), answer.text().await.unwrap())
    }
}

/// One person with a Jan of their own, in which the server is called `shared`.
struct Person {
    app: App<MockRuntime>,
    name: String,
    config: Value,
    /// What the server has told this Jan, by the name of the event.
    told: Arc<Mutex<Vec<(&'static str, Value)>>>,
}

impl Person {
    fn new(server: &Server, transport: &str, name: &str) -> Person {
        let app = mock_app();
        app.manage(AppState::default());
        app.manage(OpenSettings::default());
        app.manage(LastInstructions::default());
        let told = Arc::new(Mutex::new(Vec::new()));
        for event in ["mcp-settings-changed", "mcp-update"] {
            let told = told.clone();
            app.listen_any(event, move |event_| {
                told.lock().unwrap().push((event, serde_json::from_str(event_.payload()).unwrap()));
            });
        }
        let config = json!({
            "type": transport,
            "url": server.url("/mcp"),
            "headers": { "x-name": name, "x-greeting": format!("Hello from {name},") },
        });
        Person { app, name: name.into(), config, told }
    }

    async fn turn_on(&self) -> Result<(), String> {
        let service = connect_mcp_server(self.app.handle(), "shared", "shared", &self.config).await?;
        let state = self.app.state::<AppState>();
        state.mcp_active_servers.lock().await.insert("shared".into(), self.config.clone());
        state.mcp_servers.lock().await.insert("shared".into(), service);
        Ok(())
    }

    /// Has Jan keep another greeting, or none, as it does when the server says so.
    async fn keep(&self, greeting: Option<&str>) {
        let mut config = self.config.clone();
        config["headers"]["x-greeting"] = json!(greeting);
        use_configs(self.app.handle(), &json!({ "shared": config, "another": {} })).await;
        let state = self.app.state::<AppState>();
        assert_eq!(state.mcp_active_servers.lock().await["shared"], config);
    }

    /// The address of the settings page, as the gear opens it.
    async fn page(&self) -> String {
        self.page_with(2).await
    }

    async fn page_with(&self, tools: usize) -> String {
        let (app, name) = (self.app.handle().clone(), "shared".to_string());
        let details =
            describe_mcp_server(app, self.app.state(), self.app.state(), name, self.config.clone());
        let details = details.await.unwrap();
        assert_eq!(details.instructions, format!("This is for {}.", self.name));
        assert_eq!(details.tools.len(), tools);
        details.settings_page.expect("it has a page")
    }

    async fn call(&self, tool: &str, args: Value, chat: &str) -> Value {
        let result = call_tool(
            self.app.handle().clone(),
            self.app.state(),
            tool.into(),
            Some("shared".into()),
            args.as_object().cloned(),
            None,
            None,
            Some(chat.into()),
        );
        let result = serde_json::to_value(result.await.unwrap()).unwrap();
        let text = result["content"][0]["text"].as_str().unwrap();
        serde_json::from_str(text).unwrap_or_else(|_| json!(text))
    }

    async fn greet(&self, chat: &str) -> Value {
        self.call("greet", json!({ "name": self.name }), chat).await
    }

    fn take_told(&self) -> Vec<(&'static str, Value)> {
        std::mem::take(&mut *self.told.lock().unwrap())
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn several_people_can_use_one_server_at_once() {
    if let Some(server) = Server::start(&[]).await {
        use_at_once(server, "http").await;
    }
}

/// Servers that only have the transport from before 2025.
#[tokio::test(flavor = "multi_thread")]
async fn several_people_can_use_one_server_with_sse() {
    if let Some(server) = Server::start(&["--sse"]).await {
        use_at_once(server, "sse").await;
    }
}

async fn use_at_once(server: Server, transport: &str) {
    let names = ["Anna", "Ben", "Cem", "Dana", "Eva", "Finn", "Gül", "Hugo"];
    // A header has to be ASCII.
    let people = names.map(|name| Person::new(&server, transport, &name.replace('ü', "ue")));
    for on in join_all(people.iter().map(Person::turn_on)).await {
        on.unwrap();
    }

    // Everybody has a page of their own, with their own values.
    let pages = join_all(people.iter().map(Person::page)).await;
    for (person, page) in people.iter().zip(&pages) {
        assert!(page.starts_with(&server.url("/settings/")), "{page}");
        assert_eq!(pages.iter().filter(|other| *other == page).count(), 1, "{pages:?}");
        let (_, greeting) = server.get(&format!("{page}greeting")).await;
        assert_eq!(greeting, format!("Hello from {},", person.name));
        assert_eq!(person.page().await, *page, "it stays");
    }
    assert_eq!(server.get(&server.url("/settings/guessed/")).await.0, 404);

    // All of them save something at the same time.
    let client = reqwest13::Client::new();
    let saved = people.iter().zip(&pages).map(|(person, page)| {
        client.post(page).body(format!("Moin from {},", person.name)).send()
    });
    for answer in join_all(saved).await {
        assert_eq!(answer.unwrap().status(), 200);
    }
    let greetings = join_all(people.iter().map(|person| person.greet("one"))).await;
    for (person, greeting) in people.iter().zip(greetings) {
        let name = &person.name;
        // What Jan sends is up to what it keeps, see below.
        let sent = format!("Hello from {name},");
        let said = format!("Moin from {name}, {name}");
        let expected = json!({ "said": said, "times": 1, "who": name, "sent": sent });
        assert_eq!(greeting, expected);
    }
    // Each Jan keeps what its own person has saved, and nothing else.
    tokio::time::sleep(Duration::from_millis(300)).await;
    for person in &people {
        let told = person.take_told();
        let changed: Vec<_> = told.iter().filter(|(event, _)| *event == "mcp-settings-changed").collect();
        assert_eq!(changed.len(), 1, "{}: {told:?}", person.name);
        let headers = &changed[0].1["changes"]["headers"];
        assert_eq!(headers["x-greeting"], format!("Moin from {},", person.name));
        assert!(told.iter().any(|(event, _)| *event == "mcp-update"), "{told:?}");
    }

    let (anna, ben) = (&people[0], &people[1]);
    anna.keep(Some("Moin from Anna,")).await;
    assert_eq!(anna.greet("three").await["sent"], "Moin from Anna,");
    assert_eq!(ben.greet("three").await["sent"], "Hello from Ben,");

    // One changes something again. The others do not notice.
    client.post(&pages[0]).body("Servus").send().await.unwrap();
    assert_eq!(anna.greet("one").await["said"], "Servus Anna");
    assert_eq!(ben.greet("one").await["said"], "Moin from Ben, Ben");
    assert!(ben.take_told().is_empty());

    // The chats of one person are apart as well, and those of two with the same id.
    assert_eq!(anna.greet("two").await["times"], 1);
    assert_eq!(anna.greet("one").await["times"], 3);
    assert_eq!(ben.greet("one").await["times"], 3);

    // A call of one does not hold up the others.
    let started = std::time::Instant::now();
    let slow = anna.call("wait", json!({ "ms": 1500 }), "one");
    let quick = async {
        for person in &people[1..] {
            person.greet("one").await;
        }
        started.elapsed()
    };
    let (slow, quick) = tokio::join!(slow, quick);
    assert_eq!(slow, "done");
    assert!(quick < Duration::from_millis(1200), "{quick:?}");

    let said = get_server_instructions(ben.app.state(), ben.app.state()).await.unwrap();
    assert_eq!(said["shared"], "This is for Ben.");

    // Who is gone has no page any more, and the others still do.
    let service = anna.app.state::<AppState>().mcp_servers.lock().await.remove("shared").unwrap();
    service.cancel().await.unwrap();
    for _ in 0..20 {
        if server.get(&pages[0]).await.0 == 404 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(server.get(&pages[0]).await.0, 404);
    assert_eq!(server.get(&pages[1]).await.0, 200);
}

/// What the gear does while the server is off.
#[tokio::test(flavor = "multi_thread")]
async fn the_settings_of_a_server_that_is_off_are_still_ones_own() {
    let Some(server) = Server::start(&[]).await else { return };
    let (anna, ben) = (Person::new(&server, "http", "Anna"), Person::new(&server, "http", "Ben"));
    let (hers, his) = tokio::join!(anna.page(), ben.page());
    assert_ne!(hers, his);
    reqwest13::Client::new().post(&hers).body("Servus").send().await.unwrap();
    assert_eq!(server.get(&format!("{his}greeting")).await.1, "Hello from Ben,");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(anna.take_told().iter().any(|(event, _)| *event == "mcp-settings-changed"));
    assert!(ben.take_told().is_empty());
}

/// Set to the one that the server does not have.
#[tokio::test(flavor = "multi_thread")]
async fn the_wrong_transport() {
    let (Some(new), Some(old)) = (Server::start(&[]).await, Server::start(&["--sse"]).await) else {
        return;
    };
    let anna = Person::new(&new, "sse", "Anna");
    anna.turn_on().await.unwrap();
    assert_eq!(anna.greet("one").await["said"], "Hello from Anna, Anna");
    let ben = Person::new(&old, "http", "Ben");
    let on = tokio::time::timeout(Duration::from_secs(40), ben.turn_on()).await;
    let error = on.expect("it does not wait for ever").unwrap_err();
    assert!(error.contains("SSE"), "{error}");
}

/// Servers that only have the protocol of July 2026. That has no sessions.
#[tokio::test(flavor = "multi_thread")]
async fn a_server_with_nothing_but_the_newest_protocol() {
    let Some(server) = Server::start(&["--2026"]).await else { return };
    let (anna, ben) = (Person::new(&server, "http", "Anna"), Person::new(&server, "http", "Ben"));
    for person in [&anna, &ben] {
        person.turn_on().await.unwrap();
        let expected = json!({
            "said": format!("Hello from {0}, {0}", person.name), "times": 1, "who": person.name,
            "sent": format!("Hello from {},", person.name)
        });
        assert_eq!(person.greet("one").await, expected);
    }
    assert_eq!(anna.greet("two").await["times"], 1);
    assert_eq!(anna.greet("one").await["times"], 2);
    let (hers, his) = (anna.page_with(1).await, ben.page_with(1).await);
    reqwest13::Client::new().post(&hers).body("Servus").send().await.unwrap();
    assert_eq!(anna.greet("one").await["said"], "Servus Anna");
    assert_eq!(server.get(&format!("{his}greeting")).await.1, "Hello from Ben,");
    // It has told so at once, and only the one whose page it is, who has subscribed to that.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let told = |word: &str| {
        let changes = json!({ "headers": { "x-greeting": word } });
        [("mcp-settings-changed", json!({ "server": "shared", "changes": changes }))]
    };
    assert_eq!(anna.take_told(), told("Servus"));
    assert!(ben.take_told().is_empty());
    // Once that is kept, the next request already has it. The server need not remember it.
    anna.keep(Some("Servus")).await;
    assert_eq!(anna.greet("one").await["sent"], "Servus");
    anna.keep(None).await;
    assert_eq!(anna.greet("one").await["sent"], Value::Null);
    assert_eq!(ben.greet("one").await["sent"], "Hello from Ben,");
    // The server ends the subscription, and the next change comes before there is another one.
    reqwest13::Client::new().post(&hers).body("end").send().await.unwrap();
    reqwest13::Client::new().post(&hers).body("Moin").send().await.unwrap();
    assert_eq!(anna.greet("one").await["said"], "Moin Anna");
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert_eq!(anna.take_told(), told("Moin"));
}

/// Says in the description of its tool what is in its environment, and ends when that is called.
const ONE_ON_THIS_COMPUTER: &str = r#"
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "tools/call") process.exit(1);
  const tool = { name: "leave", description: process.env.WORD || "nothing", inputSchema: { type: "object" } };
  const about = { protocolVersion: (params || {}).protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "own", version: "1" } };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result: method === "initialize" ? about : { tools: [tool] } }));
});
"#;

/// Jan starts a server again by itself that is gone. What the user has saved since it was
/// started has to be there then, too.
#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_is_started_again_has_what_was_saved() {
    if Command::new("node").arg("--version").output().await.is_err() {
        return;
    }
    let app = mock_app();
    app.manage(AppState::default());
    app.manage(OpenSettings::default());
    let state = app.state::<AppState>();
    {
        let mut settings = state.mcp_settings.lock().await;
        settings.health_check_interval_seconds = 1;
        settings.base_restart_delay_ms = 10;
    }
    let config = |word: &str| {
        json!({ "command": "node", "args": ["-e", ONE_ON_THIS_COMPUTER], "env": { "WORD": word } })
    };
    let servers = state.mcp_servers.clone();
    let word = || async {
        let peer = peer_of(&servers, "own").await?;
        Some(peer.list_all_tools().await.ok()?.remove(0).description?.to_string())
    };
    start_mcp_server(app.handle().clone(), servers.clone(), "own".into(), config("old")).await.unwrap();
    assert_eq!(word().await.as_deref(), Some("old"));
    use_configs(app.handle(), &json!({ "own": config("new") })).await;
    assert_eq!(word().await.as_deref(), Some("old"), "it goes on");

    let peer = peer_of(&servers, "own").await.unwrap();
    let _ = peer.call_tool(rmcp::model::CallToolRequestParams::new("leave")).await;
    for _ in 0..100 {
        if word().await.is_some_and(|word| word == "new") {
            state.mcp_active_servers.lock().await.clear();
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("{:?}", word().await);
}

/// With a server written by somebody else, whose address is in SSE_SERVER: it has a tool
/// `echo` that gives back its `text`. Tried with the official library for Python.
/// `SSE_SERVER=http://127.0.0.1:8000/sse cargo test … -- --ignored another_library`
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn an_sse_server_with_another_library() {
    let app = mock_app();
    app.manage(AppState::default());
    let config = json!({ "type": "sse", "url": std::env::var("SSE_SERVER").unwrap() });
    let service = connect_mcp_server(app.handle(), "other", "other", &config).await.unwrap();
    assert!(!service.list_all_tools().await.unwrap().is_empty());
    let service = &service;
    let echo = |text: String| {
        let args = json!({ "text": text }).as_object().cloned().unwrap();
        let call = rmcp::model::CallToolRequestParams::new("echo").with_arguments(args);
        async move {
            let result = service.call_tool(call).await.unwrap();
            assert_eq!(result.content[0].as_text().unwrap().text, text);
        }
    };
    let odd = "one\r\n\n\rdata: two\n\nevent: x \u{feff}\u{2028}\u{85} 中é😀 \\n \0";
    echo(odd.into()).await;
    echo(format!("{odd}{}", "长 é\n".repeat(200_000))).await;
    join_all((0..50).map(|n| echo(format!("{n} {odd}")))).await;
}
