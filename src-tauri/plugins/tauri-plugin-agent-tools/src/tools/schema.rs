//! OpenAI `tools` array entries for the built-in tools, one per BUILTIN_TOOLS
//! entry. These are advertised to the model when a project is active; execution
//! is dispatched by `handlers::execute_builtin` and gated by `gate`.
//!
//! Two views, one schema each: [`builtin_tool_schemas`] is what a model is
//! offered, and [`search_tool_schemas`] holds `ls`/`find`/`grep`, which the
//! model is not offered because `bash` covers them. A caller that has no `bash`
//! -- an external MCP client served the read-only set -- takes both.

use serde_json::{json, Value};

use super::ShellLimits;

/// The `bash` tool's description before any shell-specific note: for a shell that is
/// started for each command, and for one that stays.
const ONE_SHELL_EACH: &str = "Run a shell command in the project root. Returns combined stdout and stderr, followed by a final `[exit N]` line (or `[terminated by signal]`).";
const ONE_SHELL: &str = "Run a command in a shell that starts in the project root and stays open for the next one. Returns what it prints, stdout and stderr combined, followed by the exit code: `Exit code: N`, or `[exit N]` (or `[terminated by signal]`) if the shell itself has ended.";
/// And what holds for both.
const BASH_DESCRIPTION: &str = "Judge success by that exit code, not by whether there is text on stderr: many commands (e.g. `git push`) write normal status to stderr on success, so 0 means it worked. The output is COMPLETE and verbatim: trust it and do not re-run a command to double-check.";

/// The `bash` description, after what the user has written about the shell. The model writes
/// POSIX by default, so what differs from that is said up front rather than letting the
/// first command fail. Fixed until the user sets another shell, so the
/// tool array stays byte-identical across turns.
pub fn bash_description(note: Option<&str>, stays: bool, limits: ShellLimits) -> String {
    let shell = if stays { ONE_SHELL } else { ONE_SHELL_EACH };
    let most: Vec<String> = [(limits.output_lines, " lines"), (limits.output_kilobytes, "KB")]
        .into_iter()
        .filter(|(most, _)| *most > 0)
        .map(|(most, unit)| format!("{most}{unit}"))
        .collect();
    let truncated = (!most.is_empty()).then(|| {
        format!(
            "It is truncated only when it exceeds {}, and only then is an explicit `[output \
             truncated ...]` notice appended with a temp-file path holding the full output; when \
             truncated the LAST lines are kept (so the final result and errors stay visible). \
             Absent that notice, you have the full output.",
            most.join(" or ")
        )
    });
    let parts = [note, Some(shell), Some(BASH_DESCRIPTION), truncated.as_deref()];
    parts.into_iter().flatten().collect::<Vec<_>>().join(" ")
}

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

/// Tell the model in `schemas` how the files can go back together with the chat. Not for
/// the command line: the shell starts in a project of the user there.
pub fn go_back_with_chat(schemas: &mut [Value]) {
    append_to_shell(schemas, GO_BACK_NOTE);
}

fn append_to_shell(schemas: &mut [Value], note: &str) {
    let shell = schemas.iter_mut().map(|schema| &mut schema["function"]);
    for function in shell.filter(|function| function["name"] == super::SHELL_TOOL) {
        if let Some(description) = function["description"].as_str() {
            function["description"] = Value::String(format!("{description}{note}"));
        }
    }
}

/// Appended to the shell description when the run offers escalation.
const ESCALATE_NOTE: &str = " Commands run inside an OS sandbox. If a command that matters to the task fails because of the sandbox (a read-only file system or permission error outside the project, such as a package manager writing its cache, or a blocked download), rerun the same command with `escalate: true` and a one-line `justification`: the user is asked to approve running it outside the sandbox. Never escalate pre-emptively, and never to work around a denial the user gave.";

