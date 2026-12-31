//! Server-Sent Events, as https://html.spec.whatwg.org/multipage/server-sent-events.html has them.

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Event {
    /// `message` where nothing is said.
    pub kind: String,
    pub data: String,
}

/// Takes the events out of a stream that comes in pieces of any size.
#[derive(Debug, Default)]
pub(crate) struct Events {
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
    /// The events that are complete with `bytes`.
    pub fn add(&mut self, bytes: &[u8]) -> Vec<Event> {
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

    fn end_line(&mut self, line: &str) -> Option<Event> {
        let marked = line.strip_prefix('\u{feff}').filter(|_| !self.begun);
        let line = marked.unwrap_or(line);
        self.begun = true;
        if line.is_empty() {
            let kind = std::mem::take(&mut self.kind);
            let data = std::mem::take(&mut self.data);
            let kind = if kind.is_empty() { "message".into() } else { kind };
            return (!data.is_empty()).then(|| Event { kind, data: data.join("\n") });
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
        .map(|(kind, data)| Event { kind: kind.to_string(), data: data.to_string() });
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
        let one = [Event { kind: "message".to_string(), data: "x".to_string() }];
        assert_eq!(found("\u{feff}data: x\n\n"), one);
        assert_eq!(found("\u{feff}\ndata: x\n\n"), one);
        for nothing in ["\u{feff}\u{feff}data: x\n\n", "\n\u{feff}data: x\n\n", " data: x\n\n"] {
            assert_eq!(found(nothing), [], "{nothing:?}");
        }
    }
}
