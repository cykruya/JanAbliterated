//! What a model is told about the tools, as entries of OpenAI's `tools`.

use serde_json::{json, Value};

use super::ShellLimits;

/// Where what comes from the settings has no place, as the user can edit all of this.
const NEW_SHELL: &str = "Open a shell and get its handle, a number. It starts in the project root. The other tools take that handle to say which shell they are for. There can be several at the same time, up to what the user allows: open another one whenever that is of use, for example while the first is at a command that takes long. Nothing one of them sets is there in another. A shell stays open until it ends itself, for example with `exit`, so end those you no longer need.";
/// For a shell that takes one command, and for one that stays.
const RUN_ONE: &str = "Run a command in an open shell, which ends with it. Returns what the command prints, stdout and stderr combined, followed by a final `[exit N]` line (or `[terminated by signal]`).";
const RUN: &str = "Run a command in an open shell. The folder and the variables it sets are there for the next command in the same shell. Returns what it prints, stdout and stderr combined, followed by `[exit N]` (or `[terminated by signal]`) if the shell itself has ended. A shell runs one command at a time: another one waits until those before it have ended.";
const QUERY_SHELLS: &str = "List the handles of the shells that are open in this conversation, and what each of them is at.";
const QUERY_SHELL_STATUS: &str = "See what a shell has printed since you have last seen its output, and whether it is still at a command.";
const INTERRUPT_SHELL: &str = "Press Ctrl+C in a shell, to stop the command it is at. What that has done so far stays done, and the shell stays open. If other commands wait there, it goes on with the next one. Returns the rest of the output.";
const KILL_SHELL: &str = "End a shell by force, for one that reacts neither to Ctrl+C nor to `exit`. The command it is at ends with it, and so does everything that was started in it. Commands that wait there are not run. Try InterruptShell first: a program that is killed cannot save or clean up anything.";
/// And what holds for both.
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
/// is not in the text, which the user can edit, too, but next to it: whoever offers the tool
/// to a model puts it in front. `stays` tells whether the shell does, from one command to the
/// next.
pub fn chat_tool_schemas(note: Option<&str>, stays: bool, limits: ShellLimits) -> Vec<Value> {
    let wait = match limits.wait_seconds {
        0 => "it is waited for however long it takes".to_string(),
        seconds => format!("{seconds}"),
    };
    let which = if stays { RUN } else { RUN_ONE };
    let tool = |name: &str, description: String, properties: Value| {
        let required: Vec<&String> =
            properties.as_object().into_iter().flatten().map(|(name, _)| name).filter(|name| *name != "timeout").collect();
        json!({
            "type": "function",
            "function": {
                "name": name,
                "description": description,
                "parameters": { "type": "object", "properties": properties, "required": required }
            }
        })
    };
    let shell = json!({ "type": "integer", "description": "The handle of the shell." });
    let mut run = tool(super::RUN_COMMAND_TOOL, format!("{which} {BOTH}{GO_BACK_NOTE}"), json!({
        "shell": shell,
        "command": { "type": "string", "description": "Shell command to run." },
        "timeout": { "type": "integer", "description": format!("Seconds to wait for the command (default: {wait}). If it takes longer, it is not interrupted: you get what it has printed so far, and the rest once it has ended.") }
    }));
    run["note"] = json!(note);
    vec![
        tool(super::NEW_SHELL_TOOL, NEW_SHELL.to_string(), json!({})),
        run,
        tool(super::QUERY_SHELLS_TOOL, QUERY_SHELLS.to_string(), json!({})),
        tool(super::QUERY_SHELL_STATUS_TOOL, QUERY_SHELL_STATUS.to_string(), json!({
            "shell": shell,
            "timeout": { "type": "integer", "description": "Seconds to wait for the command to end (default: 0, which is only a look)." }
        })),
        tool(super::INTERRUPT_SHELL_TOOL, INTERRUPT_SHELL.to_string(), json!({
            "shell": shell,
            "timeout": { "type": "integer", "description": format!("Seconds to wait for the command to end (default: {wait}).") }
        })),
        tool(super::KILL_SHELL_TOOL, KILL_SHELL.to_string(), json!({ "shell": shell })),
        running_call_schema(),
    ]
}

/// For the calls of [`super::calls`] to tools of an MCP server.
pub fn running_call_schema() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": super::RUNNING_CALL_TOOL,
            "description": "Wait for a tool call that is still running, or stop it. When a tool takes longer than it is waited for, it goes on, and its answer so far says `Still running ..., as call N`. You are told when it has ended without asking, so only use this if you cannot go on without the result, or to stop what you no longer need. Returns what is new since the last time.",
            "parameters": {
                "type": "object",
                "properties": {
                    "id": { "type": "integer", "description": "The number of the call (default: the latest)." },
                    "action": { "type": "string", "enum": ["wait", "stop"], "description": "`wait` (default) for it to end, or `stop` it. What it has done so far stays done." },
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
        let shell = |note, stays, limits| chat_tool_schemas(note, stays, limits).remove(1);
        let limits = ShellLimits::default();
        let one = shell(Some("Write Nu."), true, limits);
        let text = one["function"]["description"].as_str().unwrap();
        assert!(text.starts_with(RUN) && text.contains("git reset --hard"), "{text}");
        // The user can edit the text, and set another shell all the same.
        assert_eq!(one["note"], "Write Nu.");
        assert!(!one["function"].to_string().contains("Nu."), "{one}");
        let each = shell(None, false, ShellLimits { wait_seconds: 0, ..limits });
        assert!(each["function"]["description"].as_str().unwrap().starts_with(RUN_ONE));
        let timeout = |schema: &Value| {
            schema["function"]["parameters"]["properties"]["timeout"]["description"].to_string()
        };
        assert!(timeout(&one).contains("(default: 15)"), "{one}");
        assert!(timeout(&each).contains("however long it takes"), "{each}");
    }

    #[test]
    fn the_other_tools_are_there_as_well() {
        let schemas = chat_tool_schemas(None, true, ShellLimits::default());
        let names: Vec<&str> = schemas.iter().map(|schema| schema["function"]["name"].as_str().unwrap()).collect();
        assert_eq!(names[..6], super::super::SHELL_TOOLS);
        assert_eq!(names[6..], [super::super::RUNNING_CALL_TOOL]);
        let required: Vec<&Value> = schemas.iter().map(|schema| &schema["function"]["parameters"]["required"]).collect();
        assert_eq!(json!(required), json!([[], ["command", "shell"], [], ["shell"], ["shell"], ["shell"], []]));
    }
}
