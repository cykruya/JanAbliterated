//! The tools of a chat: a shell, and what is done with calls that take long.

/// Windows-only confinement backend for [`jail`]. Present on every platform so
/// the argv it builds stays unit-testable.
pub mod appcontainer;
/// User attachments copied into a session workspace for the agent to read.
pub mod attachments;
pub mod breaking;
/// Calls that have taken longer than the model waits for them.
pub mod calls;
/// The output of a command as a terminal shows it.
pub mod carriage;
#[cfg(windows)]
mod console;
pub mod elevated;
pub mod jail;
pub mod proc;
pub mod schema;
pub mod session;
pub mod shell;
pub mod terminal;

/// Opens a shell as the user has set it, and says its handle.
pub const NEW_SHELL_TOOL: &str = "NewShell";
/// Runs a command in the shell with this handle.
pub const RUN_COMMAND_TOOL: &str = "RunCommand";
/// Says which shells are open, and what they are at.
pub const QUERY_SHELLS_TOOL: &str = "QueryShells";
/// Says what a shell has printed since the last time, and what it is at.
pub const QUERY_SHELL_STATUS_TOOL: &str = "QueryShellStatus";
/// Presses Ctrl+C in a shell.
pub const INTERRUPT_SHELL_TOOL: &str = "InterruptShell";
/// Ends a shell by force, with everything that was started in it.
pub const KILL_SHELL_TOOL: &str = "KillShell";
/// All of these. See [`session`].
pub const SHELL_TOOLS: [&str; 6] = [
    NEW_SHELL_TOOL,
    RUN_COMMAND_TOOL,
    QUERY_SHELLS_TOOL,
    QUERY_SHELL_STATUS_TOOL,
    INTERRUPT_SHELL_TOOL,
    KILL_SHELL_TOOL,
];

/// Waits for a call of an MCP server that was still running when the model stopped waiting
/// for it, or stops it. See [`calls`].
pub const RUNNING_CALL_TOOL: &str = "running_call";

/// An image in the result of a tool, as a model that can see gets it.
#[derive(Debug, Clone, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImageContentPart {
    /// `data:image/png;base64,...`
    pub data_url: String,
    pub name: String,
}

/// What the user allows the shells, see Settings > Shell. With 0, there is no limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ShellLimits {
    /// How many a conversation may have open at the same time.
    pub most_shells: u64,
    /// For a shell that stays: until it is ready for the first command. For an elevated
    /// one, also until the process that starts it is there, and until it has done so.
    pub start_seconds: u64,
    /// For a command, unless the model asks for another time. It then goes on, and the
    /// model hears of its end.
    pub wait_seconds: u64,
    /// After the terminator, for what the shell prints then, such as a prompt, so that it
    /// is not taken for output of the next command. With 0, there is no wait.
    pub terminator_milliseconds: u64,
    /// After the shell itself has ended, for the rest of the output. The same goes for 0.
    pub end_milliseconds: u64,
    /// Of longer output, the model gets the end, and the path of a file with all of it.
    /// By default, that is about 16k tokens at worst.
    pub output_kilobytes: usize,
    pub output_lines: usize,
}

impl Default for ShellLimits {
    fn default() -> Self {
        Self {
            most_shells: 10,
            start_seconds: 60,
            wait_seconds: 15,
            terminator_milliseconds: 200,
            end_milliseconds: 1000,
            output_kilobytes: 64,
            output_lines: 2000,
        }
    }
}

impl ShellLimits {
    pub(crate) fn start(&self) -> Option<std::time::Duration> {
        (self.start_seconds > 0).then(|| std::time::Duration::from_secs(self.start_seconds))
    }

    pub(crate) fn wait(&self) -> Option<std::time::Duration> {
        (self.wait_seconds > 0).then(|| std::time::Duration::from_secs(self.wait_seconds))
    }

    pub(crate) fn output_bytes(&self) -> usize {
        match self.output_kilobytes {
            0 => usize::MAX,
            n => n.saturating_mul(1024),
        }
    }

    pub(crate) fn output_lines(&self) -> usize {
        match self.output_lines {
            0 => usize::MAX,
            n => n,
        }
    }
}