/// Add the escalation arguments to the `shell` schema in `schemas`, for a run
/// whose shell is sandboxed and whose user can be asked to lift it. Applied
/// once per run by the caller, so the array stays byte-identical across turns;
/// a run without escalation keeps the plain schema.
pub fn offer_escalation(schemas: &mut [Value]) {
    append_to_shell(schemas, ESCALATE_NOTE);
    for schema in schemas.iter_mut() {
        let function = &mut schema["function"];
        if function["name"] != super::SHELL_TOOL {
            continue;
        }
        let properties = &mut function["parameters"]["properties"];
        properties[super::gate::ESCALATE_ARG] = json!({
            "type": "boolean",
            "description": "Ask the user to run this command outside the sandbox. Only after it failed inside it."
        });
        properties[super::gate::JUSTIFICATION_ARG] = json!({
            "type": "string",
            "description": "Required with escalate: why the command needs to leave the sandbox, shown to the user."
        });
    }
}

/// OpenAI function schemas for the built-in tools, one per `BUILTIN_TOOLS`
/// entry.
pub fn builtin_tool_schemas() -> Vec<Value> {
    let note = super::terminal::instructions_for(&super::proc::shell().program);
    builtin_tool_schemas_with(note, false, ShellLimits::default())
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

/// [`builtin_tool_schemas`] with a `note` about the shell commands run in, whether that
/// stays from one to the next, and what the user allows it.
pub fn builtin_tool_schemas_with(
    note: Option<&str>,
    stays: bool,
    limits: ShellLimits,
) -> Vec<Value> {
    let wait = match limits.wait_seconds {
        0 => "it is waited for however long it takes".to_string(),
        seconds => format!("{seconds}"),
    };
    [
        json!({
            "type": "function",
            "function": {
                "name": "read",
                "description": "Read the contents of a UTF-8 text file. Output is truncated to 2000 lines or 64KB (whichever is hit first). Use offset/limit for large files. Image files (png/jpeg/gif/webp, detected by signature or extension) are returned as a vision image instead of text.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File path relative to the project root (or absolute)." },
                        "offset": { "type": "integer", "description": "Line number to start reading from (1-indexed)." },
                        "limit": { "type": "integer", "description": "Maximum number of lines to read." }
                    },
                    "required": ["path"]
                }
            }
        }),
        // ls / find / grep are deliberately NOT advertised here: `bash` covers
        // listing and searching (`ls`, `find`, `grep`/`rg`), so dedicated tools
        // for them only enlarge the schema a weak model has to handle. They stay
        // in BUILTIN_TOOLS -- recognized, gated, and executable if named -- and
        // their schemas live in `search_tool_schemas` for callers that have no
        // `bash` to cover them.
        json!({
            "type": "function",
            "function": {
                "name": "write",
                "description": "Create or overwrite a file relative to the project root.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File path relative to the project root." },
                        "content": { "type": "string", "description": "Full file contents to write." }
                    },
                    "required": ["path", "content"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "edit",
                "description": "Edit a file using one or more exact text replacements applied in order. Each old_string must match exactly once in the current file state.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File path relative to the project root." },
                        "edits": {
                            "type": "array",
                            "description": "Targeted replacements applied in order.",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "old_string": { "type": "string", "description": "Exact text to replace (must be unique at apply time)." },
                                    "new_string": { "type": "string", "description": "Replacement text." }
                                },
                                "required": ["old_string", "new_string"]
                            }
                        }
                    },
                    "required": ["path", "edits"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": super::SHELL_TOOL,
                "description": bash_description(note, stays, limits),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string", "description": "Shell command to run." },
                        "timeout": { "type": "integer", "description": format!("Seconds to wait for the command (default: {wait}). If it takes longer, it is not interrupted: you get what it has printed so far, and the rest once it has ended.") }
                    },
                    "required": ["command"]
                }
            }
        }),
        running_call_schema(),
        json!({
            "type": "function",
            "function": {
                "name": "memory_list",
                "description": "List your memory notes (durable facts stored across sessions): this project's, then your user-wide ones as `user:<name>`. No arguments.",
                "parameters": { "type": "object", "properties": {}, "required": [] }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "memory_read",
                "description": "Read a memory note by name. `name` is this project's note, `user:name` a user-wide note, `project:<slug>` another project's index and `project:<slug>/name` one of its notes.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "description": "Note name (without the .md extension), optionally scoped with `user:` or `project:<slug>/`." }
                    },
                    "required": ["name"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "memory_write",
                "description": "Create or overwrite a memory note. Use for durable, non-obvious facts (decisions, conventions, preferences). Keep it short. Plain `name` is this project's; `user:name` applies to every project (personal preferences, cross-project conventions).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "description": "Note name (without the .md extension); one topic per note. Prefix `user:` for a user-wide note." },
                        "content": { "type": "string", "description": "Full Markdown content of the note." }
                    },
                    "required": ["name", "content"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "skill_list",
                "description": "List the available skills (reusable procedures) with a one-line description of each. No arguments.",
                "parameters": { "type": "object", "properties": {}, "required": [] }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "skill_read",
                "description": "Load a skill's full instructions by name. The system prompt lists each skill's name and purpose; call this to read the complete procedure before applying a skill.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "description": "Skill name (without the .md extension)." }
                    },
                    "required": ["name"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "skill_write",
                "description": "Create or update a skill (a reusable procedure). Keep it concise.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "description": "Skill name (without the .md extension); becomes the skill title." },
                        "content": { "type": "string", "description": "Full Markdown content of the skill." },
                        "scope": { "type": "string", "enum": ["project", "user"], "description": "Where to store it: `project` (default) for this project only, `user` for every project." }
                    },
                    "required": ["name", "content"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "web_search",
                "description": "Search the web and return a ranked list of results (title, URL, snippet, and optional publish date). Use this to find current information, documentation, or sources you can then read with web_fetch. Cite the URLs you rely on. This is a native, provider-neutral capability; do not look for a provider-branded search tool.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "The search query." },
                        "count": { "type": "integer", "description": "Maximum number of results to return (default 5, max 20)." }
                    },
                    "required": ["query"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "web_fetch",
                "description": "Fetch a web page by URL and return its readable text content along with the source URL and title. Output is bounded to avoid flooding the context. Use after web_search to read a specific result. This is a native, provider-neutral capability.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "url": { "type": "string", "description": "The http(s) URL to fetch." }
                    },
                    "required": ["url"]
                }
            }
        }),
    ]
    .to_vec()
}

