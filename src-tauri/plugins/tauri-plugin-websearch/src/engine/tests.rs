use super::*;
use crate::{ProxyConfig, ResponseFormat};
use std::io::{Read, Write};
use std::net::TcpListener;

/// The presets the settings page offers: what it fills in has to work here.
fn preset(name: &str) -> SearchConfig {
    let all: Vec<serde_json::Value> = serde_json::from_str(include_str!(
        "../../../../../web-app/src/constants/webSearchPresets.json"
    ))
    .unwrap();
    let entry = all.into_iter().find(|p| p["name"] == name).expect(name);
    serde_json::from_value(entry["config"].clone()).unwrap()
}

fn parse(config: &SearchConfig, body: &str) -> Vec<SearchResult> {
    parse::parse_results(
        config,
        body,
        &Url::parse(&config.url.replace(['{', '}'], "")).unwrap(),
        5,
        500,
    )
    .unwrap()
}

fn with(search: &SearchConfig, proxy: Option<&ProxyConfig>) -> WebAccess {
    WebAccess { search: search.clone(), proxy: proxy.cloned(), ..Default::default() }
}

fn request(config: &SearchConfig, query: &str) -> reqwest::Request {
    build_request(&http_client(&WebAccess::default()).unwrap(), &with(config, None), query, 5)
        .unwrap()
        .build()
        .unwrap()
}

fn body(request: &reqwest::Request) -> String {
    String::from_utf8(request.body().unwrap().as_bytes().unwrap().to_vec()).unwrap()
}

/// Serves one canned response and returns the request it got.
fn serve(response: String) -> (String, std::thread::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut buffer = [0; 8192];
        let read = stream.read(&mut buffer).unwrap();
        stream.write_all(response.as_bytes()).unwrap();
        String::from_utf8_lossy(&buffer[..read]).into_owned()
    });
    (address, server)
}

fn http(status: &str, kind: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

#[test]
fn every_preset_builds_a_request_with_and_without_a_key() {
    let all: Vec<serde_json::Value> = serde_json::from_str(include_str!(
        "../../../../../web-app/src/constants/webSearchPresets.json"
    ))
    .unwrap();
    assert!(all.len() >= 8);
    for entry in all {
        let name = entry["name"].as_str().unwrap();
        let mut config = preset(name);
        for key in ["", "k-1"] {
            config.api_key = key.into();
            let request = request(&config, "say \"hi\" & 50%\nüber");
            let text = format!("{} {:?}", request.url(), request.headers());
            assert!(
                !text.contains("$("),
                "{name}: {text}"
            );
            if request.method() == "POST" && body(&request).starts_with('{') {
                let sent: serde_json::Value = serde_json::from_str(&body(&request)).expect(name);
                assert!(
                    sent.to_string().contains("say \\\"hi\\\" & 50%\\n"),
                    "{name}: {sent}"
                );
            }
        }
    }
}

#[test]
fn query_is_escaped_for_where_it_goes() {
    let config = SearchConfig {
        url: "https://s.test/find?q=$(QUERY)&n=$(Count)&k=$(apikey)&x=%24(COUNT)$(OTHER)".into(),
        api_key: "a/b".into(),
        ..Default::default()
    };
    // A query that looks like a macro stays a query.
    let request = request(&config, "C++ $(APIKEY) 搜索");
    assert_eq!(request.method(), "GET");
    assert_eq!(
        request.url().as_str(),
        "https://s.test/find?q=C%2B%2B%20%24%28APIKEY%29%20%E6%90%9C%E7%B4%A2&n=5&k=a%2Fb&x=$(COUNT)$(OTHER)"
    );
}

#[test]
fn form_bodies_are_url_encoded() {
    let request = request(&preset("DuckDuckGo"), "a&b=c d");
    assert_eq!(body(&request), "q=a%26b%3Dc%20d");
}

#[test]
fn key_headers_wait_for_a_key() {
    let mut config = preset("Exa");
    assert!(!request(&config, "x").headers().contains_key("x-api-key"));
    config.api_key = " secret ".into();
    assert_eq!(request(&config, "x").headers()["x-api-key"], "secret");
}

#[test]
fn bad_settings_are_named() {
    let client = http_client(&WebAccess::default()).unwrap();
    let error = |config: SearchConfig| build_request(&client, &with(&config, None), "q", 5).unwrap_err();
    let url = "https://s.test/".to_string();
    assert!(error(SearchConfig {
        url: "s.test/?q=$(QUERY)".into(),
        ..Default::default()
    })
    .contains("http(s)"));
    assert!(error(SearchConfig {
        url: "file:///etc/passwd".into(),
        ..Default::default()
    })
    .contains("http(s)"));
    assert!(error(SearchConfig {
        url,
        headers: "oops".into(),
        ..Default::default()
    })
    .contains("'oops'"));
}

#[test]
fn reads_yacy_and_strips_markup() {
    let found = parse(
        &preset("YaCy"),
        r#"{"channels":[{"title":"YaCy","items":[
            {"title":"Rust &amp; C","link":"https://a.test/1","description":"a <b>fast</b>\n language","pubDate":"Tue, 29 Dec 2026 00:00:00 +0000"},
            {"title":"no link","link":""}]}]}"#,
    );
    assert_eq!(
        found,
        vec![SearchResult {
            title: "Rust & C".into(),
            url: "https://a.test/1".into(),
            snippet: "a fast language".into(),
            published_at: Some("Tue, 29 Dec 2026 00:00:00 +0000".into()),
        }]
    );
}

