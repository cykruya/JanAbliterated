//! Starts real shells inside the Windows AppContainer sandbox (#9101).
//!
//! The unit tests around the sandbox check argv quoting and the environment
//! block's layout, and all of them passed while every sandboxed spawn on a real
//! machine failed with os error 203. Only a real `CreateProcessW` into a real
//! container catches that, so this test does one, with the same filtered
//! environment and helper re-exec the shell tool uses.
//!
//! `harness = false` because the backend re-execs the running binary as its
//! helper: under libtest that re-exec would run the test suite again instead of
//! the spawn, so `main` hands control to the helper before anything else.
//! For the same reason, the lib's unit tests that run the `shell` tool for real
//! are ignored on Windows, and their assertions live in `shell_tool` instead.

fn main() {
    tauri_plugin_agent_tools::run_sandbox_helper_if_requested();
    // Where the installer does not put it.
    if let Some(bridge) = std::env::var_os("JAN_TEST_BRIDGE") {
        let _ = tauri_plugin_agent_tools::tools::bridge::PROGRAM.set(bridge.into());
    }
    #[cfg(windows)]
    {
        let rt = tokio::runtime::Runtime::new().expect("runtime");
        network::run(&rt);
        shell_tool::run(&rt);
    }
    #[cfg(not(windows))]
    eprintln!("sandbox_spawn: AppContainer only, nothing to run on this platform");
}

#[cfg(windows)]
mod model;

/// A chat that runs its commands in there.
#[cfg(windows)]
mod chat {
    use serde_json::{json, Value};
    use std::path::Path;
    use tauri_plugin_agent_tools::tools::shell::{Sandbox, ShellContext};
    use tauri_plugin_agent_tools::tools::terminal::{preset, Terminal};
    use tauri_plugin_agent_tools::tools::{proc, session, ShellLimits};
    use super::model;

    #[derive(Clone)]
    pub struct Chat<'a> {
        pub rt: &'a tokio::runtime::Runtime,
        pub thread: String,
        pub terminal: Terminal,
        pub workspace: &'a Path,
        pub sandbox: Sandbox<'a>,
        pub keep_cr: bool,
    }

    impl<'a> Chat<'a> {
        /// With one of the presets, which also gives it its name.
        pub fn new(rt: &'a tokio::runtime::Runtime, id: &str, workspace: &'a Path, scratch: &'a Path) -> Self {
            static VARIABLES: std::sync::LazyLock<Vec<String>> =
                std::sync::LazyLock::new(|| proc::CONFINED_ENV.iter().map(|name| name.to_string()).collect());
            let sandbox = Sandbox {
                scratch,
                data_folder: None,
                network: false,
                local_network: false,
                git: false,
                variables: &VARIABLES,
            };
            let terminal = preset(id).unwrap_or_else(|| panic!("no preset {id}"));
            Chat { rt, thread: id.into(), terminal, workspace, sandbox, keep_cr: false }
        }

        pub fn call(&self, args: Value) -> String {
            let ctx = ShellContext {
                thread: &self.thread,
                workspace: self.workspace,
                terminal: self.terminal.clone(),
                sandbox: Some(self.sandbox),
                elevation: None,
                keep_cr: self.keep_cr,
                limits: ShellLimits::default(),
            };
            let started = std::time::Instant::now();
            let out = self.rt.block_on(model::run(args, &ctx));
            eprintln!("  {} {:.2} s: {out:?}", self.thread, started.elapsed().as_secs_f32());
            out
        }

        pub fn run(&self, command: &str) -> String {
            self.call(json!({ "command": command, "timeout": 90 }))
        }

        pub fn rest(&self, stop: bool, seconds: u64) -> String {
            self.rt.block_on(model::rest(&self.thread, stop, seconds))
        }

        pub fn close(&self) {
            session::close(Some(&self.thread));
        }
    }
}

/// What the switches in the settings open and what they leave closed.
#[cfg(windows)]
mod network {
    use super::chat::Chat;
    use std::path::Path;
    use tauri_plugin_agent_tools::tools::appcontainer;
    use tauri_plugin_agent_tools::tools::jail::{self, Backend};

