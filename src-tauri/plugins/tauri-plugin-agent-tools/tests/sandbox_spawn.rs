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
    #[cfg(windows)]
    windows::run();
    #[cfg(windows)]
    shell_tool::run();
    #[cfg(not(windows))]
    eprintln!("sandbox_spawn: AppContainer only, nothing to run on this platform");
}

#[cfg(windows)]
mod windows {
    use std::path::{Path, PathBuf};
    use tauri_plugin_agent_tools::tools::appcontainer;
    use tauri_plugin_agent_tools::tools::jail::{self, Backend, Policy};
    use tauri_plugin_agent_tools::tools::proc::{self, ShellConfig, ShellEnv, ShellKind};

    pub fn run() {
        assert_eq!(
            jail::backend(),
            Backend::AppContainer,
            "the sandbox must be available on a Windows runner"
        );
        // Deliberately the raw `TEMP` path: on a runner it is the 8.3
        // `RUNNER~1` form, as it is for any user with a long name, and the
        // helper must still give the shell a working directory it can use.
        let ws = std::env::temp_dir().join(format!("jan_sandbox_spawn_{}", std::process::id()));
        std::fs::create_dir_all(&ws).expect("create workspace");
        let rt = tokio::runtime::Runtime::new().expect("runtime");

        let system = PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"))
            .join("System32");
        let inbox = system.join(r"WindowsPowerShell\v1.0\powershell.exe");
        assert_eq!(proc::shell().program, inbox, "5.1 is the default, whatever else is installed");
        let shells = ["pwsh.exe", "powershell.exe"].map(|name| {
            (name, proc::named_shell(name).unwrap_or_else(|e| panic!("{name}: {e}")))
        });
        assert_ne!(
            proc::shell().kind,
            ShellKind::Posix,
            "Windows must resolve a native shell, not bash: {}",
            proc::shell().program.display()
        );
        for (label, shell) in &shells {
            let (ok, out) = rt.block_on(spawn(shell, &ws, "echo ok"));
            assert!(ok, "{label}: a command must start and succeed in the sandbox: {out}");
            assert!(out.contains("ok"), "{label}: output lost: {out}");
            let (ok, out) = rt.block_on(spawn(shell, &ws, "exit 3"));
            assert!(!ok, "{label}: a failing command must report failure: {out}");
            eprintln!("sandbox_spawn: {label} ({}) ok", shell.program.display());
        }
        // Windows PowerShell 5.1 cannot autoload modules in the container, so
        // cmdlets from each imported inbox module must still resolve.
        let (ok, out) = rt.block_on(spawn(
            &shells[1].1,
            &ws,
            "Get-ChildItem | Out-Null; 'x' | ConvertTo-Json; echo ok",
        ));
        assert!(ok && out.contains("ok"), "powershell 5.1 core cmdlets: {out}");
        // Each shell works *in* the workspace: a relative write lands there, a
        // listing reads it back, and an external program starts. PowerShell
        // otherwise begins at `C:\`, which the container cannot use, and on
        // 5.1 then fails every external program ("Cannot find drive").
        for (label, shell, command) in [
            (
                "powershell 7",
                &shells[0].1,
                "Set-Content -Path rel-a.txt -Value hi; Get-ChildItem rel-a.txt | Out-Null; \
                 Get-Content rel-a.txt; whoami | Out-Null; cmd /c exit 5",
            ),
            (
                "powershell 5.1",
                &shells[1].1,
                "Set-Content -Path rel-b.txt -Value hi; Get-ChildItem rel-b.txt | Out-Null; \
                 Get-Content rel-b.txt; whoami | Out-Null; cmd /c exit 5",
            ),
        ] {
            let (code, out) = rt.block_on(spawn_code(shell, &ws, command));
            assert_eq!(code, Some(5), "{label}: the external program's code comes back: {out}");
            assert!(out.contains("hi"), "{label}: relative read failed: {out}");
        }
        for name in ["rel-a.txt", "rel-b.txt"] {
            assert!(ws.join(name).is_file(), "{name} must be written inside the workspace");
        }
        // An error names the command, never the wrapper script around it.
        for (label, shell) in &shells {
            let (ok, out) = rt.block_on(spawn(shell, &ws, "Write-Error boom; exit 2"));
            assert!(!ok && out.contains("boom"), "{label}: {out}");
            assert!(!out.contains("SetShouldExit"), "{label}: wrapper leaked: {out}");
        }
        // All of the command arrives as written, whatever it is made of, and what
        // it starts finds nothing to read.
        for (label, shell) in &shells {
            let command = "$s = \"a \"\"b\"\" 'c' \\\\ ü中文\"\n$s\ncmd /c sort\n\
                           if ($false) {\n  'in 1'\n}\nelse {\n  'in 2'\n}\ncmd /c exit 6";
            let (code, out) = rt.block_on(spawn_code(shell, &ws, command));
            assert_eq!(code, Some(6), "{label}: {out}");
            assert!(out.contains("a \"b\" 'c' \\\\ ü中文\r\nin 2"), "{label}: {out:?}");
        }
        // Git's bash cannot start in there. Should it ever, the help has to say so.
        let bash = proc::named_shell(r"C:\Program Files\Git\bin\bash").expect("the runner has Git");
        let (ok, out) = rt.block_on(spawn(&bash, &ws, "echo it runs"));
        assert!(!ok && !out.contains("it runs"), "Git's bash works in the container: {out}");
        eprintln!("sandbox_spawn: Git's bash does not start: {}", out.trim());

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
        for (label, shell) in &shells {
            for network in [true, false] {
                let run = |command: &str| {
                    rt.block_on(spawn_with(shell, &ws, command, (network, false))).1
                };
                let out = run(&connect("github.com", 443));
                eprintln!("sandbox_spawn: {label}, network {network}: {}", out.trim());
                assert_eq!(out.contains("connected"), network, "{label}: {out}");
                let out = run("curl.exe -sS -o NUL -w 'status %{http_code}' https://github.com");
                assert_eq!(out.contains("status 200"), network, "{label}: {out}");
                let out = run(&connect("127.0.0.1", here));
                assert!(!out.contains("connected"), "{label}: {out}");
            }
        }
        assert_eq!(appcontainer::is_localhost_allowed(), Ok(false));
        let (label, shell) = &shells[1];
        let local = |ws: &Path, internet: bool, command: &str| {
            rt.block_on(spawn_with(shell, ws, command, (internet, true))).1
        };
        let out = local(&ws, true, &connect("127.0.0.1", here));
        assert!(!out.contains("connected"), "{label}, not allowed yet: {out}");
        // The runner has the rights already, so that no prompt comes up.
        assert_eq!(appcontainer::allow_localhost(), Ok(true));
        assert_eq!(appcontainer::is_localhost_allowed(), Ok(true));
        for internet in [true, false] {
            for host in ["127.0.0.1", "localhost"] {
                let out = local(&ws, internet, &connect(host, here));
                eprintln!("sandbox_spawn: {host}, internet {internet}: {}", out.trim());
                assert!(out.contains("connected"), "{label}, {host}: {out}");
            }
            let out = local(&ws, internet, &connect("github.com", 443));
            assert_eq!(out.contains("connected"), internet, "{label}: {out}");
        }
        // Without the switch, it stays as it was.
        let out = rt.block_on(spawn_with(shell, &ws, &connect("127.0.0.1", here), (true, false))).1;
        assert!(!out.contains("connected"), "{label}: {out}");
        // The chats that may do this share a container, but not their folders.
        let other = ws.with_extension("other");
        std::fs::create_dir_all(&other).expect("create workspace");
        let write = |text: &str| format!("Set-Content local.txt {text}; Get-Content local.txt");
        let out = local(&ws, true, &write("theirs"));
        assert!(out.contains("theirs"), "{label}: {out}");
        let theirs = ws.join("local.txt");
        let out = local(&other, true, &format!("{}; Get-Content '{}'", write("mine"), theirs.display()));
        // An error shows the command, but not what is in the file.
        let printed: Vec<&str> = out.lines().map(str::trim).collect();
        assert!(printed.contains(&"mine") && !printed.contains(&"theirs"), "{label}: {out}");
        let _ = std::fs::remove_dir_all(scratch(&other));
        let _ = std::fs::remove_dir_all(&other);

        let _ = std::fs::remove_dir_all(scratch(&ws));
        let _ = std::fs::remove_dir_all(&ws);
    }

