//! The `shell` tool outside the AppContainer, as far as the user allows it in
//! Settings > Shell: with the rights Jan has, as administrator, or as
//! TrustedInstaller.
//!
//! Jan itself does not run elevated. The first command of a conversation that needs
//! more rights has Windows ask the user for them, with a UAC prompt. If they agree, ssh-bridge
//! gets these rights, and starts the shells with them, stops them and ends them, as it does
//! without them for all others (see [`super::bridge`]). Windows does not let an ordinary process
//! end an elevated one, and gives a program that comes from a UAC prompt no way to be started with pipes.
//!
//! There is one of them, as long as any conversation has a permission ([`Given`]).
//! Each conversation asks for its own. What comes from the prompt always is an
//! ssh-bridge, but if there already is one, the new one goes at once.
//!
//! For TrustedInstaller, Jan elevates NSudo, which starts ssh-bridge with
//! that account's token, so it has the rights of the shells it ends.
//!
//! Where Jan itself already has the rights of the mode, none of this is needed (see
//! [`ShellMode::elevation`]).

use std::collections::HashSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use super::bridge::Start;
use super::proc::Process;
#[cfg(windows)]
use super::bridge::{self, Bridge};
#[cfg(windows)]
use crate::notes::note;

/// What the user lets the model's shell do.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ShellMode {
    /// No shell at all.
    Disabled,
    /// Confined by the OS sandbox, see [`super::jail`].
    #[default]
    AppContainer,
    /// As the user, like a terminal the user opens.
    Unrestricted,
    /// As administrator, after a UAC prompt for each conversation.
    Administrator,
    /// As TrustedInstaller, after a UAC prompt for each conversation.
    TrustedInstaller,
}

impl ShellMode {
    pub fn unconfined(self) -> bool {
        !matches!(self, ShellMode::Disabled | ShellMode::AppContainer)
    }

    /// Whether Jan itself has the rights of this mode, and so does all it starts.
    /// That is so for an administrator's if UAC is off or the account is not subject
    /// to it, and for TrustedInstaller's if the user has started Jan with NSudo.
    #[cfg(windows)]
    fn already_ours(self) -> bool {
        match self {
            ShellMode::Administrator => win::is_administrator(),
            ShellMode::TrustedInstaller => win::is_trusted_installer(),
            _ => true,
        }
    }

    #[cfg(not(windows))]
    fn already_ours(self) -> bool {
        false
    }

    /// The rights to ask the user for.
    pub fn elevation(self) -> Option<Elevation> {
        match self {
            _ if self.already_ours() => None,
            ShellMode::Administrator => Some(Elevation::Administrator),
            ShellMode::TrustedInstaller => Some(Elevation::TrustedInstaller(nsudo())),
            _ => None,
        }
    }
}

/// The rights a shell gets that Jan does not have.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Elevation {
    Administrator,
    /// Holds the path of `NSudoLG.exe`.
    TrustedInstaller(PathBuf),
}

/// Where the installer puts NSudo.
fn nsudo() -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_default();
    exe.with_file_name("resources").join("nsudo").join("NSudoLG.exe")
}

/// What Jan needs to know of a killer.
#[cfg_attr(not(windows), allow(dead_code))]
trait Alive {
    /// Whether it still is there. It may have been ended in the Task Manager.
    fn alive(&self) -> bool;
}

/// What the user has allowed.
struct Given<K> {
    /// There as long as any conversation has a permission.
    killer: Option<(Elevation, Arc<K>)>,
    threads: HashSet<String>,
}

struct Permissions<K> {
    given: Mutex<Given<K>>,
    /// Held while the user is asked, so that there is one prompt at a time.
    asking: tokio::sync::Mutex<()>,
}

#[cfg_attr(not(windows), allow(dead_code))]
const TAKEN_BACK: &str = "the shell was stopped or turned off before the command ran";

impl<K: Alive> Permissions<K> {
    fn new() -> Self {
        Permissions {
            given: Mutex::new(Given { killer: None, threads: HashSet::new() }),
            asking: Default::default(),
        }
    }

