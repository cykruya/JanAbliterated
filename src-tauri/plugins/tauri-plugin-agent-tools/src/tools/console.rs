//! Every shell on Windows has a console of its own, so that Ctrl+C reaches it and what it
//! has started, and nobody else. The window of the console is hidden, but it is there:
//! without one (`CREATE_NO_WINDOW`), the programs of MSYS2 do not take the console for a terminal,
//! and do not notice Ctrl+C then. As the standard library cannot start a process with a
//! hidden window yet (rust-lang/rust#127544), this does.

use std::collections::BTreeMap;
use std::ffi::{c_void, OsStr, OsString};
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;

use windows_sys::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
use windows_sys::Win32::System::Console::{
    GenerateConsoleCtrlEvent, SetConsoleCtrlHandler, WriteConsoleInputW, CTRL_BREAK_EVENT,
    CTRL_C_EVENT, INPUT_RECORD, INPUT_RECORD_0, KEY_EVENT, KEY_EVENT_RECORD, KEY_EVENT_RECORD_0,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, GetExitCodeProcess, TerminateProcess, WaitForSingleObject, CREATE_NEW_CONSOLE,
    CREATE_UNICODE_ENVIRONMENT, INFINITE, PROCESS_CREATION_FLAGS, PROCESS_INFORMATION,
    STARTF_USESHOWWINDOW, STARTF_USESTDHANDLES, STARTUPINFOW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

use super::appcontainer::{command_line, environment_block};
use super::breaking::{Break, Key};
use super::proc::{make_inheritable, without_verbatim_prefix};

/// How to start a shell and what it is connected to.
pub(super) struct Start<'a> {
    pub program: &'a Path,
    pub args: &'a [String],
    pub verbatim: bool,
    pub env: Vec<(OsString, OsString)>,
    pub dir: &'a Path,
    /// Its standard input. `None` if there is nothing to read.
    pub input: Option<&'a dyn AsRawHandle>,
    pub output: &'a dyn AsRawHandle,
}

/// A shell that was started.
pub(super) struct Started {
    pub pid: u32,
    pub process: OwnedHandle,
}

/// Have the next process that is started with `startup` get a console of its own, with the
/// window hidden. Gives the flag that belongs to it.
pub(super) fn own_console(startup: &mut STARTUPINFOW) -> PROCESS_CREATION_FLAGS {
    startup.dwFlags |= STARTF_USESHOWWINDOW;
    startup.wShowWindow = SW_HIDE as u16;
    // Whoever has started this process may have it ignore Ctrl+C, which is passed on.
    unsafe { SetConsoleCtrlHandler(None, 0) };
    CREATE_NEW_CONSOLE
}

impl Start<'_> {
    pub fn spawn(self) -> io::Result<Started> {
        let nothing = std::fs::File::open("NUL")?;
        let input = match self.input {
            Some(pipe) => inheritable(pipe)?,
            None => inheritable(&nothing)?,
        };
        let output = inheritable(self.output)?;
        let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
        startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = input;
        // Both what it writes and its error messages.
        startup.hStdOutput = output;
        startup.hStdError = output;
        let flags = own_console(&mut startup) | CREATE_UNICODE_ENVIRONMENT;
        let mut line = wide(command_line(self.program, self.args, self.verbatim).as_ref());
        let env = environment_block(last_of_each(self.env));
        let dir = wide(without_verbatim_prefix(self.dir).as_os_str());
        let mut process: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let started = unsafe {
            CreateProcessW(
                std::ptr::null(),
                line.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
                flags,
                env.as_ptr() as *const c_void,
                dir.as_ptr(),
                &startup,
                &mut process,
            )
        };
        if started == 0 {
            return Err(io::Error::last_os_error());
        }
        drop(unsafe { OwnedHandle::from_raw_handle(process.hThread) });
        Ok(Started {
            pid: process.dwProcessId,
            process: unsafe { OwnedHandle::from_raw_handle(process.hProcess) },
        })
    }
}

fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain(std::iter::once(0)).collect()
}

fn inheritable(pipe: &dyn AsRawHandle) -> io::Result<HANDLE> {
    make_inheritable(pipe)?;
    Ok(pipe.as_raw_handle())
}

/// Of a variable that is there twice, the last one counts. Windows does not tell capital
/// letters from small ones in their names.
fn last_of_each(env: Vec<(OsString, OsString)>) -> impl Iterator<Item = (OsString, OsString)> {
    let named = env.into_iter().map(|(name, value)| (name.to_ascii_uppercase(), (name, value)));
    named.collect::<BTreeMap<_, _>>().into_values()
}

/// Wait until `process` has ended, and give its exit code.
pub(super) fn wait(process: &OwnedHandle) -> Option<i32> {
    let mut code = 0;
    let ended = unsafe {
        WaitForSingleObject(process.as_raw_handle(), INFINITE) == WAIT_OBJECT_0
            && GetExitCodeProcess(process.as_raw_handle(), &mut code) != 0
    };
    ended.then_some(code as i32)
}

/// Ends a process once this is dropped, but not what it has started.
pub(super) struct EndsOnDrop(pub OwnedHandle);

impl Drop for EndsOnDrop {
    fn drop(&mut self) {
        // Does nothing if it is over.
        unsafe { TerminateProcess(self.0.as_raw_handle(), 1) };
    }
}

/// Do what stands for Ctrl+C at the console this process is attached to. Says whether that has
/// worked, but not whether anybody has cared.
pub(super) fn break_with(breaking: &Break) -> bool {
    /// It is not for this process.
    unsafe extern "system" fn ignore(_event: u32) -> i32 {
        1
    }
    if unsafe { SetConsoleCtrlHandler(Some(ignore), 1) } == 0 {
        return false;
    }
    // To all at this console.
    let tell = |event| unsafe { GenerateConsoleCtrlEvent(event, 0) } != 0;
    match breaking {
        Break::CtrlC => tell(CTRL_C_EVENT),
        Break::CtrlBreak => tell(CTRL_BREAK_EVENT),
        Break::Keys(keys) => type_keys(keys).is_ok(),
    }
}

/// As if somebody had, but without any window: straight into what the programs at this console read.
fn type_keys(keys: &[Key]) -> io::Result<()> {
    let keyboard = std::fs::File::options().read(true).write(true).open("CONIN$")?;
    let records: Vec<INPUT_RECORD> = keys
        .iter()
        .map(|key| INPUT_RECORD {
            EventType: KEY_EVENT as u16,
            Event: INPUT_RECORD_0 {
                KeyEvent: KEY_EVENT_RECORD {
                    bKeyDown: key.key_down as i32,
                    wRepeatCount: key.repeat_count,
                    wVirtualKeyCode: key.virtual_key_code,
                    wVirtualScanCode: key.virtual_scan_code,
                    uChar: KEY_EVENT_RECORD_0 { UnicodeChar: key.unicode_char },
                    dwControlKeyState: key.control_key_state,
                },
            },
        })
        .collect();
    let mut typed = 0;
    let (handle, count) = (keyboard.as_raw_handle(), records.len() as u32);
    match unsafe { WriteConsoleInputW(handle, records.as_ptr(), count, &mut typed) } {
        0 => Err(io::Error::last_os_error()),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_last_of_two_variables_with_the_same_name_counts() {
        let env = [("Path", "a"), ("TEMP", "b"), ("PATH", "c")];
        let env = env.map(|(name, value)| (name.into(), value.into())).to_vec();
        let left: Vec<(OsString, OsString)> = last_of_each(env).collect();
        assert_eq!(left, [("PATH".into(), "c".into()), ("TEMP".into(), "b".into())]);
    }
}