#[test]
fn reads_duckduckgo_and_skips_ads() {
    let found = parse(
        &preset("DuckDuckGo"),
        r#"<html><title>q</title><div class="results">
          <div class="result web-result result--ad"><a class="result__a" href="https://ad.test">Ad</a></div>
          <div class="result web-result"><h2><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.test%2Fx%3Fy%3D1&amp;rut=9">First</a></h2>
            <a class="result__snippet" href="z">About <b>rust</b>.</a></div>
          <div class="result web-result"><h2><a class="result__a" href="https://b.test/">Second</a></h2></div></div></html>"#,
    );
    assert_eq!(found[0].url, "https://a.test/x?y=1");
    assert_eq!(found[0].snippet, "About rust.");
    assert_eq!(found[1].url, "https://b.test/");
    assert_eq!(found.len(), 2);
}

#[test]
fn reads_bing_rss() {
    let found = parse(
        &preset("Bing"),
        r#"<?xml version="1.0" encoding="utf-8" ?><rss version="2.0"><channel><title>Bing: rust</title><link>http://www.bing.com</link>
           <item><title>Rust</title><link>https://rust-lang.org/</link><description>Fast &amp;amp; safe</description><pubDate>Mon, 28 Dec 2026</pubDate></item></channel></rss>"#,
    );
    assert_eq!(found[0].title, "Rust");
    assert_eq!(found[0].snippet, "Fast & safe");
    assert_eq!(found[0].published_at.as_deref(), Some("Mon, 28 Dec 2026"));
}

#[test]
fn reads_yandex_base64_xml() {
    let config = preset("Yandex");
    let envelope = |xml: &str| {
        use base64::Engine as _;
        let data = base64::engine::general_purpose::STANDARD.encode(xml);
        serde_json::json!({ "rawData": data }).to_string()
    };
    let found = parse(
        &config,
        &envelope(
            r#"<?xml version="1.0" encoding="utf-8"?><yandexsearch version="1.0"><response><results><grouping><group><doc id="1">
            <url>https://a.test/</url><title>The <hlword>Rust</hlword> book</title><modtime>20261228T000000</modtime>
            <passages><passage>Learn <hlword>rust</hlword> here</passage></passages></doc></group></grouping></results></response></yandexsearch>"#,
        ),
    );
    assert_eq!(found[0].title, "The Rust book");
    assert_eq!(found[0].snippet, "Learn rust here");

    let refused = envelope(
        r#"<yandexsearch><response><error code="42">Invalid key</error></response></yandexsearch>"#,
    );
    let error =
        parse::parse_results(&config, &refused, &Url::parse(&config.url).unwrap(), 5, 500).unwrap_err();
    assert!(error.contains("Invalid key"), "{error}");
}

#[test]
fn reads_exa_text_inside_an_event_stream() {
    let text = "Title: One\nURL: https://a.test/\nPublished: N/A\nAuthor: N/A\nHighlights:\nFirst\nlines\n\n---\n\n\
                Title: Two\nURL: https://b.test/\nPublished: 2026-12-01\nAuthor: X\nHighlights:\nSecond";
    let event = serde_json::json!({"result": {"content": [{"type": "text", "text": text}]}});
    let found = parse(
        &preset("Exa"),
        &format!("event: message\ndata: {event}\n\n"),
    );
    assert_eq!(found.len(), 2);
    assert_eq!(
        (found[0].title.as_str(), found[0].snippet.as_str()),
        ("One", "First lines")
    );
    assert_eq!(found[0].published_at, None);
    assert_eq!(found[1].published_at.as_deref(), Some("2026-12-01"));
}

#[test]
fn reads_the_other_json_presets() {
    let tavily = r#"{"results":[{"title":"T","url":"https://a.test/","content":"c"}]}"#;
    assert_eq!(parse(&preset("Tavily"), tavily)[0].snippet, "c");
    assert_eq!(parse(&preset("SearXNG"), tavily)[0].url, "https://a.test/");
    let you =
        r#"{"results":{"web":[{"title":"Y","url":"https://b.test/","snippets":["one","two"]}]}}"#;
    assert_eq!(
        parse(&preset("You.com (API key)"), you)[0].snippet,
        "one two"
    );
    let event =
        serde_json::json!({"result": {"content": [{"type": "text", "text": you}]}}).to_string();
    assert_eq!(parse(&preset("You.com"), &event)[0].title, "Y");
}