    /// Spawn `command` through the sandbox exactly as the shell tool does:
    /// `jail::wrap` turns the shell into the helper re-exec, and `proc::spawn`
    /// clears the environment down to the allowlist before starting it.
    async fn spawn(shell: &ShellConfig, ws: &Path, command: &str) -> (bool, String) {
        let (code, text) = spawn_code(shell, ws, command).await;
        (code == Some(0), text)
    }

    /// The folder for temporary files, as every conversation has one.
    fn scratch(ws: &Path) -> PathBuf {
        let folder = ws.with_extension("scratch");
        std::fs::create_dir_all(&folder).expect("create scratch");
        folder
    }

    /// [`spawn`] with the exit code itself.
    async fn spawn_code(shell: &ShellConfig, ws: &Path, command: &str) -> (Option<i32>, String) {
        spawn_with(shell, ws, command, (false, false)).await
    }

    /// The same, with the internet and the local network or without.
    async fn spawn_with(
        shell: &ShellConfig,
        ws: &Path,
        command: &str,
        (internet, local): (bool, bool),
    ) -> (Option<i32>, String) {
        let scratch = scratch(ws);
        let mut policy = Policy::new(ws, internet).with_scratch_root(&scratch);
        policy.allow_local_network = local;
        let wrapped = jail::wrap(shell, &policy).expect("AppContainer wrapper");
        let child = proc::spawn(&wrapped, command, ws, Some(&scratch), ShellEnv::default(), None)
            .await
            .expect("spawn the helper");
        let pid = child.id();
        let out = child.wait_with_output().await.expect("wait");
        if let Some(pid) = pid {
            proc::unregister(None, pid);
        }
        let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
        text.push_str(&String::from_utf8_lossy(&out.stderr));
        (out.status.code(), text)
    }
}