    pub fn run(rt: &tokio::runtime::Runtime) {
        assert_eq!(
            jail::backend(),
            Backend::AppContainer,
            "the sandbox must be available on a Windows runner"
        );
        // Deliberately the raw `TEMP` path: on a runner it is the 8.3
        // `RUNNER~1` form, as it is for any user with a long name, and the
        // helper must still give the shell a working directory it can use.
        let base = std::env::temp_dir().join(format!("jan_sandbox_spawn_{}", std::process::id()));
        let (ws, other, scratch) = (base.join("ws"), base.join("other"), base.join("scratch"));
        for folder in [&ws, &other, &scratch] {
            std::fs::create_dir_all(folder).expect("create folder");
        }
        let shells = ["pwsh-file", "powershell-file"].map(|id| Chat::new(rt, id, &ws, &scratch));
        // Works *in* the workspace, reads back what it has written, starts programs there, and
        // has the cmdlets of each inbox module.
        for shell in &shells {
            let out = shell.run(
                "Set-Content -Path rel.txt -Value hi; Get-ChildItem rel.txt | Out-Null; \
                 Get-Content rel.txt; 'x' | ConvertTo-Json; whoami | Out-Null; Write-Error boom; cmd /c exit 5",
            );
            assert!(out.contains("hi") && out.contains("boom"), "{}: {out}", shell.thread);
            assert!(out.ends_with("\n\nExit code: 5"), "{}: {out}", shell.thread);
            std::fs::remove_file(ws.join("rel.txt")).expect("written inside the workspace");
        }

        // The internet is there if the policy says so, and this computer with the local
        // network likewise, once Windows was told to let it.
        let here = std::net::TcpListener::bind("127.0.0.1:0").expect("listen");
        let here = here.local_addr().expect("address").port();
        // An error shows the command, so the answer must not be in there as it is.
        let connect = |host: &str, port: u16| {
            format!(
                "$c = New-Object Net.Sockets.TcpClient\n\
                 if ($c.ConnectAsync('{host}', {port}).Wait(15000)) {{ 'conn' + 'ected' }}"
            )
        };
        let with = |shell: &Chat<'_>, workspace: &'_ Path, network: bool, local: bool, command: &str| {
            let mut chat = Chat { workspace, ..shell.clone() };
            (chat.sandbox.network, chat.sandbox.local_network) = (network, local);
            let out = chat.run(command);
            chat.close();
            out
        };
        for shell in &shells {
            for network in [true, false] {
                let run = |command: &str| with(shell, &ws, network, false, command);
                let out = run(&connect("github.com", 443));
                assert_eq!(out.contains("connected"), network, "{}: {out}", shell.thread);
                let out = run("curl.exe -sS -o NUL -w 'status %{http_code}' https://github.com");
                assert_eq!(out.contains("status 200"), network, "{}: {out}", shell.thread);
                let out = run(&connect("127.0.0.1", here));
                assert!(!out.contains("connected"), "{}: {out}", shell.thread);
            }
        }
        assert_eq!(appcontainer::is_localhost_allowed(), Ok(false));
        let shell = &shells[1];
        let out = with(shell, &ws, true, true, &connect("127.0.0.1", here));
        assert!(!out.contains("connected"), "not allowed yet: {out}");
        // The runner has the rights already, so that no prompt comes up.
        assert_eq!(appcontainer::allow_localhost(), Ok(true));
        assert_eq!(appcontainer::is_localhost_allowed(), Ok(true));
        for internet in [true, false] {
            for host in ["127.0.0.1", "localhost"] {
                let out = with(shell, &ws, internet, true, &connect(host, here));
                assert!(out.contains("connected"), "{host}: {out}");
            }
            let out = with(shell, &ws, internet, true, &connect("github.com", 443));
            assert_eq!(out.contains("connected"), internet, "{out}");
        }
        // Without the switch, it stays as it was.
        let out = with(shell, &ws, true, false, &connect("127.0.0.1", here));
        assert!(!out.contains("connected"), "{out}");
        // The chats that may do this share a container, but not their folders.
        let write = |text: &str| format!("Set-Content local.txt {text}; Get-Content local.txt");
        let out = with(shell, &ws, true, true, &write("theirs"));
        assert!(out.contains("theirs"), "{out}");
        let theirs = ws.join("local.txt");
        let command = format!("{}; Get-Content '{}'", write("mine"), theirs.display());
        let out = with(shell, &other, true, true, &command);
        // An error shows the command, but not what is in the file.
        let printed: Vec<&str> = out.lines().map(str::trim).collect();
        assert!(printed.contains(&"mine") && !printed.contains(&"theirs"), "{out}");

        let _ = std::fs::remove_dir_all(&base);
    }
}

