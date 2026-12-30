//! Which servers are at a call.

use std::collections::BTreeMap;
use std::sync::Mutex;

/// How many calls the servers are at.
static CALLS: Mutex<BTreeMap<String, usize>> = Mutex::new(BTreeMap::new());

/// Tells that a server is at a call, for as long as this lives. Many do only one thing
/// at a time, so that they answer nothing else meanwhile, and are not dead for that.
pub(crate) struct Call(String);

impl Call {
    pub(crate) fn of(server: &str) -> Call {
        *CALLS.lock().unwrap().entry(server.to_string()).or_default() += 1;
        Call(server.to_string())
    }

    pub(super) fn is_running(server: &str) -> bool {
        CALLS.lock().unwrap().contains_key(server)
    }
}

impl Drop for Call {
    fn drop(&mut self) {
        let mut calls = CALLS.lock().unwrap();
        if let Some(count) = calls.get_mut(&self.0) {
            *count -= 1;
            if *count == 0 {
                calls.remove(&self.0);
            }
        }
    }
}
