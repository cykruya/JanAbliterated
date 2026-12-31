//! The transport of MCP servers from before 2025, "HTTP+SSE": the server sends all it has to
//! say on one long answer, a stream of events, and says there where it takes messages. The
//! SDK does not have it any more, but there still are servers without the newer one.

use std::sync::Arc;

use futures_util::StreamExt;
use reqwest13::header::{ACCEPT, CONTENT_TYPE};
use reqwest13::{Client, Response, Url};
use rmcp::service::{RoleClient, RxJsonRpcMessage, TxJsonRpcMessage};
use rmcp::transport::auth::AuthorizationManager;
use rmcp::transport::Transport;
use tokio::sync::{mpsc, oneshot, Mutex};

use super::headers::Headers;

const STREAM: &str = "text/event-stream";

type Login = Arc<Mutex<AuthorizationManager>>;

/// How to reach the server: with the headers of the user, and the token of a login.
#[derive(Clone)]
struct Http {
    client: Client,
    headers: Headers,
    login: Option<Login>,
}

impl Http {
    async fn send(&self, request: reqwest13::RequestBuilder) -> Result<Response, SseError> {
        let request = match &self.login {
            Some(login) => {
                let token = login.lock().await.get_access_token().await;
                request.bearer_auth(token.map_err(SseError::new)?)
            }
            None => request,
        };
        let answer = request.headers(self.headers.get()).send().await.map_err(SseError::new)?;
        answer.error_for_status().map_err(SseError::new)
    }
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct SseError(String);

impl SseError {
    fn new(error: impl std::fmt::Display) -> Self {
        SseError(error.to_string())
    }
}

pub struct SseTransport {
    http: Http,
    /// Where the server takes messages.
    endpoint: Url,
    messages: mpsc::Receiver<RxJsonRpcMessage<RoleClient>>,
    reader: tokio::task::JoinHandle<()>,
}

impl Drop for SseTransport {
    fn drop(&mut self) {
        self.reader.abort();
    }
}

impl SseTransport {
    /// Connect to the server at `url`. Fails if it does not speak this transport there.
    pub async fn connect(
        client: Client,
        headers: Headers,
        login: Option<Login>,
        url: &str,
    ) -> Result<Self, SseError> {
        let http = Http { client, headers, login };
        let answer = http.send(http.client.get(url).header(ACCEPT, STREAM)).await?;
        let kind = answer.headers().get(CONTENT_TYPE).and_then(|kind| kind.to_str().ok());
        if !kind.is_some_and(|kind| kind.starts_with(STREAM)) {
            return Err(SseError(format!("{url} is no stream of events, but {kind:?}")));
        }
        let own = answer.url().clone();
        let (first, endpoint) = oneshot::channel();
        let (send, messages) = mpsc::channel(64);
        let reader = tokio::spawn(read(answer, first, send));
        let endpoint = endpoint.await.map_err(|_| SseError(format!("{url} has no address for messages")));
        let endpoint = endpoint.and_then(|endpoint| own.join(&endpoint).map_err(SseError::new));
        match endpoint {
            // Anywhere else, the headers and the token would go to somebody else.
            Ok(endpoint) if endpoint.origin() == own.origin() => {
                Ok(SseTransport { http, endpoint, messages, reader })
            }
            other => {
                reader.abort();
                Err(other.err().unwrap_or(SseError(format!("{url} wants messages to go to another server"))))
            }
        }
    }
}

impl Transport<RoleClient> for SseTransport {
    type Error = SseError;

    fn send(
        &mut self,
        message: TxJsonRpcMessage<RoleClient>,
    ) -> impl std::future::Future<Output = Result<(), SseError>> + Send + 'static {
        let (http, endpoint) = (self.http.clone(), self.endpoint.clone());
        async move { http.send(http.client.post(endpoint).json(&message)).await.map(drop) }
    }

    async fn receive(&mut self) -> Option<RxJsonRpcMessage<RoleClient>> {
        self.messages.recv().await
    }

