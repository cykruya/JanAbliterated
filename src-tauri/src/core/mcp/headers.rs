//! The headers a server on the network gets with every request, as the settings have them
//! now. A connection that is already open would otherwise go on with those it began with,
//! and a server without sessions has nothing else to know the user's settings by.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, RwLock};

use futures_util::stream::BoxStream;
use reqwest13::header::{HeaderMap, HeaderName, HeaderValue};
use rmcp::model::ClientJsonRpcMessage;
use rmcp::transport::streamable_http_client::{
    StreamableHttpClient, StreamableHttpError, StreamableHttpPostResponse,
};
use serde_json::{Map, Value};
use sse_stream::{Error as SseError, Sse};

/// Those the SDK sets itself. It refuses to send others of the same name.
const OF_THE_PROTOCOL: [&str; 3] = ["accept", "mcp-session-id", "last-event-id"];

/// Shared by everything that speaks for one connection.
#[derive(Debug, Clone, Default)]
pub struct Headers(Arc<RwLock<HeaderMap>>);

impl Headers {
    /// To the `headers` of a server in `mcp_config.json`. What no header can be is left out.
    pub fn set(&self, headers: &Map<String, Value>) {
        let of = |(name, value): (&String, &Value)| {
            let name = HeaderName::from_bytes(name.as_bytes()).ok()?;
            Some((name, HeaderValue::from_str(value.as_str()?).ok()?))
        };
        *self.0.write().unwrap() = headers.iter().filter_map(of).collect();
    }

    pub fn get(&self) -> HeaderMap {
        self.0.read().unwrap().clone()
    }

    /// Together with the `own` ones of a request, which go first.
    fn with(&self, own: HashMap<HeaderName, HeaderValue>) -> HashMap<HeaderName, HeaderValue> {
        let headers = self.0.read().unwrap();
        let users = headers.iter().filter(|(name, _)| !OF_THE_PROTOCOL.contains(&name.as_str()));
        users.map(|(name, value)| (name.clone(), value.clone())).chain(own).collect()
    }
}

/// A client that adds them.
#[derive(Clone)]
pub struct WithHeaders<C> {
    pub client: C,
    pub headers: Headers,
}

type Own = HashMap<HeaderName, HeaderValue>;
type Failure<C> = StreamableHttpError<<C as StreamableHttpClient>::Error>;
type Stream = BoxStream<'static, Result<Sse, SseError>>;

impl<C: StreamableHttpClient + Sync> StreamableHttpClient for WithHeaders<C> {
    type Error = C::Error;

    fn post_message(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session: Option<Arc<str>>,
        auth: Option<String>,
        own: Own,
    ) -> impl Future<Output = Result<StreamableHttpPostResponse, Failure<C>>> + Send + '_ {
        self.client.post_message(uri, message, session, auth, self.headers.with(own))
    }

    fn post_message_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session: Option<Arc<str>>,
        auth: Option<String>,
        own: Own,
        max: usize,
    ) -> impl Future<Output = Result<StreamableHttpPostResponse, Failure<C>>> + Send + '_ {
        let all = self.headers.with(own);
        self.client.post_message_with_max_sse_event_size(uri, message, session, auth, all, max)
    }

    fn delete_session(
        &self,
        uri: Arc<str>,
        session: Arc<str>,
        auth: Option<String>,
        own: Own,
    ) -> impl Future<Output = Result<(), Failure<C>>> + Send + '_ {
        self.client.delete_session(uri, session, auth, self.headers.with(own))
    }

    fn get_stream(
        &self,
        uri: Arc<str>,
        session: Option<Arc<str>>,
        last: Option<String>,
        auth: Option<String>,
        own: Own,
    ) -> impl Future<Output = Result<Stream, Failure<C>>> + Send + '_ {
        self.client.get_stream(uri, session, last, auth, self.headers.with(own))
    }

    fn get_stream_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        session: Option<Arc<str>>,
        last: Option<String>,
        auth: Option<String>,
        own: Own,
        max: usize,
    ) -> impl Future<Output = Result<Stream, Failure<C>>> + Send + '_ {
        let all = self.headers.with(own);
        self.client.get_stream_with_max_sse_event_size(uri, session, last, auth, all, max)
    }
}