#[test]
fn an_unexpected_answer_is_quoted() {
    let config = preset("SearXNG");
    let error = parse::parse_results(
        &config,
        r#"{"error":"quota exceeded"}"#,
        &Url::parse("http://localhost/").unwrap(),
        5,
        500,
    )
    .unwrap_err();
    assert!(
        error.contains("list 'results'") && error.contains("quota exceeded"),
        "{error}"
    );
    // You.com says in a sentence that there were too many searches.
    let late = r#"{"result":{"content":[{"text":"Error: Rate limited. Please try again later."}]}}"#;
    let why = parse::parse_results(&preset("You.com"), late, &Url::parse("https://you.com").unwrap(), 5, 500).unwrap_err();
    assert!(why.ends_with("It starts with: Error: Rate limited. Please try again later."), "{why}");
}

#[test]
fn relative_and_foreign_links() {
    let config = SearchConfig {
        url: "https://s.test/find".into(),
        format: ResponseFormat::Html,
        results: "li".into(),
        title: "a".into(),
        link: "a@href".into(),
        ..Default::default()
    };
    let found = parse(
        &config,
        r#"<title>x</title><li><a href="/p?a=1">P</a><li><a href="javascript:void(0)">J</a>"#,
    );
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].url, "https://s.test/p?a=1");
}

#[test]
fn pages_become_readable_text() {
    let (title, text) = page::readable(
        "<html><head><title> A\n page </title><script>x()</script></head><body><nav>Menu</nav>\
         <h1>Top</h1><p>One <b>two</b>, three.</p><ul><li>a<li>b</ul><pre>x\n  y</pre>\
         <table><tr><td>1</td><td>2</td></tr></table><footer>f</footer></body></html>",
    );
    assert_eq!(title, "A page");
    assert_eq!(
        text,
        "# Top\n\nOne two, three.\n\n- a\n- b\n\nx\n  y\n\n1 | 2"
    );
}

#[test]
fn charsets_are_honoured() {
    let gbk = encoding_rs::GBK.encode("中文").0;
    assert_eq!(page::decode(&gbk, "text/html; charset=GBK"), "中文");
    let mut html = b"<meta charset=\"gb2312\">".to_vec();
    html.extend_from_slice(&gbk);
    assert!(page::decode(&html, "text/html").ends_with("中文"));
    assert_eq!(page::decode("中文".as_bytes(), ""), "中文");
}