/// The tools of the shells end to end on Windows: the sandbox, the shell and what the model gets. Mirrors the lib unit tests that are ignored on
/// Windows because they would re-exec libtest as the helper.
#[cfg(windows)]
mod shell_tool {
    use super::chat::Chat;
    use serde_json::json;
    use std::path::Path;
    use tauri_plugin_agent_tools::tools::terminal::Terminal;
    use tauri_plugin_agent_tools::tools::{appcontainer, session};

    pub fn run(rt: &tokio::runtime::Runtime) {
        let base = std::env::temp_dir().join(format!("jan_shell_tool_{}", std::process::id()));
        let ws = base.join("ws");
        let scratch = base.join("scratch");
        std::fs::create_dir_all(&ws).expect("create workspace");
        std::fs::create_dir_all(&scratch).expect("create scratch");
        let chat = |id: &str| Chat::new(rt, id, &ws, &scratch);

        // A program that takes one command and ends with it, of which nothing else is known.
        let one = Terminal { shell: "cmd".into(), parameters: "/Q /K @echo off".into(), ..Default::default() };
        let one = Chat { terminal: one, thread: "one".into(), ..chat("cmd") };
        let out = one.run("echo hi\nexit 3");
        assert!(out.contains("hi") && out.contains("[exit 3]"), "{out}");
        let started = one.call(json!({ "command": "echo one\nping -n 3 localhost > nul\necho two\nexit 0", "timeout": 0 }));
        assert!(started.contains("Get the rest with QueryShellStatus, or stop it with InterruptShell"), "{started}");
        let rest = one.rest(false, 60);
        assert!(rest.contains("two") && rest.contains("[exit 0]"), "{rest}");

        // The shells the user can choose, which stay.
        let run = |preset: &str, command: &str| chat(preset).run(command);
        for (name, set, get, forbidden) in [
            ("powershell-file", "$x = 'ünï 中文'; md sub | Out-Null; cd sub", "$x; Set-Content here.txt $x; cmd /c exit 3", "Set-Content C:\\Users\\Public\\jan.txt x"),
            ("pwsh-file", "$x = 'ünï 中文'; md sub2 | Out-Null; cd sub2", "$x; Set-Content here.txt $x; cmd /c exit 3", "Set-Content C:\\Users\\Public\\jan.txt x"),
            ("cmd-file", "set x=ünï 中文\nmd sub3\ncd sub3", "echo %x%\necho %x%> here.txt\nsort\nexit /b 3", "copy here.txt C:\\Users\\Public\\jan.txt"),
        ] {
            assert_eq!(run(name, set), "[new shell]\n\nExit code: 0", "{name}");
            assert_eq!(run(name, get), "ünï 中文\n\nExit code: 3", "{name}");
            assert_eq!(run(name, "echo one"), "one\n\nExit code: 0", "{name}");
            let out = run(name, forbidden);
            assert!(out.contains("\n\nExit code: 1"), "{name}: {out}");
            assert!(!Path::new("C:\\Users\\Public\\jan.txt").exists(), "{name}: {out}");
            session::close(Some(name));
        }
        // Without a file, and behind another program that sets the code page.
        for name in ["powershell", "pwsh"] {
            assert_eq!(run(name, "$x = 'ünï 中文'"), "[new shell]\n\nExit code: 0", "{name}");
            assert_eq!(run(name, "$x\n$PWD.Path -like '*jan*'"), "ünï 中文\nTrue\n\nExit code: 0", "{name}");
            session::close(Some(name));
        }
        // The model presses Ctrl+C for what runs in there, and the shell stays. (`ping`
        // ends at once in there, and `echo on` is a command of its own for cmd.)
        let mut wrong = Vec::new();
        for (name, set, command, get) in [
            ("powershell-file", "$x = 5", "'on'; cmd /c 'powershell -Command Start-Sleep 60'; Set-Content no.txt x", "$x"),
            ("pwsh-file", "$x = 5", "'on'; Start-Sleep 60; Set-Content no.txt x", "$x"),
            ("cmd-file", "set x=5", "echo(on\npowershell -Command Start-Sleep 60\necho x> no.txt", "echo %x%"),
        ] {
            assert_eq!(run(name, set), "[new shell]\n\nExit code: 0", "{name}");
            let out = chat(name).call(json!({ "command": command, "timeout": 3 }));
            let started = out.starts_with("on\n\n[Still running after 3 seconds");
            let out = chat(name).rest(true, 40);
            let next = run(name, get);
            eprintln!("  {name}, stopped: {out:?}, then: {next:?}");
            let stopped = !out.contains("still runs") && !ws.join("no.txt").exists();
            let stays = name == "cmd-file" || next == "5\n\nExit code: 0";
            if !(started && stopped && stays) {
                wrong.push(name);
            }
            session::close(Some(name));
            let _ = std::fs::remove_file(ws.join("no.txt"));
        }
        assert!(wrong.is_empty(), "Ctrl+C: {wrong:?}");
        for folder in ["sub", "sub2", "sub3"] {
            assert!(ws.join(folder).join("here.txt").is_file(), "{folder}");
        }

        // All of the command arrives as written, whatever it is made of.
        // (cmd takes a space before the `&&` for a part of what `echo` prints.)
        let out = run(
            "cmd-file",
            "echo \"a b\" \\\\ ü中文!\nsort\nif 1==1 (\n  echo in 1\n) else (\n  echo in 2\n)\n\
             for %%i in (x y) do @echo [%%i]\nmkdir 目录é && echo ü中文> 目录é\\x.txt&& type 目录é\\x.txt\ncd nowhere",
        );
        assert_eq!(
            out,
            "[new shell]\n\"a b\" \\\\ ü中文!\nin 1\n[x]\n[y]\nü中文\n\
             The system cannot find the path specified.\n\nExit code: 1"
        );
        assert_eq!(run("cmd-file", "chcp"), "Active code page: 65001\n\nExit code: 0");
        // Of cmd's own commands, Windows refuses some in there: those that look
        // at the drive, whose root is out of reach. The model is told what to do
        // instead. What the user attaches comes from outside, later than the
        // container's access to the folder.
        let attached = ws.join("Q3 报告 é.txt");
        std::fs::write(&attached, "attached").unwrap();
        let out = run(
            "cmd-file",
            "type \"Q3 报告 é.txt\"\necho.\nfor %%i in (*) do @echo %%i\n\
             md _del && move \"Q3 报告 é.txt\" _del && rd /s /q _del",
        );
        assert!(out.starts_with("attached\nQ3 报告 é.txt\n"), "cmd: {out}");
        assert!(out.ends_with("\n\nExit code: 0"), "cmd: {out}");
        assert!(!attached.exists() && !ws.join("_del").exists(), "cmd: {out}");

        // The simplest settings that do. The folder of the chat is the one it may write to.
        let simple = Terminal {
            shell: "cmd.exe".into(),
            parameters: "/Q".into(),
            postfix: "@echo off\necho $(RNG)".into(),
            terminator: "$(RNG)".into(),
            ..Default::default()
        };
        let with = |terminal: Terminal| Chat { terminal, thread: "simple".into(), ..chat("cmd") };
        let run = |command: &str| with(simple.clone()).run(command);
        assert_eq!(run("echo a b"), "[new shell]\na b");
        // Overwritten as in a console, or left to the model.
        std::fs::write(ws.join("cr.txt"), "Hello\r1\r2\r3\r\nwmic\r\r\n").unwrap();
        for (keep, expected) in [(false, "3ello\nwmic"), (true, "Hello\r1\r2\r3\r\nwmic")] {
            let out = Chat { keep_cr: keep, thread: "cr".into(), ..chat("cmd-file") }.run("type cr.txt");
            assert!(out.contains(expected), "{out:?}");
            assert_eq!(out.contains('\r'), keep, "{out:?}");
        }
        let out = run("set y=5\necho [%y%]");
        assert_eq!(out, "[5]");
        let there = Terminal { prefix: "cd /d \"$(CHATDIR)\"".into(), ..simple.clone() };
        let out = with(there).run("echo x> chatdir.txt");
        assert!(ws.join("chatdir.txt").is_file(), "{out}");

        // Windows does not let it have the NUL device in there, which Git opens at once, unless
        // it was told to. This is how the model finds out whether files can go back with the
        // chat.
        let git = |command: &str| chat("powershell-file").run(command);
        let out = git("git --version");
        assert!(out.contains("/dev/null") && !out.contains("git version"), "Git works in there: {out}");
        session::close(None);
        assert_eq!(appcontainer::is_git_allowed(), Ok(false));
        assert_eq!(appcontainer::allow_git(), Ok(true));
        let out = git("git --version");
        assert!(!out.contains("git version"), "without being asked for: {out}");
        session::close(None);
        let git = |command: &str| {
            let mut chat = chat("powershell-file");
            (chat.sandbox.git, chat.sandbox.network) = (true, true);
            chat.run(command)
        };
        let commit = "git add -A; git commit --allow-empty -m x; git rev-parse HEAD";
        let out = git(&format!(
            "git init; git config user.name jan; git config user.email jan@localhost; Set-Content a.txt 1; {commit}"
        ));
        let hash = |line: &&str| line.len() == 40 && line.chars().all(|c| c.is_ascii_hexdigit());
        let hash = out.lines().rfind(hash).unwrap_or_else(|| panic!("Git in there: {out}"));
        git(&format!("Set-Content a.txt 2; Set-Content b.txt 2; {commit}"));
        std::fs::write(ws.join("attached.txt"), "new").unwrap();
        git(&format!("git reset --hard {hash}"));
        assert_eq!(std::fs::read_to_string(ws.join("a.txt")).unwrap().trim(), "1");
        assert!(!ws.join("b.txt").exists() && ws.join("attached.txt").exists());
        git("git clone -q --depth 1 https://github.com/octocat/Hello-World.git cloned");
        assert!(ws.join("cloned").join("README").is_file());
        // What is above stays closed, but for its name.
        let above = git(
            "foreach ($folder in '..', $env:USERPROFILE, 'C:\\Users') { \"$(Test-Path $folder) $(@(Get-ChildItem $folder -Name -ErrorAction SilentlyContinue).Count)\" }",
        );
        assert!(above.starts_with("True 0\nTrue 0\nTrue 0\n"), "{above}");
        session::close(None);
        std::fs::remove_dir_all(ws.join(".git")).expect("the repository can be deleted");

        // What is said if the shell cannot start in there.
        let out = chat("bash-file").run("echo hi");
        assert!(
            out.starts_with("ERROR: the shell was not opened, because it ") && !out.contains("\nhi"),
            "unexpected: {out}"
        );
        eprintln!("sandbox_spawn: Git's bash in there: {out}");

        let left: Vec<_> = std::fs::read_dir(&scratch).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert!(!left.iter().any(|name| name.to_string_lossy().starts_with("jan-") && name != "jan-output"), "{left:?}");

        eprintln!("sandbox_spawn: shell tool ok");
        let _ = std::fs::remove_dir_all(&base);
    }
}