    /// The killer, if the conversation may use it.
    #[cfg_attr(not(windows), allow(dead_code))]
    fn of(&self, thread: &str, elevation: &Elevation) -> Option<Arc<K>> {
        let given = self.given.lock().unwrap();
        let (has, killer) = given.killer.as_ref()?;
        (has == elevation && given.threads.contains(thread) && killer.alive())
            .then(|| killer.clone())
    }

    /// The killer, after asking the user with `ask` if this conversation has no
    /// permission. If they refuse, nothing is remembered, so the next command asks
    /// again: one wrong click costs one command. A yes to a command that is no
    /// longer `wanted` counts for nothing either.
    #[cfg_attr(not(windows), allow(dead_code))]
    async fn get<F>(
        &self,
        thread: &str,
        elevation: &Elevation,
        wanted: &(dyn Fn() -> bool + Sync),
        ask: impl FnOnce() -> F,
    ) -> Result<Arc<K>, String>
    where
        F: Future<Output = Result<K, String>>,
    {
        if let Some(killer) = self.of(thread, elevation) {
            return Ok(killer);
        }
        let _one_at_a_time = self.asking.lock().await;
        if !wanted() {
            return Err(TAKEN_BACK.to_string());
        }
        let new = ask().await?;
        let mut given = self.given.lock().unwrap();
        if !wanted() {
            return Err(TAKEN_BACK.to_string());
        }
        // One with other rights was for a mode that is no longer set.
        if !given.killer.as_ref().is_some_and(|(has, old)| has == elevation && old.alive()) {
            given.killer = Some((elevation.clone(), Arc::new(new)));
            given.threads.clear();
        }
        given.threads.insert(thread.to_string());
        Ok(given.killer.as_ref().expect("set above").1.clone())
    }

    /// Take back the permission of one conversation or of all. With the last one,
    /// the killer goes.
    fn revoke(&self, thread: Option<&str>) {
        let mut given = self.given.lock().unwrap();
        match thread {
            Some(thread) => drop(given.threads.remove(thread)),
            None => given.threads.clear(),
        }
        if given.threads.is_empty() {
            given.killer = None;
        }
    }
}

#[cfg(windows)]
type Killer = Bridge;
#[cfg(not(windows))]
type Killer = std::convert::Infallible;

#[cfg(not(windows))]
impl Alive for Killer {
    fn alive(&self) -> bool {
        match *self {}
    }
}

fn permissions() -> &'static Permissions<Killer> {
    static PERMISSIONS: OnceLock<Permissions<Killer>> = OnceLock::new();
    PERMISSIONS.get_or_init(Permissions::new)
}

/// Take back the rights the user gave a conversation, or all of them. Its next
/// command asks again. [`super::session::close`] ends the shells.
pub(super) fn revoke(thread: Option<&str>) {
    permissions().revoke(thread);
}

/// Start a shell with `elevation` for this conversation, after asking the user if
/// they have not agreed yet.
#[cfg(windows)]
pub(super) async fn start(
    start: Start<'_>,
    elevation: &Elevation,
    thread: &str,
    wanted: &(dyn Fn() -> bool + Sync),
) -> Result<Process, String> {
    let nsudo = match elevation {
        Elevation::Administrator => None,
        Elevation::TrustedInstaller(nsudo) if nsudo.is_file() => Some(nsudo.clone()),
        Elevation::TrustedInstaller(nsudo) => {
            return Err(note("nsudoMissing", &[nsudo.display().to_string().into()]))
        }
    };
    let ask = || async {
        // Not one of the runtime's threads: this waits for the user, and the
        // prompt wants a thread set up its own way.
        let (done, killer) = tokio::sync::oneshot::channel();
        let limit = start.limit;
        std::thread::spawn(move || {
            let killer = win::ask(nsudo.as_deref(), limit, &|| !done.is_closed());
            done.send(killer).ok()
        });
        killer.await.map_err(|_| "the elevated process did not start".to_string())?
    };
    let killer = permissions().get(thread, elevation, wanted, ask).await?;
    bridge::start_with(killer, start).await
}