/// Schemas for the three search tools a model is not offered (`bash` covers
/// them for the agent). Kept out of [`builtin_tool_schemas`] so the model's tool
/// array stays small, and defined here rather than at a call site so there is
/// still exactly one copy of each schema in the tree.
///
/// Taken by a surface that serves the read-only toolset without `bash`, where
/// otherwise nothing could list or search at all.
pub fn search_tool_schemas() -> Vec<Value> {
    [
        json!({
            "type": "function",
            "function": {
                "name": "ls",
                "description": "List the entries of a directory, one per line, with directories marked by a trailing slash.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Directory path relative to the project root (or absolute). Defaults to the root." },
                        "limit": { "type": "integer", "description": "Maximum number of entries to return (default 500)." }
                    },
                    "required": []
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "find",
                "description": "Find files whose path matches a glob pattern, honoring .gitignore. Use this to locate files by name; use grep to search their contents.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "Glob pattern to match against each path, e.g. **/*.rs." },
                        "path": { "type": "string", "description": "Directory to search under, relative to the project root. Defaults to the root." },
                        "limit": { "type": "integer", "description": "Maximum number of paths to return (default 1000)." }
                    },
                    "required": ["pattern"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "grep",
                "description": "Search file contents for a regular expression, honoring .gitignore, and return matching lines with their file and line number.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "Regular expression to search for, or a literal string when literal is true." },
                        "path": { "type": "string", "description": "Directory or file to search, relative to the project root. Defaults to the root." },
                        "glob": { "type": "string", "description": "Only search paths matching this glob, e.g. *.rs." },
                        "ignore_case": { "type": "boolean", "description": "Match case-insensitively (default false)." },
                        "literal": { "type": "boolean", "description": "Treat pattern as a literal string rather than a regex (default false)." },
                        "context": { "type": "integer", "description": "Lines of context to include around each match (default 0)." },
                        "limit": { "type": "integer", "description": "Maximum number of matches to return (default 100)." }
                    },
                    "required": ["pattern"]
                }
            }
        }),
    ]
    .to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::BUILTIN_TOOLS;

    /// The plain array never mentions escalation; offering it touches only the
    /// shell entry, adding both arguments and the when-to-use note.
    #[test]
    fn escalation_is_offered_only_on_request_and_only_on_the_shell() {
        let plain = builtin_tool_schemas();
        assert!(!serde_json::to_string(&plain).unwrap().contains("escalate"));
        let mut offered = plain.clone();
        offer_escalation(&mut offered);
        for (before, after) in plain.iter().zip(&offered) {
            if before["function"]["name"] == crate::tools::SHELL_TOOL {
                let props = &after["function"]["parameters"]["properties"];
                assert_eq!(props["escalate"]["type"], "boolean");
                assert_eq!(props["justification"]["type"], "string");
                assert!(after["function"]["description"].as_str().unwrap().contains("escalate: true"));
                // Still optional: an ordinary call needs only `command`.
                assert_eq!(after["function"]["parameters"]["required"], json!(["command"]));
            } else {
                assert_eq!(before, after);
            }
        }
    }

    /// ls/find/grep stay in BUILTIN_TOOLS (recognized + executable) but are not
    /// advertised -- bash covers listing and searching -- so the offered set is
    /// BUILTIN_TOOLS minus that trio. Every other builtin must be advertised, in
    /// the same order, so a new one can't be silently added and never offered.
    #[test]
    fn only_a_chat_takes_its_files_back_with_git() {
        let mut schemas = builtin_tool_schemas();
        let told = |schemas: &[Value]| -> Vec<String> {
            let functions = schemas.iter().map(|schema| &schema["function"]);
            functions
                .filter(|function| function["description"].as_str().unwrap().contains("git reset"))
                .map(|function| function["name"].as_str().unwrap().to_string())
                .collect()
        };
        assert!(told(&schemas).is_empty());
        go_back_with_chat(&mut schemas);
        assert_eq!(told(&schemas), [super::super::SHELL_TOOL]);
    }

    #[test]
    fn advertised_schemas_are_the_builtins_minus_the_unadvertised() {
        let schemas = builtin_tool_schemas();
        for schema in &schemas {
            assert_eq!(schema["type"], "function");
        }
        let names: Vec<&str> = schemas
            .iter()
            .map(|s| s["function"]["name"].as_str().unwrap())
            .collect();
        let expected: Vec<&str> = BUILTIN_TOOLS
            .iter()
            .map(|t| t.name)
            .filter(|n| !matches!(*n, "ls" | "find" | "grep"))
            .collect();
        assert_eq!(names, expected);
    }

    /// The two views together must cover BUILTIN_TOOLS exactly: no builtin
    /// without a schema, and no schema for something that is not a builtin.
    #[test]
    fn the_two_schema_views_together_cover_every_builtin() {
        let mut names: Vec<String> = builtin_tool_schemas()
            .iter()
            .chain(search_tool_schemas().iter())
            .map(|s| s["function"]["name"].as_str().unwrap().to_string())
            .collect();
        names.sort();
        let mut expected: Vec<String> =
            BUILTIN_TOOLS.iter().map(|t| t.name.to_string()).collect();
        expected.sort();
        assert_eq!(names, expected);
    }

    /// `skill_write` gains an optional `scope` (janhq/jan-internal#394):
    /// additive, so `required` is unchanged and a caller that omits it keeps
    /// writing to the project. The schema must also serialize to the same
    /// bytes every time, since the tool array sits in the cached prefix.
    #[test]
    fn skill_write_scope_is_optional_and_the_schema_is_deterministic() {
        let schemas = builtin_tool_schemas();
        let write = schemas
            .iter()
            .find(|s| s["function"]["name"] == "skill_write")
            .expect("skill_write advertised");
        let params = &write["function"]["parameters"];
        assert_eq!(params["required"], json!(["name", "content"]));
        assert_eq!(params["properties"]["scope"]["type"], "string");
        assert_eq!(params["properties"]["scope"]["enum"], json!(["project", "user"]));
        let once = serde_json::to_string(&builtin_tool_schemas()).unwrap();
        let twice = serde_json::to_string(&builtin_tool_schemas()).unwrap();
        assert_eq!(once, twice);
    }

    /// What the user has written about the shell comes before the generic text, so the
    /// model reads it before writing a command.
    #[test]
    fn the_bash_description_leads_with_the_instructions() {
        let described =
            |note: Option<&str>, stays| bash_description(note, stays, ShellLimits::default());
        for (stays, text) in [(false, ONE_SHELL_EACH), (true, ONE_SHELL)] {
            let expected = format!("{text} {BASH_DESCRIPTION} It is truncated only ");
            assert!(described(None, stays).starts_with(&expected));
            assert!(described(Some("Write Nu."), stays).starts_with(&format!("Write Nu. {expected}")));
        }
    }

    /// What the user has set is what the model is told.
    #[test]
    fn the_shell_schema_states_the_limits() {
        let stated = |limits| {
            let schemas = builtin_tool_schemas_with(None, true, limits);
            let shell = schemas.iter().find(|s| s["function"]["name"] == crate::tools::SHELL_TOOL);
            let shell = &shell.unwrap()["function"];
            let wait = shell["parameters"]["properties"]["timeout"]["description"].to_string();
            (shell["description"].to_string(), wait)
        };
        let (output, wait) = stated(ShellLimits::default());
        assert!(output.contains("when it exceeds 2000 lines or 64KB, and"), "{output}");
        assert!(wait.contains("(default: 15)"), "{wait}");
        // As they come from the settings.
        let limits = json!({ "waitSeconds": 0, "outputKilobytes": 0, "outputLines": 7 });
        let (output, wait) = stated(serde_json::from_value(limits).unwrap());
        assert!(output.contains("when it exceeds 7 lines, and"), "{output}");
        assert!(wait.contains("(default: it is waited for however long it takes)"), "{wait}");
        let (output, _) =
            stated(ShellLimits { output_kilobytes: 0, output_lines: 0, ..Default::default() });
        assert!(!output.contains("truncated"), "{output}");
    }

    /// The search schemas name the arguments the handlers actually read; a
    /// rename on either side would otherwise silently produce a tool whose
    /// required argument never arrives.
    #[test]
    fn search_schemas_declare_the_handler_arguments() {
        let schemas = search_tool_schemas();
        for schema in &schemas {
            assert_eq!(schema["type"], "function");
            assert_eq!(schema["function"]["parameters"]["type"], "object");
        }
        let by_name = |n: &str| -> Value {
            schemas
                .iter()
                .find(|s| s["function"]["name"] == n)
                .expect("schema present")
                .clone()
        };
        // `path` is optional everywhere (it defaults to the root); `pattern` is
        // required exactly where the handler errors without it.
        assert!(by_name("ls")["function"]["parameters"]["properties"]["path"].is_object());
        assert_eq!(by_name("ls")["function"]["parameters"]["required"], json!([]));
        for tool in ["find", "grep"] {
            let s = by_name(tool);
            assert_eq!(
                s["function"]["parameters"]["required"],
                json!(["pattern"]),
                "{tool}"
            );
        }
        for key in ["glob", "ignore_case", "literal", "context", "limit"] {
            assert!(
                by_name("grep")["function"]["parameters"]["properties"][key].is_object(),
                "grep is missing {key}"
            );
        }
    }
}
