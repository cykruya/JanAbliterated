//! What a model is told about the tools, as entries of OpenAI's `tools`.

use serde_json::{json, Value};

use super::ShellLimits;

/// For a shell that is started for each command, and for one that stays.
const ONE_SHELL_EACH: &str = "Run a command in a shell that starts in the project root. Returns what it prints, stdout and stderr combined, followed by a final `[exit N]` line (or `[terminated by signal]`).";
const ONE_SHELL: &str = "Run a command in a shell that starts in the project root and stays open for the next one. Returns what it prints, stdout and stderr combined, followed by `[exit N]` (or `[terminated by signal]`) if the shell itself has ended.";
/// And what holds for both. Whatever comes from the settings is no part of this, as the user
/// can edit it: it would stay what it was.
const BOTH: &str = "Judge success by the exit code where there is one, not by whether there is text on stderr: many commands (e.g. `git push`) write normal status to stderr on success, so 0 means it worked. The output is COMPLETE and verbatim: trust it and do not re-run a command to double-check. Only when it is very long is it truncated, and only then is an explicit `[output truncated ...]` notice appended with a temp-file path holding the full output; when truncated the LAST lines are kept (so the final result and errors stay visible). Absent that notice, you have the full output.";

/// Appended to the shell description in a chat. The user can go back in it, but there are no
/// snapshots of the files, and the model does not see that anything was taken back.
const GO_BACK_NOTE: &str = "

The user can change or take back earlier messages, also yours. That takes this conversation back, but not the files: they stay as you left them in the part you can no longer see. If `git --version` works in the shell, take them back as well:
- Before you first change files in the folder the shell starts in, run `git init` there, set `user.name` and `user.email` for this repository only, and commit what is there (`git add -A`, `git commit --allow-empty`).
- From then on, commit everything at the end of every reply in the same way, and write the hash that `git rev-parse HEAD` prints on a line of its own at the end of the reply.
- Before anything else you do for a new message, run `git reset --hard` with the last hash you can see in this conversation, even if it is not the newest commit or not one of yours. Do not add or commit anything before that. If there is a repository but no hash to see, take its first commit (`git rev-list --max-parents=0 HEAD`).
- If a file the user has attached is gone after that, `git checkout ORIG_HEAD -- FILE` brings it back.
- Do all this only in that folder, never in a repository of the user.
If Git does not work, remember that files this conversation does not explain may be your own work, and the reason why the user went back. Do not take them for the user's work or decision, and ask before you keep them or build on them.";

/// The tools of a chat. `note` is what the user has written about the commands of the shell. It
/// is not in the text, which the user can edit, too, but next to it: whoever offers the shell
/// to a model puts it in front. `stays` tells whether the shell does, from one command to the
/// next.
pub fn chat_tool_schemas(note: Option<&str>, stays: bool, limits: ShellLimits) -> Vec<Value> {
    let wait = match limits.wait_seconds {
        0 => "it is waited for however long it takes".to_string(),
        seconds => format!("{seconds}"),
    };
    let which = if stays { ONE_SHELL } else { ONE_SHELL_EACH };
    let shell = json!({
        "type": "function",
        "note": note,
        "function": {
            "name": super::SHELL_TOOL,
            "description": format!("{which} {BOTH}{GO_BACK_NOTE}"),
            "parameters": {
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "Shell command to run." },
                    "timeout": { "type": "integer", "description": format!("Seconds to wait for the command (default: {wait}). If it takes longer, it is not interrupted: you get what it has printed so far, and the rest once it has ended.") }
                },
                "required": ["command"]
            }
        }
    });
    vec![shell, running_call_schema()]
}

/// For the calls of [`super::calls`]. Also of use to a model that has no shell, but tools
/// of an MCP server.
pub fn running_call_schema() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": super::RUNNING_CALL_TOOL,
            "description": "Wait for a tool call that is still running, or stop it. When a command or another tool takes longer than it is waited for, it goes on, and its answer so far says `Still running ..., as call N`. You are told when it has ended without asking, so only use this if you cannot go on without the result, or to stop what you no longer need. Returns what is new since the last time.",
            "parameters": {
                "type": "object",
                "properties": {
                    "id": { "type": "integer", "description": "The number of the call (default: the latest)." },
                    "action": { "type": "string", "enum": ["wait", "stop"], "description": "`wait` (default) for it to end, or `stop` it: a command as with Ctrl+C, so what it has done so far stays done, and its output comes with the answer." },
                    "timeout": { "type": "integer", "description": "Seconds to wait (default: as for the call itself)." }
                },
                "required": []
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shell_is_described_as_the_user_has_set_it() {
        let shell = |note, stays, limits| chat_tool_schemas(note, stays, limits).remove(0);
        let limits = ShellLimits::default();
        let one = shell(Some("Write Nu."), true, limits);
        let text = one["function"]["description"].as_str().unwrap();
        assert!(text.starts_with(ONE_SHELL) && text.contains("git reset --hard"), "{text}");
        // The user can edit the text, and set another shell all the same.
        assert_eq!(one["note"], "Write Nu.");
        assert!(!one["function"].to_string().contains("Nu."), "{one}");
        let each = shell(None, false, ShellLimits { wait_seconds: 0, ..limits });
        assert!(each["function"]["description"].as_str().unwrap().starts_with(ONE_SHELL_EACH));
        let timeout = |schema: &Value| {
            schema["function"]["parameters"]["properties"]["timeout"]["description"].to_string()
        };
        assert!(timeout(&one).contains("(default: 15)"), "{one}");
        assert!(timeout(&each).contains("however long it takes"), "{each}");
    }

    #[test]
    fn the_other_tool_is_there_as_well() {
        let names: Vec<Value> = chat_tool_schemas(None, true, ShellLimits::default())
            .iter()
            .map(|schema| schema["function"]["name"].clone())
            .collect();
        assert_eq!(names, [super::super::SHELL_TOOL, super::super::RUNNING_CALL_TOOL]);
    }
}