#[cfg(not(windows))]
pub(super) async fn start(
    _: Start<'_>,
    _: &Elevation,
    _: &str,
    _: &(dyn Fn() -> bool + Sync),
) -> Result<Process, String> {
    Err("an elevated shell is available on Windows only.".to_string())
}

#[cfg(windows)]
pub(super) use win::run_and_wait;

/// The program and the arguments that start ssh-bridge, for the user to allow.
#[cfg_attr(not(windows), allow(dead_code))]
fn launch(bridge: &Path, args: &str, nsudo: Option<&Path>) -> (PathBuf, String) {
    match nsudo {
        None => (bridge.to_path_buf(), args.to_string()),
        // User TrustedInstaller, all privileges, integrity level System. What
        // follows the options is the command line, taken as it is.
        Some(nsudo) => {
            let bridge = super::appcontainer::quote_arg(&bridge.to_string_lossy());
            (nsudo.to_path_buf(), format!("/U:T /P:E /M:S /ShowWindowMode:Hide {bridge} {args}"))
        }
    }
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::ffi::OsStr;
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::time::Duration;

    use windows_sys::core::BOOL;
    use windows_sys::Win32::Foundation::{
        GetLastError, LocalFree, ERROR_CANCELLED, HANDLE, HWND, LPARAM,
    };
    use windows_sys::Win32::Security::Authorization::ConvertStringSidToSidW;
    use windows_sys::Win32::Security::CheckTokenMembership;
    use windows_sys::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
    use windows_sys::Win32::System::Threading::{WaitForSingleObject, INFINITE};
    use windows_sys::Win32::UI::Shell::{
        IsUserAnAdmin, ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC,
        SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindow, GetWindowThreadProcessId, IsWindowVisible, GW_OWNER, SW_HIDE,
    };

    impl Alive for Bridge {
        fn alive(&self) -> bool {
            Bridge::alive(self)
        }
    }

    fn wide(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    pub fn is_administrator() -> bool {
        unsafe { IsUserAnAdmin() != 0 }
    }

    pub fn is_trusted_installer() -> bool {
        let name = wide(OsStr::new(
            "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
        ));
        let mut group = std::ptr::null_mut();
        let mut member = 0;
        unsafe {
            if ConvertStringSidToSidW(name.as_ptr(), &mut group) == 0 {
                return false;
            }
            CheckTokenMembership(std::ptr::null_mut(), group, &mut member);
            LocalFree(group);
        }
        member != 0
    }

    /// Ask the user for an ssh-bridge with more rights. Returns once they have answered and it is
    /// there, for which it has until `limit` after the answer, or as long as it is `wanted`.
    /// Starting the TrustedInstaller service is part of that.
    pub fn ask(
        nsudo: Option<&Path>,
        limit: Option<Duration>,
        wanted: &dyn Fn() -> bool,
    ) -> Result<Bridge, String> {
        let elevate = |program: &Path, args: &str| {
            let (program, args) = launch(program, args, nsudo);
            run_as_administrator(&program, &args).map(|process| process.is_some())
        };
        bridge::begin(limit, wanted, elevate)?.ok_or_else(|| note("adminRefused", &[]))
    }

    /// Jan's window. Without it, Windows takes the request for one from the
    /// background and only lets the prompt blink in the taskbar.
    fn main_window(process: u32) -> HWND {
        struct Search {
            process: u32,
            found: HWND,
        }
        unsafe extern "system" fn look(window: HWND, search: LPARAM) -> BOOL {
            let search = &mut *(search as *mut Search);
            let mut owner = 0;
            GetWindowThreadProcessId(window, &mut owner);
            if owner == search.process
                && IsWindowVisible(window) != 0
                && GetWindow(window, GW_OWNER).is_null()
            {
                search.found = window;
                return 0;
            }
            1
        }
        let mut search = Search {
            process,
            found: std::ptr::null_mut(),
        };
        unsafe { EnumWindows(Some(look), &mut search as *mut Search as LPARAM) };
        search.found
    }

    /// Start `program` elevated. This is where the UAC prompt shows, and the
    /// call returns once the user has answered it. Gives the process, or `None` if the
    /// answer was No.
    fn run_as_administrator(program: &Path, args: &str) -> Result<Option<OwnedHandle>, String> {
        let verb = wide(OsStr::new("runas"));
        let file = wide(program.as_os_str());
        let parameters = wide(OsStr::new(args));
        let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
        info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI | SEE_MASK_NOCLOSEPROCESS;
        info.hwnd = main_window(std::process::id());
        info.lpVerb = verb.as_ptr();
        info.lpFile = file.as_ptr();
        info.lpParameters = parameters.as_ptr();
        info.nShow = SW_HIDE;
        let started = unsafe {
            CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
            ShellExecuteExW(&mut info)
        };
        if started != 0 {
            return Ok(Some(unsafe { OwnedHandle::from_raw_handle(info.hProcess as _) }));
        }
        let error = unsafe { GetLastError() };
        if error == ERROR_CANCELLED {
            return Ok(None);
        }
        Err(format!(
            "could not start {}: {}",
            program.display(),
            io::Error::from_raw_os_error(error as i32)
        ))
    }

    /// Run `program` elevated, if the user agrees, until it has ended.
    pub fn run_and_wait(program: &Path, args: &str) -> Result<(), String> {
        if let Some(process) = run_as_administrator(program, args)? {
            unsafe { WaitForSingleObject(process.as_raw_handle() as HANDLE, INFINITE) };
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};

    #[test]
    fn nsudo_starts_the_same_program() {
        let bridge = Path::new(r"C:\Program Files\Jan\ssh-bridge.exe");
        let args = r"\\.\pipe\x t";
        assert_eq!(launch(bridge, args, None), (bridge.to_path_buf(), args.to_string()));

        let nsudo = Path::new(r"C:\Program Files\Jan\NSudoLG.exe");
        let (program, args) = launch(bridge, args, Some(nsudo));
        assert_eq!(program, nsudo);
        assert_eq!(
            args,
            r#"/U:T /P:E /M:S /ShowWindowMode:Hide "C:\Program Files\Jan\ssh-bridge.exe" \\.\pipe\x t"#
        );
    }

    /// Stands in for the elevated process: alive until somebody ends it.
    #[derive(Debug)]
    struct FakeKiller(Arc<AtomicBool>);

    impl Alive for FakeKiller {
        fn alive(&self) -> bool {
            self.0.load(SeqCst)
        }
    }

    impl Drop for FakeKiller {
        fn drop(&mut self) {
            self.0.store(false, SeqCst);
        }
    }

    /// The user at the UAC prompt: counts how often it shows.
    #[derive(Default)]
    struct User {
        asked: AtomicUsize,
        killers: Mutex<Vec<Arc<AtomicBool>>>,
    }

    impl User {
        fn answer(&self, yes: bool) -> Result<FakeKiller, String> {
            self.asked.fetch_add(1, SeqCst);
            if !yes {
                return Err("No".to_string());
            }
            let alive = Arc::new(AtomicBool::new(true));
            self.killers.lock().unwrap().push(alive.clone());
            Ok(FakeKiller(alive))
        }

        /// The place in the list of the only one that runs.
        fn running(&self) -> Option<usize> {
            let killers = self.killers.lock().unwrap();
            let running: Vec<_> = (0..killers.len()).filter(|&i| killers[i].load(SeqCst)).collect();
            assert!(running.len() < 2, "more than one: {running:?}");
            running.first().copied()
        }

        async fn command(&self, all: &Permissions<FakeKiller>, thread: &str, yes: bool) -> bool {
            let ask = || async { self.answer(yes) };
            all.get(thread, &Elevation::Administrator, &|| true, ask).await.is_ok()
        }
    }

    #[tokio::test]
    async fn every_conversation_asks_once_and_all_share_one_killer() {
        let (user, all) = (User::default(), Permissions::new());
        for (thread, asked) in [("a", 1), ("a", 1), ("b", 2), ("a", 2), ("b", 2)] {
            assert!(user.command(&all, thread, true).await);
            assert_eq!(user.asked.load(SeqCst), asked, "{thread}");
            assert_eq!(user.running(), Some(0));
        }
    }

    #[tokio::test]
    async fn a_no_counts_for_one_command_only() {
        let (user, all) = (User::default(), Permissions::new());
        assert!(!user.command(&all, "a", false).await);
        assert!(!user.command(&all, "a", false).await);
        assert!(user.command(&all, "a", true).await);
        assert!(user.command(&all, "a", false).await, "asked although it was allowed");
        assert_eq!(user.asked.load(SeqCst), 3);
        assert!(!user.command(&all, "b", false).await);
        assert_eq!(user.running(), Some(0));
    }

    #[tokio::test]
    async fn the_killer_goes_with_the_last_permission() {
        let (user, all) = (User::default(), Permissions::new());
        for thread in ["a", "b"] {
            assert!(user.command(&all, thread, true).await);
        }
        all.revoke(Some("a"));
        all.revoke(Some("unknown"));
        assert_eq!(user.running(), Some(0));
        assert!(user.command(&all, "a", true).await);
        assert_eq!(user.asked.load(SeqCst), 3);
        all.revoke(Some("b"));
        assert_eq!(user.running(), Some(0));
        all.revoke(Some("a"));
        assert_eq!(user.running(), None);

        for thread in ["a", "b"] {
            assert!(user.command(&all, thread, true).await);
        }
        all.revoke(None);
        assert_eq!(user.running(), None);
        assert!(!user.command(&all, "a", false).await, "allowed without a question");
    }

    #[tokio::test]
    async fn a_killer_that_is_gone_or_has_other_rights_is_replaced() {
        let (user, all) = (User::default(), Permissions::new());
        assert!(user.command(&all, "a", true).await && user.command(&all, "b", true).await);
        user.killers.lock().unwrap()[0].store(false, SeqCst);
        assert!(user.command(&all, "a", true).await);
        assert_eq!((user.asked.load(SeqCst), user.running()), (3, Some(2)));
        assert!(!user.command(&all, "b", false).await, "that permission went with the killer");

        let other = Elevation::TrustedInstaller("nsudo".into());
        all.get("a", &other, &|| true, || async { user.answer(true) }).await.unwrap();
        assert_eq!(user.running(), Some(3));
    }

    /// The prompt can stay up after Stop, or after the switch was turned off. A
    /// late Yes must not run the command, nor count for the next one.
    #[tokio::test]
    async fn a_late_yes_allows_nothing() {
        let (user, all) = (User::default(), Permissions::new());
        let on = AtomicBool::new(true);
        let wanted = || on.load(SeqCst);
        let late = all.get("a", &Elevation::Administrator, &wanted, || async {
            on.store(false, SeqCst);
            user.answer(true)
        });
        assert_eq!(late.await.unwrap_err(), TAKEN_BACK);
        assert_eq!(user.running(), None);
        assert!(!user.command(&all, "a", false).await);
        assert_eq!(user.asked.load(SeqCst), 2);
    }

    #[tokio::test]
    async fn one_prompt_at_a_time() {
        let (user, all) = (User::default(), Permissions::new());
        let up = AtomicBool::new(false);
        let command = |thread: &'static str| {
            let (user, all, up) = (&user, &all, &up);
            async move {
                let ask = || async {
                    assert!(!up.swap(true, SeqCst), "two prompts at once");
                    tokio::task::yield_now().await;
                    up.store(false, SeqCst);
                    user.answer(true)
                };
                all.get(thread, &Elevation::Administrator, &|| true, ask).await.is_ok()
            }
        };
        assert_eq!(tokio::join!(command("a"), command("b")), (true, true));
        assert_eq!((user.asked.load(SeqCst), user.running()), (2, Some(0)));
    }
}
