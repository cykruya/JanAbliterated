//! The `shell` tool in the modes without the AppContainer: with the user's
//! rights, as administrator and as TrustedInstaller, each with a real shell.
//!
//! `harness = false` for the reason given in `sandbox_spawn.rs`. It runs only if
//! `JAN_TEST_NSUDO` holds the path of `NSudoLG.exe`: on a computer that asks the
//! user before it elevates, every conversation would bring up a prompt.

fn main() {
    tauri_plugin_agent_tools::run_sandbox_helper_if_requested();
    // Where the installer does not put it.
    if let Some(bridge) = std::env::var_os("JAN_TEST_BRIDGE") {
        let _ = tauri_plugin_agent_tools::tools::bridge::PROGRAM.set(bridge.into());
    }
    #[cfg(windows)]
    match std::env::var_os("JAN_TEST_NSUDO") {
        Some(nsudo) => windows::run(nsudo.into()),
        None => eprintln!("elevated_spawn: JAN_TEST_NSUDO is not set, nothing to run"),
    }
}

#[cfg(windows)]
mod model;

#[cfg(windows)]
mod windows {
    use super::model;
    use serde_json::{json, Value};
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};
    use tauri_plugin_agent_tools::tools::breaking::BreakEvent;
    use tauri_plugin_agent_tools::tools::elevated::{Elevation, ShellMode};
    use tauri_plugin_agent_tools::tools::shell::{self, ShellContext};
    use tauri_plugin_agent_tools::tools::terminal::{preset, Terminal};
    use tauri_plugin_agent_tools::tools::{proc, session, ShellLimits};

    const TRUSTED_INSTALLER: &str =
        "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
    const INTEGRITY_HIGH: &str = "S-1-16-12288";
    const INTEGRITY_SYSTEM: &str = "S-1-16-16384";

    fn standard() -> Terminal {
        preset("powershell-file").unwrap()
    }

    struct Shell {
        name: &'static str,
        elevation: Option<Elevation>,
        base: PathBuf,
        rt: tokio::runtime::Runtime,
    }

    impl Shell {
        fn ws(&self) -> PathBuf {
            self.base.join("work space é")
        }

        fn run(&self, command: &str, timeout: u64) -> String {
            self.run_in(self.name, command, timeout)
        }

        fn run_in(&self, thread: &str, command: &str, timeout: u64) -> String {
            self.run_with(standard(), thread, command, timeout)
        }

        fn run_with(
            &self,
            terminal: Terminal,
            thread: &str,
            command: &str,
            timeout: u64,
        ) -> String {
            let args = json!({ "command": command, "timeout": timeout });
            let ws = self.ws();
            let started = Instant::now();
            let out = self.rt.block_on(model::run(args, &self.context(&ws, terminal, thread)));
            let what = command.lines().next().unwrap_or_default();
            eprintln!("  {:.1} s  {what}", started.elapsed().as_secs_f32());
            out
        }

        fn context<'a>(&self, ws: &'a Path, terminal: Terminal, thread: &'a str) -> ShellContext<'a> {
            ShellContext {
                thread,
                workspace: ws,
                terminal,
                sandbox: None,
                elevation: self.elevation.clone(),
                keep_cr: false,
                limits: ShellLimits { most_shells: 0, ..Default::default() },
            }
        }

        fn stop(&self, thread: &str) -> String {
            self.rt.block_on(model::rest(thread, true, 40))
        }
    }

    fn wait_for(path: &Path, seconds: u64) -> bool {
        (0..seconds * 10).any(|_| {
            std::thread::sleep(Duration::from_millis(100));
            path.exists()
        })
    }

    pub fn run(nsudo: PathBuf) {
        let new = |name, elevation| {
            let base = std::env::temp_dir().join(format!("jan_{name}_{}", std::process::id()));
            let shell = Shell { name, elevation, base, rt: tokio::runtime::Runtime::new().unwrap() };
            std::fs::create_dir_all(shell.ws()).expect("create workspace");
            eprintln!("{name}");
            shell
        };
        if has_all_rights() {
            // The user started Jan with NSudo: the ssh-bridge it starts itself already has them.
            let shell = new("trustedinstaller", ShellMode::TrustedInstaller.elevation());
            check(&shell);
            let bridge = bridge_of(&shell, shell.name);
            let parent = format!("\"parent=$((Get-CimInstance Win32_Process -Filter 'ProcessId={bridge}').ParentProcessId)\"");
            assert_eq!(number(&shell.run(&parent, 90), "parent="), std::process::id());
            session::close_all();
            let _ = std::fs::remove_dir_all(&shell.base);
            eprintln!("elevated_spawn: ok");
            return;
        }
        for (name, elevation) in [
            ("unrestricted", None),
            ("administrator", Some(Elevation::Administrator)),
            ("trustedinstaller", Some(Elevation::TrustedInstaller(nsudo))),
        ] {
            let shell = new(name, elevation);
            check(&shell);
            check_state(&shell);
            check_programs(&shell);
            check_several(&shell);
            check_ctrl_c(&shell);
            check_typed(&shell);
            check_git(&shell);
            if shell.elevation.is_some() {
                check_bridge(&shell);
            }
            session::close_all();
            let _ = std::fs::remove_dir_all(&shell.base);
        }
        eprintln!("elevated_spawn: ok");
    }

    fn check(shell: &Shell) {
        let who = shell.run("whoami; whoami /groups /fo csv /nh; $env:USERPROFILE", 90);
        let has = |sid: &str| who.contains(sid);
        eprintln!("{}", who.lines().filter(|l| !l.contains(',') || l.contains("S-1-16-")).collect::<Vec<_>>().join("\n"));
        assert!(who.ends_with("Exit code: 0"), "{who}");
        match shell.name {
            "administrator" => assert!(has(INTEGRITY_HIGH) && !has(TRUSTED_INSTALLER), "{who}"),
            "trustedinstaller" => assert!(has(INTEGRITY_SYSTEM) && has(TRUSTED_INSTALLER), "{who}"),
            _ => assert!(!has(TRUSTED_INSTALLER), "{who}"),
        }
        // The user's own folders, not those of the account the shell runs as.
        assert!(who.contains(&std::env::var("USERPROFILE").unwrap()), "{who}");

        // Works in the folder it was given; quotes, line breaks and other
        // characters arrive as written, and so does the exit code.
        let out = shell.run(
            "$s = \"a \"\"b\"\" 'c'  ünï 中文\"\nSet-Content -Path rel.txt -Value 'x'\n$s; [Console]::Error.WriteLine('oops')\ncmd /c exit 7",
            90,
        );
        assert!(out.contains("a \"b\" 'c'  ünï 中文") && out.contains("oops"), "{out}");
        assert!(out.ends_with("oops\n\nExit code: 7"), "{out}");
        assert!(shell.ws().join("rel.txt").is_file(), "{out}");

        let out = shell.run("1..20000 | ForEach-Object { \"line $_ of it\" }", 90);
        assert!(out.contains("line 20000 of it") && out.contains("Exit code: 0"), "{out}");

        // What not even an administrator may write to.
        let probe = r"C:\Windows\servicing\jan-elevated-spawn.txt";
        let out = shell.run(
            &format!("Set-Content -Path {probe} -Value x -ErrorAction Stop; Remove-Item {probe}"),
            90,
        );
        assert_eq!(out.contains("Exit code: 0"), shell.name == "trustedinstaller", "{out}");

        // Stop ends all of it, although it has more rights than the one stopping it.
        let (alive, late) = (shell.ws().join("alive.txt"), shell.ws().join("late.txt"));
        let out = shell.run(
            "powershell -NoProfile -Command \"Set-Content alive.txt x; Start-Sleep 6; Set-Content late.txt x\"",
            0,
        );
        assert!(out.contains("Still running"), "{out}");
        assert!(wait_for(&alive, 60), "the command does not run in the background");
        proc::kill_thread(shell.name);
        assert!(!wait_for(&late, 9), "the command outlived its end");
    }

    /// What a command sets is there for the next one, in every shell.
    fn check_state(shell: &Shell) {
        let run = |name: &str, commands: &[(&str, &str)]| {
            for (command, expected) in commands {
                let out = shell.run_with(preset(name).unwrap(), "state", command, 90);
                assert_eq!(out, *expected, "{name}: {command}");
            }
        };
        for name in ["powershell-file", "pwsh-file"] {
            run(name, &[
                ("$x = 'ünï 中文'; function f($y) { \"f $y\" }; pushd C:\\Windows", "[new shell]\n\nExit code: 0"),
                ("$x; f 1; $PWD.Path; cmd /c cd; popd", "ünï 中文\nf 1\nC:\\Windows\nC:\\Windows\n\nExit code: 0"),
                ("cmd /c exit 7", "\nExit code: 7"),
                ("return 4", "4\n\nExit code: 0"),
                ("$h = @'\na\n\n\nb\n'@\n$h.Length", "5\n\nExit code: 0"),
                ("$x # comment", "ünï 中文\n\nExit code: 0"),
            ]);
            for (command, message) in
                [("throw 'boom'; 'no'", "boom"), ("Write-Error nope", "nope"), ("if (1 {", "{"), ("gi C:\\nowhere", "nowhere")]
            {
                let out = shell.run_with(preset(name).unwrap(), "state", command, 90);
                eprintln!("{out}");
                assert!(out.contains(message) && out.ends_with("\n\nExit code: 1"), "{name}: {out}");
                assert!(!out.lines().any(|line| line == "no"), "{name}: {out}");
            }
            run(name, &[
                ("$x.Length", "6\n\nExit code: 0"),
                ("'bye'; exit 5; 'no'", "bye\n[exit 5]"),
                ("\"[$x]\"", "[new shell]\n[]\n\nExit code: 0"),
            ]);
        }
        run("cmd-file", &[
            ("set x=ünï 中文\npushd C:\\Windows", "[new shell]\n\nExit code: 0"),
            ("echo %x%\ncd\npopd", "ünï 中文\nC:\\Windows\n\nExit code: 0"),
            ("setlocal enabledelayedexpansion\nset y=1\nfor %%i in (a b) do (set /a y+=1 >nul & echo %%i !y!)", "a 2\nb 3\n\nExit code: 0"),
            ("echo [%y%]", "[]\n\nExit code: 0"),
            ("cmd /c exit 7", "\nExit code: 7"),
            ("echo one", "one\n\nExit code: 0"),
            ("chcp", "Active code page: 65001\n\nExit code: 0"),
            ("echo on", "\nExit code: 0"),
            ("exit /b 3", "\nExit code: 3"),
            ("sort\necho nothing to read", "nothing to read\n\nExit code: 0"),
            ("echo bye\nexit 5\necho no", "bye\n[exit 5]"),
            ("echo [%x%]", "[new shell]\n[]\n\nExit code: 0"),
        ]);
        let cmd = || preset("cmd-file").unwrap();
        let out = shell.run_with(cmd(), "state", "echo a\nif 1==1 (\necho b ) )\necho c", 90);
        eprintln!("a syntax error in cmd: {out}");
        assert!(out.starts_with("a\n") && !out.contains("\nc\n") && out.contains("\nExit code: "), "{out}");
        let out = shell.run_with(cmd(), "state", "echo it goes on", 90);
        assert_eq!(out, "it goes on\n\nExit code: 0");

        run("bash-file", &[
            ("cd /c/Windows; x='ünï 中文'", "[new shell]\n\nExit code: 0"),
            ("pwd; echo \"$x\"; cat; (exit 3)", "/c/Windows\nünï 中文\n\nExit code: 3"),
            ("echo bye; exit 5", "bye\n[exit 5]"),
            ("echo \"[$x]\"", "[new shell]\n[]\n\nExit code: 0"),
        ]);
        run("python-file", &[
            ("import os\nx = 'ünï 中文'\nos.chdir('C:/Windows')", "[new shell]\n\nExit code: 0"),
            ("print(x)\n\nos.system('sort & cd')\nprint(1 / 2)", "ünï 中文\nC:\\Windows\n0.5\n\nExit code: 0"),
            ("print('bye'); quit(4)", "bye\n[exit 4]"),
            ("print('x' in globals())", "[new shell]\nFalse\n\nExit code: 0"),
        ]);
        let out = shell.run_with(preset("python-file").unwrap(), "state", "f(1)", 90);
        assert!(out.contains("NameError") && out.ends_with("\nExit code: 1"), "{out}");
        eprintln!("  what a command sets is kept");

        // What goes on in the background does not hold up the shell, and is not
        // ended with one that is at no command.
        let out = shell.run_in("state", "(Start-Process ping '-n 60 127.0.0.1' -PassThru -WindowStyle Hidden).Id", 90);
        let ping: u32 = out.lines().nth(1).and_then(|line| line.trim().parse().ok()).expect(&out);
        let id = number(&shell.run_in("state", "\"shell=$PID\"", 90), "shell=");
        session::close(Some("state"));
        assert!(ends(id), "the shell is still there");
        assert!(runs(ping), "what it had started went with it");
        let out = shell.run_in("state", &format!("Stop-Process -Force -Id {ping}"), 90);
        assert!(out.contains("Exit code: 0") && ends(ping), "{out}");
        session::close(Some("state"));
    }

    /// Two shells of a conversation are at a command at the same time, and Ctrl+C is for one of
    /// them only.
    fn check_several(shell: &Shell) {
        let ws = shell.ws();
        for preset in ["powershell-file", "cmd-file"].map(|id| self::preset(id).unwrap()) {
            let ctx = shell.context(&ws, preset, "several");
            let [first, second] = [(); 2].map(|()| shell.rt.block_on(model::open(&ctx)).unwrap());
            let tool = |name: &str, args: Value| shell.rt.block_on(shell::use_tool(name, &args, &ctx)).text;
            let run = |shell: u64, command: &str, timeout: u64| {
                tool("RunCommand", json!({ "shell": shell, "command": command, "timeout": timeout }))
            };
            let out = run(first, "ping -n 60 127.0.0.1", 2);
            assert!(out.contains(&format!("in shell {first}.")), "{out}");
            let out = run(second, "ping -n 12 127.0.0.1", 2);
            assert!(out.contains(&format!("in shell {second}.")), "{out}");
            let list = tool("QueryShells", json!({}));
            assert_eq!(list.matches(" has been at this command for ").count(), 2, "{list}");
            assert!(run(second, "echo its-turn", 0).starts_with("[Not started after 0 seconds"));
            let out = tool("InterruptShell", json!({ "shell": first, "timeout": 40 }));
            assert!(!out.contains("still runs"), "{out}");
            let out = tool("QueryShellStatus", json!({ "shell": second }));
            assert!(out.contains(&format!("[Shell {second} has been at")), "Ctrl+C in the other one: {out}");
            let out = tool("QueryShellStatus", json!({ "shell": second, "timeout": 60 }));
            assert!(out.contains("Received = 12") && out.contains("\n\nExit code: 0"), "{out}");
            let out = tool("QueryShellStatus", json!({ "shell": second, "timeout": 60 }));
            assert!(out.contains("its-turn"), "{out}");
            assert_eq!(run(second, "exit 5", 60), "[exit 5]");
            // By force, with what runs there, although it may have more rights than this process.
            let out = run(first, "ping -n 60 127.0.0.1", 2);
            assert!(out.contains(&format!("in shell {first}.")), "{out}");
            let out = tool("KillShell", json!({ "shell": first }));
            assert!(out.contains(&format!("[Shell {first} has been killed")), "{out}");
            assert!(tool("QueryShells", json!({})).starts_with("No shell is open."));
            let pings = || {
                let list = std::process::Command::new("tasklist").args(["/nh", "/fi", "imagename eq ping.exe"]).output();
                String::from_utf8_lossy(&list.expect("tasklist").stdout).to_lowercase().contains("ping.exe")
            };
            assert!((0..50).any(|_| !pings() || { std::thread::sleep(Duration::from_millis(100)); false }), "ping goes on");
            assert!(tool("QueryShellStatus", json!({ "shell": second })).starts_with("ERROR: there is no shell"));
            session::close(Some("several"));
        }
        eprintln!("  two shells at the same time");
    }

    /// The model presses Ctrl+C, which ends the command, but not every shell. (`echo on`
    /// is a command of its own for cmd.)
    fn check_ctrl_c(shell: &Shell) {
        let no = shell.ws().join("no.txt");
        let mut wrong = Vec::new();
        for (name, set, command, get, stays) in [
            ("powershell-file", "$x = 5", "'on'; ping -n 60 127.0.0.1 >$null; Set-Content no.txt x", "$x", true),
            ("powershell-file", "$x = 5", "'on'; Start-Sleep 60; Set-Content no.txt x", "$x", true),
            ("pwsh-file", "$x = 5", "'on'; ping -n 60 127.0.0.1 >$null; Set-Content no.txt x", "$x", true),
            ("pwsh-file", "$x = 5", "'on'; while ($true) { }; Set-Content no.txt x", "$x", true),
            ("cmd-file", "set x=5", "echo(on\nping -n 60 127.0.0.1 >nul\necho x> no.txt", "echo %x%", false),
            ("bash-file", "x=5", "echo on; sleep 60; touch no.txt", "echo $x", true),
            // Busy with a loop of its own.
            ("bash-file", "x=5", "echo on; while :; do :; done; touch no.txt", "echo $x", true),
            ("bash-file", "x=5", "echo on; while :; do :; done; touch no.txt", "echo $x", true),
            ("bash-file", "x=5", "echo on; while :; do :; done; touch no.txt", "echo $x", true),
            // Programs that are not a part of Git.
            ("bash-file", "x=5", "echo on; ping -n 60 127.0.0.1 >/dev/null; touch no.txt", "echo $x", true),
            ("bash-file", "x=5", "f() { ping -n 60 127.0.0.1 | tail -1; touch no.txt; }; echo on; f; touch no.txt", "echo $x", true),
            ("python-file", "x = 5", "import time\nprint('on')\ntime.sleep(60)\nopen('no.txt', 'w')", "print(x)", true),
        ] {
            let run = |command, timeout| shell.run_with(preset(name).unwrap(), "ctrl-c", command, timeout);
            run(set, 90);
            let out = run(command, 3);
            let started = out.starts_with("on\n\n[Still running after 3 seconds in shell ");
            eprintln!("  {name}: {out:?}");
            let out = shell.stop("ctrl-c");
            let next = run(get, 90);
            eprintln!("  {name}, stopped: {out:?}, then: {next:?}");
            let stopped = !out.contains("still runs") && !out.ends_with("Exit code: 0") && !no.exists();
            let goes_on = match stays {
                true => next == "5\n\nExit code: 0",
                false => next.ends_with("\n\nExit code: 0"),
            };
            if !(started && stopped && goes_on) {
                wrong.push(command);
            }
            let _ = std::fs::remove_file(&no);
        }
        // Or whatever the user has chosen instead. The keys go to whoever reads them there.
        let node = "@node -e \"process.on('SIGBREAK', () => { console.log('told'); process.exit(4) }); console.log('on'); setTimeout(() => {}, 60000)\"";
        let reads = "@powershell -NoProfile -Command \"'on'; 1..2 | %% { $k = [Console]::ReadKey($true); 'told ' + $k.Modifiers + ' ' + $k.Key }\" <CON";
        let alt_f_x = "bKeyDown=1 wVirtualKeyCode=0x46 wVirtualScanCode=0x21 UnicodeChar=0x66 dwControlKeyState=0x02\n\
                       bKeyDown=1, wVirtualKeyCode=88, UnicodeChar=0x78";
        for (command, break_event, keys, told) in [
            (node, BreakEvent::CtrlBreak, "", &["told"][..]),
            (reads, BreakEvent::Keys, alt_f_x, &["told Alt F", " X"]),
        ] {
            let terminal = Terminal { break_event, break_keys: keys.into(), ..preset("cmd-file").unwrap() };
            let run = |command, timeout| shell.run_with(terminal.clone(), "break", command, timeout);
            let out = run(command, 6);
            let started = out.starts_with("[new shell]\non\n\n[Still running");
            let stopped = shell.stop("break");
            let next = run("@echo next", 90);
            eprintln!("  {break_event:?}: {out:?}, stopped: {stopped:?}, then: {next:?}");
            if !(started && told.iter().all(|text| stopped.contains(text)) && next == "next\n\nExit code: 0") {
                wrong.push(command);
            }
            session::close(Some("break"));
        }
        // A program that wants to clean up hears of it once, and is not hurried by a second.
        let count = "let n = 0\nprocess.on('SIGINT', () => n++)\nconsole.log('on')\n\
                     setTimeout(() => console.log('heard ' + n), 6000)";
        std::fs::write(shell.ws().join("count.js"), count).unwrap();
        for name in ["powershell-file", "pwsh-file", "cmd-file", "bash-file", "bash", "cmd"] {
            let out = shell.run_with(preset(name).unwrap(), "ctrl-c", "node count.js", 3);
            assert!(out.contains("on\n\n[Still running after 3 seconds"), "{name}: {out}");
            let out = shell.stop("ctrl-c");
            eprintln!("  {name}, node: {out:?}");
            if !out.contains("heard 1\n") {
                wrong.push(name);
            }
        }
        session::close(Some("ctrl-c"));
        assert!(wrong.is_empty(), "Ctrl+C: {wrong:?}");
    }

    /// What the description of the tool asks for, so that files go back with the chat.
    fn check_git(shell: &Shell) {
        let run = |command: &str| shell.run_in("git", command, 90);
        let hash = |out: &str| {
            let hash = |line: &&str| line.len() == 40 && line.chars().all(|c| c.is_ascii_hexdigit());
            out.lines().rfind(hash).unwrap_or_else(|| panic!("no hash: {out}")).to_string()
        };
        run("git init; git config user.name jan; git config user.email jan@localhost");
        let commit = "git add -A; git commit --allow-empty -m x; git rev-parse HEAD";
        let first = hash(&run(commit));
        let seen = hash(&run(&format!("Set-Content a.txt 1; {commit}")));
        run(&format!("Set-Content a.txt 2; Set-Content b.txt 2; {commit}"));
        std::fs::write(shell.ws().join("attached.txt"), "new").unwrap();
        run(&format!("git reset --hard {seen}"));
        let text = |name: &str| std::fs::read_to_string(shell.ws().join(name)).ok();
        assert_eq!(text("a.txt").as_deref().map(str::trim), Some("1"));
        assert_eq!((text("b.txt"), text("attached.txt").as_deref()), (None, Some("new")));
        run("git checkout ORIG_HEAD -- b.txt");
        assert_eq!(text("b.txt").as_deref().map(str::trim), Some("2"));
        assert_eq!(hash(&run("git rev-list --max-parents=0 HEAD")), first);
        session::close(Some("git"));
        // Its files are read-only, and go with the chat all the same.
        std::fs::remove_dir_all(shell.ws().join(".git")).expect("the repository can be deleted");
        eprintln!("  files go back with Git");
    }

    /// The presets that have the command typed, and no file. Ctrl+C is for one line.
    fn check_typed(shell: &Shell) {
        let powershell: &[(&str, &str)] = &[
            ("$x = 'ünï 中文'; cd C:\\Windows", "[new shell]\n\nExit code: 0"),
            ("function f($y) {\n  'one'\n\n  \"f $y\"\n}\nf 1; $x; $x.Length; $PWD.Path", "one\nf 1\nünï 中文\n6\nC:\\Windows\n\nExit code: 0"),
            ("if ($true) {\n  'in'\n}\nelse {\n  'no'\n}", "in\n\nExit code: 0"),
            ("cmd /c exit 7", "\nExit code: 7"),
        ];
        let powershell_waits = "'on'; ping -n 60 127.0.0.1 >$null\n'goes on'";
        for (name, commands, waits) in [
            ("powershell", powershell, powershell_waits),
            ("pwsh", powershell, powershell_waits),
            ("cmd", &[
                ("set x=5", "[new shell]\n\nExit code: 0"),
                ("for %i in (1 2) do @echo %i %x%", "1 5\n2 5\n\nExit code: 0"),
                ("cmd /c exit 7", "\nExit code: 7"),
            ], "echo(on& ping -n 60 127.0.0.1 >nul\necho goes on"),
            ("bash", &[
                ("x='ünï 中文'; cd /c/Windows", "[new shell]\n\nExit code: 0"),
                ("f() {\n  echo one\n\n  echo \"f $1\"\n}\nf 1; echo \"$x\"; pwd", "one\nf 1\nünï 中文\n/c/Windows\n\nExit code: 0"),
                ("(exit 7)", "\nExit code: 7"),
            ], "echo on; sleep 60\necho goes on"),
            ("python", &[
                ("x = 'ünï 中文'; import os, time", "[new shell]\n\nExit code: 0"),
                ("def f(y):\n    return 'f ' + y\n\nprint(f('1'), x)", "f 1 ünï 中文\n\nExit code: 0"),
                ("os.system('sort & echo nothing to read')", "nothing to read\n0\n\nExit code: 0"),
            ], "print('on'); time.sleep(60)\nprint('goes on')"),
        ] {
            let run = |command, timeout| shell.run_with(preset(name).unwrap(), "typed", command, timeout);
            for (command, expected) in commands {
                assert_eq!(run(command, 90), *expected, "{name}: {command}");
            }
            let out = run(waits, 3);
            assert!(out.starts_with("on\n\n[Still running after 3 seconds"), "{name}: {out}");
            let out = shell.stop("typed");
            eprintln!("  {name}, typed, stopped: {out:?}");
            assert!(!out.contains("still runs") && out.contains("\nExit code: "), "{name}: {out}");
            assert_eq!(run(commands[1].0, 90), commands[1].1, "{name}, afterwards");
            session::close(Some("typed"));
        }
        eprintln!("  typed line by line");
    }

    /// Other settings: a path without `.exe`, one that takes a single command, and the
    /// simplest one for cmd.
    fn check_programs(shell: &Shell) {
        let run = |terminal: Terminal, command: &str| shell.run_with(terminal, shell.name, command, 90);
        let bash = Terminal {
            shell: r"C:\Program Files\Git\bin\bash".into(),
            parameters: "--norc --noprofile --noediting -i".into(),
            ..preset("bash-file").unwrap()
        };
        let command = "printf '%s|' 'a \"b\" \\\\ \\\"' \"$((1+1)) \\\\\" '中文' # it's\n\
                       cat; pwd -W; exit 5";
        let out = run(bash, command);
        assert!(out.contains("a \"b\" \\\\ \\\"|2 \\|中文|"), "{out}");
        assert!(out.contains("work space é") && out.ends_with("[exit 5]"), "{out}");

        // One that is no shell, but runs what it reads.
        let node = Terminal { shell: "node".into(), prefix: "const b = 1".into(), ..Default::default() };
        let out = run(node, "const a = '中文'\nconsole.log(`${a} ${b + 1}`)\nprocess.exit(5)");
        assert_eq!(out, "中文 2\n[exit 5]");

        let simple = Terminal {
            shell: "cmd".into(),
            parameters: "/Q".into(),
            postfix: "@echo off\necho $(RNG)".into(),
            terminator: "$(RNG)".into(),
            ..Default::default()
        };
        assert_eq!(run(simple.clone(), "set x=5"), "[new shell]\n[no output]");
        let out = run(simple.clone(), "echo [%x%]");
        assert_eq!(out, "[5]");

        // Without `/Q`, cmd shows the lines it reads, so one that does nothing will do.
        let shows = Terminal {
            parameters: String::new(),
            postfix: "@echo on\nrem $(RNG)".into(),
            ..simple
        };
        let out = run(shows.clone(), "set x=5");
        assert!(out.starts_with("[new shell]\nset x=5\n") && out.ends_with(">rem"), "{out}");
        let out = run(shows, "echo [%x%]");
        assert!(out.starts_with("echo [%x%]\n[5]\n") && out.ends_with(">rem"), "{out}");

        let standard = standard();
        let there = Terminal { prefix: format!("cd \"$(CHATDIR)\"\n{}", standard.prefix), ..standard };
        assert_eq!(run(there.clone(), "cd C:\\"), "[new shell]\n\nExit code: 0");
        let out = run(there, "(Get-Item $PWD.Path).Name; exit 5");
        assert!(["WORKSP~1", "work space é"].iter().any(|name| out.starts_with(name)), "{out}");
        assert!(out.ends_with("\n[exit 5]"), "{out}");
        eprintln!("  a path, node, the simplest cmd");
    }

    /// The process that started the shell, and that ends it: ssh-bridge.
    fn bridge_of(shell: &Shell, thread: &str) -> u32 {
        let out = shell.run_in(
            thread,
            "\"bridge=$((Get-CimInstance Win32_Process -Filter \"ProcessId=$PID\").ParentProcessId)\"",
            90,
        );
        number(&out, "bridge=")
    }

    fn number(out: &str, name: &str) -> u32 {
        let id = out.split(name).nth(1).and_then(|s| s.lines().next()?.trim().parse().ok());
        id.unwrap_or_else(|| panic!("no {name} in {out}"))
    }

    fn runs(id: u32) -> bool {
        let list = std::process::Command::new("tasklist")
            .args(["/nh", "/fi", &format!("PID eq {id}")])
            .output()
            .expect("tasklist");
        String::from_utf8_lossy(&list.stdout).contains(&format!(" {id} "))
    }

    fn ends(id: u32) -> bool {
        (0..50).any(|_| {
            std::thread::sleep(Duration::from_millis(100));
            !runs(id)
        })
    }

    /// One ssh-bridge for all conversations, as long as any of them has a permission.
    fn check_bridge(shell: &Shell) {
        let (this, other) = (shell.name, "another conversation");
        let first = bridge_of(shell, this);
        assert_eq!(bridge_of(shell, other), first, "a second one");
        assert_eq!(bridge_of(shell, this), first);

        // Stop ends the command, not the permission.
        session::cancel(this);
        proc::kill_thread(this);
        assert_eq!(bridge_of(shell, this), first, "Stop ended the ssh-bridge");

        // Closing ends what runs, and leaves the other conversation alone.
        let (alive, late) = (shell.ws().join("alive2.txt"), shell.ws().join("late2.txt"));
        let out = shell.run("Set-Content alive2.txt x; Start-Sleep 6; Set-Content late2.txt x", 0);
        assert!(out.contains("Still running"), "{out}");
        assert!(wait_for(&alive, 60), "the command does not run in the background");
        let kept = number(&shell.run_in(other, "\"shell=$PID\"", 90), "shell=");
        session::close(Some(this));
        assert!(!wait_for(&late, 9), "the command outlived the shell");
        assert!(runs(first) && runs(kept), "the other conversation lost its shell");
        assert_eq!(bridge_of(shell, this), first);

        // It goes with the last shell, whether that is at a command or not.
        session::close(Some(this));
        session::close(Some(other));
        assert!(ends(kept) && ends(first), "still there");
        let second = bridge_of(shell, this);
        assert_ne!(second, first);

        // Ended from outside, it takes the shells along and is asked for again.
        let id = number(&shell.run("\"shell=$PID\"", 90), "shell=");
        shell.run_in(other, &format!("Stop-Process -Force -Id {second}"), 90);
        assert!(ends(second) && ends(id), "a shell outlived the ssh-bridge");
        let third = bridge_of(shell, this);
        session::close_all();
        assert!(ends(third), "the ssh-bridge is still there");
        eprintln!("  one ssh-bridge for all");
    }

    /// What Jan already may do itself needs no question and no ssh-bridge. Whether that
    /// is what TrustedInstaller may do.
    fn has_all_rights() -> bool {
        let out = std::process::Command::new("whoami").args(["/groups", "/fo", "csv", "/nh"]).output();
        let groups = String::from_utf8_lossy(&out.unwrap().stdout).into_owned();
        let trusted = groups.contains(TRUSTED_INSTALLER);
        let administrator = trusted || groups.contains(INTEGRITY_HIGH);
        eprintln!("rights of its own: administrator {administrator}, TrustedInstaller {trusted}");
        assert_eq!(ShellMode::Administrator.elevation().is_none(), administrator, "{groups}");
        assert_eq!(ShellMode::TrustedInstaller.elevation().is_none(), trusted, "{groups}");
        assert_eq!(ShellMode::Unrestricted.elevation(), None);
        trusted
    }
}