    async fn close(&mut self) -> Result<(), SseError> {
        self.reader.abort();
        Ok(())
    }
}

/// Pass on what the server says, until it or the one who listens is gone.
async fn read(
    answer: Response,
    endpoint: oneshot::Sender<String>,
    messages: mpsc::Sender<RxJsonRpcMessage<RoleClient>>,
) {
    let mut endpoint = Some(endpoint);
    let mut events = Events::default();
    let mut stream = answer.bytes_stream();
    while let Some(Ok(bytes)) = stream.next().await {
        for (kind, data) in events.add(&bytes) {
            match &*kind {
                "endpoint" => {
                    if let Some(endpoint) = endpoint.take() {
                        let _ = endpoint.send(data);
                    }
                }
                "message" => match serde_json::from_str(&data) {
                    Ok(message) => {
                        if messages.send(message).await.is_err() {
                            return;
                        }
                    }
                    Err(e) => log::warn!("an MCP server has sent something that is no message: {e}"),
                },
                _ => {}
            }
        }
    }
}

/// Takes the events out of a stream that comes in pieces of any size.
#[derive(Default)]
struct Events {
    /// The line that is not complete yet.
    line: Vec<u8>,
    /// Whether the last piece ended with a CR, to which an LF may still belong.
    after_cr: bool,
    /// Whether there has been a line. The first one may have a byte order mark.
    begun: bool,
    kind: String,
    data: Vec<String>,
}

impl Events {
    /// The kind and the data of each event that is complete with `bytes`.
    fn add(&mut self, bytes: &[u8]) -> Vec<(String, String)> {
        let mut events = Vec::new();
        for &byte in bytes {
            match byte {
                b'\n' if self.after_cr => {}
                b'\r' | b'\n' => {
                    let line = std::mem::take(&mut self.line);
                    events.extend(self.end_line(&String::from_utf8_lossy(&line)));
                }
                _ => self.line.push(byte),
            }
            self.after_cr = byte == b'\r';
        }
        events
    }

    fn end_line(&mut self, line: &str) -> Option<(String, String)> {
        let marked = line.strip_prefix('\u{feff}').filter(|_| !self.begun);
        let line = marked.unwrap_or(line);
        self.begun = true;
        if line.is_empty() {
            let kind = std::mem::take(&mut self.kind);
            let data = std::mem::take(&mut self.data);
            let kind = if kind.is_empty() { "message".into() } else { kind };
            return (!data.is_empty()).then(|| (kind, data.join("\n")));
        }
        let (name, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match name {
            "event" => self.kind = value.into(),
            "data" => self.data.push(value.into()),
            _ => {}
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_are_found_however_they_come() {
        let text = ": hello\r\nevent: endpoint\r\ndata: /m?a=1\r\n\r\n\
                    data: {\"a\":\ndata:  \"ü中\"}\nid: 7\n\nevent: ping\n\nevent:x\rdata\r\rdata: no end";
        let expected = [
            ("endpoint", "/m?a=1"),
            ("message", "{\"a\":\n \"ü中\"}"),
            ("x", ""),
        ]
        .map(|(kind, data)| (kind.to_string(), data.to_string()));
        for size in 1..text.len() {
            let mut events = Events::default();
            let found: Vec<_> =
                text.as_bytes().chunks(size).flat_map(|piece| events.add(piece)).collect();
            assert_eq!(found, expected, "in pieces of {size}");
        }
    }

    /// As the libraries of others and the browsers have it.
    #[test]
    fn a_byte_order_mark_is_one_at_the_beginning_only() {
        let found = |text: &str| Events::default().add(text.as_bytes());
        let one = [("message".to_string(), "x".to_string())];
        assert_eq!(found("\u{feff}data: x\n\n"), one);
        assert_eq!(found("\u{feff}\ndata: x\n\n"), one);
        for nothing in ["\u{feff}\u{feff}data: x\n\n", "\n\u{feff}data: x\n\n", " data: x\n\n"] {
            assert_eq!(found(nothing), [], "{nothing:?}");
        }
    }
}