/// The `shell` tool end to end on Windows: the gate, the sandbox wrap, the spawn
/// and the result formatting. Mirrors the lib unit tests that are ignored on
/// Windows because they would re-exec libtest as the helper.
#[cfg(windows)]
mod shell_tool {
    use serde_json::json;
    use std::path::Path;
    use tauri_plugin_agent_tools::tools::terminal::{self, Terminal};
    use tauri_plugin_agent_tools::tools::{
        appcontainer, handlers, jail, lookup, session, ToolContext,
    };

    pub fn run() {
        let base = std::env::temp_dir().join(format!("jan_shell_tool_{}", std::process::id()));
        let ws = base.join("ws");
        let scratch = base.join("scratch");
        std::fs::create_dir_all(&ws).expect("create workspace");
        std::fs::create_dir_all(&scratch).expect("create scratch");
        // A store under the test's own dir, so nothing lands in the real Jan home.
        let store = tauri_plugin_agent_tools::workspace::project_store_in(&base.join("home"), &ws);
        let rt = tokio::runtime::Runtime::new().expect("runtime");
        let shell = |command: &str, extra: serde_json::Value| {
            let mut args = json!({ "command": command });
            if let (Some(args), Some(extra)) = (args.as_object_mut(), extra.as_object()) {
                args.extend(extra.clone());
            }
            let ctx = ToolContext::new(&ws, &store, &[]).with_scratch_root(&scratch);
            rt.block_on(handlers::execute_builtin(
                lookup("shell").unwrap(),
                &args,
                &ctx,
            ))
            .0
        };

        // commands::tests::bash_runs_only_when_the_sandbox_can_enforce
        let out = shell("echo hi", json!({}));
        if jail::backend().enforces() {
            assert!(
                !out.starts_with("ERROR"),
                "sandboxed shell should run: {out}"
            );
            assert!(out.contains("hi"), "got: {out}");
        } else {
            assert!(
                out.contains("no OS sandbox"),
                "the model must be told why: {out}"
            );
        }

        // handlers::tests::bash_success_emits_exit_0_marker
        let out = shell("echo done", json!({}));
        assert!(!out.starts_with("ERROR"), "unexpected: {out}");
        assert!(
            out.contains("done") && out.contains("[exit 0]"),
            "unexpected: {out}"
        );

        // handlers::tests::bash_nonzero_exit_is_not_error
        let out = shell("echo hi; exit 3", json!({}));
        assert!(!out.starts_with("ERROR"), "unexpected: {out}");
        assert!(
            out.contains("hi") && out.contains("[exit 3]"),
            "unexpected: {out}"
        );

        // handlers::tests::a_command_that_outruns_its_timeout_is_fetched_with_another_call
        let started = shell("echo one; sleep 2; echo two", json!({ "timeout": 0 }));
        assert!(started.contains("Get the rest, or stop it, with `running_call`"), "{started}");
        let ctx = ToolContext::new(&ws, &store, &[]).with_scratch_root(&scratch);
        let running_call = |args: serde_json::Value, ctx: &ToolContext| {
            rt.block_on(handlers::execute_builtin(lookup("running_call").unwrap(), &args, ctx)).0
        };
        let rest = running_call(json!({ "timeout": 60 }), &ctx);
        assert!(rest.contains("two") && rest.contains("[exit 0]"), "unexpected: {rest}");

        // The shells the user can choose, which stay.
        let run = |preset: &str, command: &str| {
            let terminal = terminal::preset(preset).unwrap();
            run_in(&rt, &ws, &store, &scratch, terminal, preset, command)
        };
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
            let ctx = ToolContext::new(&ws, &store, &[])
                .with_scratch_root(&scratch)
                .with_thread_id(Some(name))
                .with_terminal(terminal::preset(name));
            assert_eq!(run(name, set), "[new shell]\n\nExit code: 0", "{name}");
            let args = json!({ "command": command, "timeout": 3 });
            let out = rt.block_on(handlers::execute_builtin(lookup("shell").unwrap(), &args, &ctx)).0;
            let started = out.starts_with("on\n\n[Still running after 3 seconds");
            eprintln!("  {name}: {out:?}");
            let out = running_call(json!({ "action": "stop", "timeout": 40 }), &ctx);
            let next = run(name, get);
            eprintln!("  {name}, stopped: {out:?}, then: {next:?}");
            let stopped = !out.contains("still running") && !ws.join("no.txt").exists();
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

        // The simplest settings that do, with cmd showing what it reads. The folder of
        // the chat is the one it may write to.
        let simple = Terminal {
            shell: "cmd.exe".into(),
            postfix: "echo $(RNG)".into(),
            terminator: "$(RNG)".into(),
            ..Default::default()
        };
        let run = |command: &str| run_in(&rt, &ws, &store, &scratch, simple.clone(), "simple", command);
        assert_eq!(run("echo a b"), "[new shell]\necho a b\na b");
        // Overwritten as in a console, or left to the model.
        std::fs::write(ws.join("cr.txt"), "Hello\r1\r2\r3\r\nwmic\r\r\n").unwrap();
        for (keep, expected) in [(false, "3ello\nwmic"), (true, "Hello\r1\r2\r3\r\nwmic")] {
            let ctx = ToolContext::new(&ws, &store, &[])
                .with_scratch_root(&scratch)
                .with_thread_id(Some("cr"))
                .with_terminal(terminal::preset("cmd-file"))
                .with_carriage_returns(keep);
            let args = json!({ "command": "type cr.txt" });
            let out = rt.block_on(handlers::execute_builtin(lookup("shell").unwrap(), &args, &ctx)).0;
            assert!(out.contains(expected), "{out:?}");
            assert_eq!(out.contains('\r'), keep, "{out:?}");
        }
        let out = run("set y=5\necho [%y%]");
        assert!(out.ends_with(">echo [%y%]\n[5]"), "{out}");
        let there = Terminal { prefix: "cd /d \"$(CHATDIR)\"".into(), ..simple.clone() };
        let out = run_in(&rt, &ws, &store, &scratch, there, "simple", "echo x> chatdir.txt");
        assert!(ws.join("chatdir.txt").is_file(), "{out}");

        // Windows does not let it have the NUL device in there, which Git opens at once, unless
        // it was told to. This is how the model finds out whether files can go back with the
        // chat.
        let git = |command: &str| {
            let shell = terminal::preset("powershell-file").unwrap();
            run_in(&rt, &ws, &store, &scratch, shell, "git", command)
        };
        let out = git("git --version");
        assert!(out.contains("/dev/null") && !out.contains("git version"), "Git works in there: {out}");
        session::close(None);
        assert_eq!(appcontainer::is_git_allowed(), Ok(false));
        assert_eq!(appcontainer::allow_git(), Ok(true));
        let out = git("git --version");
        assert!(!out.contains("git version"), "without being asked for: {out}");
        session::close(None);
        let git = |command: &str| {
            let ctx = ToolContext::new(&ws, &store, &[])
                .with_scratch_root(&scratch)
                .with_thread_id(Some("git"))
                .with_git(true)
                .with_network(true)
                .with_terminal(terminal::preset("powershell-file"));
            let args = json!({ "command": command, "timeout": 90 });
            let out = rt.block_on(handlers::execute_builtin(lookup("shell").unwrap(), &args, &ctx)).0;
            eprintln!("  {command}: {out:?}");
            out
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
        let bash = terminal::preset("bash-file").unwrap();
        let out = run_in(&rt, &ws, &store, &scratch, bash, "bash", "echo hi");
        assert!(
            out.starts_with("ERROR: the command was not run, because the shell ") && !out.contains("\nhi"),
            "unexpected: {out}"
        );
        eprintln!("sandbox_spawn: Git's bash in there: {out}");

        let left: Vec<_> = std::fs::read_dir(&scratch).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert!(!left.iter().any(|name| name.to_string_lossy().starts_with("jan-") && name != "jan-bash"), "{left:?}");

        eprintln!("sandbox_spawn: shell tool ok");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Run `command` in the shell a conversation keeps.
    fn run_in(
        rt: &tokio::runtime::Runtime,
        ws: &Path,
        store: &Path,
        scratch: &Path,
        terminal: Terminal,
        thread: &str,
        command: &str,
    ) -> String {
        let ctx = ToolContext::new(ws, store, &[])
            .with_scratch_root(scratch)
            .with_thread_id(Some(thread))
            .with_terminal(Some(terminal));
        let args = json!({ "command": command, "timeout": 90 });
        let started = std::time::Instant::now();
        let out = rt.block_on(handlers::execute_builtin(lookup("shell").unwrap(), &args, &ctx)).0;
        eprintln!("  {thread} {:.2} s: {out:?}", started.elapsed().as_secs_f32());
        out
    }
}