#[test]
fn the_user_sets_how_much_there_is() {
    let counts = |default_results, most_results| {
        let limits = WebLimits { default_results, most_results, ..Default::default() };
        [None, Some(0), Some(3), Some(900)].map(|count| count_for(&limits, count))
    };
    assert_eq!(counts(5, 20), [5, 5, 3, 20]);
    assert_eq!(counts(2, 0), [2, 2, 3, 900]);
    assert_eq!(counts(0, 7), [7, 7, 3, 7]);
    assert_eq!(counts(50, 10), [10, 10, 3, 10]);

    let mut config = preset("SearXNG");
    config.url = "http://localhost/".into();
    let long = format!(r#"{{"results":[{{"title":"a","url":"http://a","content":"{}"}}]}}"#, "x".repeat(900));
    let snippet = |most| parse::parse_results(&config, &long, &Url::parse(&config.url).unwrap(), 5, most).unwrap()[0].snippet.chars().count();
    assert_eq!((snippet(0), snippet(500) <= 501, snippet(20) <= 21), (900, true, true));
}

#[tokio::test]
async fn reads_as_much_of_a_page_as_the_user_wants_and_says_who_it_is() {
    use std::io::{Read, Write};
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/", server.local_addr().unwrap());
    let served = std::thread::spawn(move || {
        [(); 2].map(|_| {
            let (mut client, _) = server.accept().unwrap();
            let mut asked = [0; 4096];
            let n = client.read(&mut asked).unwrap();
            let _ = write!(client, "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n{}", "x".repeat(1_500_000));
            String::from_utf8_lossy(&asked[..n]).to_lowercase()
        })
    });
    let mut access = WebAccess { user_agent: "Mine/1".into(), ..Default::default() };
    let client = http_client(&access).unwrap();
    access.limits.page_megabytes = 1;
    let request = client.get(&url).header(USER_AGENT, user_agent(&access).unwrap());
    assert!(send(request, &access.limits).await.err().unwrap().contains("too large"));
    access.limits.page_megabytes = 0;
    access.user_agent = " ".into();
    let request = client.get(&url).header(USER_AGENT, user_agent(&access).unwrap());
    assert_eq!(send(request, &access.limits).await.ok().unwrap().text.len(), 1_500_000);
    let [first, second] = served.join().unwrap();
    assert!(first.contains("user-agent: mine/1\r\n") && second.contains("chrome/96"));
}

#[tokio::test]
async fn searches_over_http() {
    let (address, server) = serve(http(
        "200 OK",
        "application/json",
        r#"{"results":[{"title":"T","url":"https://a.test/","content":"c"}]}"#,
    ));
    let mut config = preset("SearXNG");
    config.url = format!("{address}/search?q=$(QUERY)&format=json");
    let found = search_with(&with(&config, None), "two words", 5).await.unwrap();
    assert_eq!(found[0].title, "T");
    assert!(server
        .join()
        .unwrap()
        .starts_with("GET /search?q=two%20words&format=json HTTP/1.1"));
}

#[tokio::test]
async fn failures_say_why_without_leaking_the_key() {
    let (address, server) = serve(http(
        "202 Accepted",
        "text/html",
        "<body>Confirm you are human</body>",
    ));
    let mut config = preset("SearXNG");
    config.url = format!("{address}/?q=$(QUERY)&key=$(APIKEY)");
    config.api_key = "s3cret".into();
    let error = search_with(&with(&config, None), "x", 5).await.unwrap_err();
    assert!(
        error.contains("202") && error.contains("Confirm you are human"),
        "{error}"
    );
    server.join().unwrap();
    // Nothing listens there any more.
    let error = search_with(&with(&config, None), "x", 5).await.unwrap_err();
    assert!(
        error.contains("Request failed") && !error.contains("s3cret"),
        "{error}"
    );
    let error = search_with(&WebAccess::default(), "x", 5)
        .await
        .unwrap_err();
    assert!(error.contains("No search engine is set up"), "{error}");
}

#[tokio::test]
async fn proxy_is_used_except_for_bypassed_hosts() {
    let (address, server) = serve(http("200 OK", "application/json", r#"{"results":[]}"#));
    let proxy = ProxyConfig {
        url: address,
        username: "u".into(),
        password: "p".into(),
        ..Default::default()
    };
    let mut config = preset("SearXNG");
    config.url = "http://search.invalid/?q=$(QUERY)".into();
    assert!(search_with(&with(&config, Some(&proxy)), "x", 5)
        .await
        .unwrap()
        .is_empty());
    let seen = server.join().unwrap().to_ascii_lowercase();
    assert!(seen.starts_with("get http://search.invalid/?q=x"), "{seen}");
    assert!(seen.contains("proxy-authorization: basic dtpw"), "{seen}");

    let bypass = ProxyConfig {
        bypass: vec!["*.invalid".into()],
        ..proxy
    };
    let error = search_with(&with(&config, Some(&bypass)), "x", 5)
        .await
        .unwrap_err();
    assert!(!error.contains("refused"), "{error}");
}

/// A server that takes the question and never answers.
#[tokio::test]
async fn waits_as_long_as_the_settings_say() {
    let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let mut config = preset("SearXNG");
    config.url = format!("http://{}/?q=$(QUERY)", silent.local_addr().unwrap());
    let mut access = with(&config, None);
    access.limits.timeout_seconds = 1;
    let started = std::time::Instant::now();
    assert!(search_with(&access, "x", 5).await.is_err());
    assert!((1..5).contains(&started.elapsed().as_secs()));
    access.limits.timeout_seconds = 0;
    let search = search_with(&access, "x", 5);
    assert!(tokio::time::timeout(std::time::Duration::from_secs(2), search).await.is_err());
}

/// Asks the real engines: `cargo test -- --ignored live --nocapture`. With `JAN_TEST_ENGINES`, only
/// those, such as `YaCy,SearXNG` if they run on this computer.
#[tokio::test]
#[ignore = "needs the internet"]
async fn live() {
    let engines = std::env::var("JAN_TEST_ENGINES");
    let engines = engines.as_deref().unwrap_or("Bing,DuckDuckGo,Exa,You.com");
    for name in engines.split(',') {
        for query in ["rust programming language", "天气 北京", "C++ \"std::move\" & 50% + ü"] {
            println!("{name}, {query}: {:#?}", search_with(&with(&preset(name), None), query, 3).await);
        }
    }
    for url in ["https://www.rust-lang.org/", "https://zh.wikipedia.org/wiki/北京市", "https://example.com/none"] {
        match fetch(url).await {
            Ok(page) => println!("{}\n{}", page.title, parse::clip(&page.content, 700)),
            Err(why) => println!("{url}: {why}"),
        }
    }
}
