// What the settings page suggests for a case. A preset only fills in the form, and nothing else
// in this server knows of any system or shell. Those for Windows are the ones of
// Settings > Shell in Jan, with what it takes to reach such a computer over SSH.
import shells from "../../../../src-tauri/plugins/tauri-plugin-agent-tools/shell-presets.json" with { type: "json" };

const FOLDER = "JanAbliterated";
const BRIDGE = "ssh-bridge-$(BRIDGEHASH)";

const windows = {
  connection: "bridge",
  bridgeFiles: "ssh-bridge-windows.exe",
  bridgeFolder: `$(HOME)\\AppData\\Local\\${FOLDER}\\${BRIDGE}`,
  // Nobody knows which shell the server starts this with. All of them take one of these, in the folder of the user.
  bridgeStart: [`AppData\\\\Local\\\\${FOLDER}\\\\${BRIDGE}\\\\$(BRIDGEFILE)`, "", `./AppData/Local/${FOLDER}/${BRIDGE}/$(BRIDGEFILE)`],
  terminalStart: "$(PROGRAM) $(PARAMETERS)",
  environmentStart: "cmd /c echo %$(NAME)%",
  separator: "\\",
  wholePaths: "?:* \\* /*",
  sftpPath: "/$(PATH)",
  chatFolder: `$(HOME)\\AppData\\Roaming\\${FOLDER}\\ssh-workspace\\threads\\$(CHATID)`,
  // The OpenSSH of Windows 10 1809 cannot find it. There are no spaces in there, so it is a command in every shell.
  sftpStart: ["\\", "/"].flatMap((slash) => ["Windows/System32/OpenSSH", "Progra~1/OpenSSH", "Progra~1/OpenSSH-Win64", "Progra~1/OpenSSH-Win32"].map((folder) => `C:/${folder}/sftp-server.exe`.replace(/\//g, slash))),
};

const TERMINATOR = "JANCMDSTREAMTERMINATOR$(RNG)JANCMDSTREAMTERMINATOR";
/** For Linux, macOS and the like: works in every POSIX shell, so in the login shell, too. */
const unix = {
  shell: "$(SHELL)",
  parameters: "",
  // Ctrl+C ends the command, or with several lines this one, and not the shell.
  initialize: ["trap 'JAN_STOPPED=130; break 999 2>/dev/null' INT"],
  lineEnd: "lf",
  postfix: ["{", "  JAN_EXIT=$?", "  set +xv", "  JAN_EXIT=${JAN_STOPPED:-$JAN_EXIT}", "  JAN_STOPPED=", "} 2>/dev/null", "echo", 'echo "Exit code: $JAN_EXIT"', `echo ${TERMINATOR}`],
  terminator: TERMINATOR,
  breakEvent: "ctrl-c",
  breakKeys: [],
  interrupt: [],
  instructions: "Commands run in the login shell of the account: write the syntax of a POSIX shell.",
  connection: "bridge",
  bridgeFolder: `$(HOME)/.local/share/${FOLDER}/${BRIDGE}`,
  bridgeStart: 'exec "$(BRIDGEFOLDER)/$(BRIDGEFILE)"',
  // The shell itself is not at the terminal, so it does not prompt.
  terminalStart: [
    "exec sh -c '",
    'cd "$(CHATDIR)"',
    "stty -echo -onlcr -icanon icrnl min 1 time 0 2>/dev/null",
    "exec 2>/dev/null",
    "trap : INT",
    '{ trap "" INT; exec sh -c "echo \\$\\$; exec cat"; } | {',
    "  trap : INT",
    "  read cat",
    "  $(PROGRAM) $(PARAMETERS) 2>&1",
    "  code=$?",
    "  kill $cat",
    "  exit $code",
    "}'",
  ],
  relayStart: [
    "exec sh -c '",
    'd="${TMPDIR:-/tmp}/jan-$(RNG)"',
    "umask 077",
    'mkdir "$d" && mkfifo "$d/in" "$d/out" || exit 1',
    'printf "\\001ready\\n" >&2',
    '{ cat "$d/out"; } &',
    'exec 3> "$d/in"',
    'printf "\\001connected\\n" >&2',
    "cat >&3",
    "exec 3>&-",
    "wait",
    'rm -rf "$d"\'',
  ],
  channelStart: [
    "exec sh -c '",
    'd="${TMPDIR:-/tmp}/jan-$(RNG)"',
    "command -v $(PROGRAM) > /dev/null || exit 127",
    'cd "$(CHATDIR)"',
    'exec $(PROGRAM) $(PARAMETERS) 9<&0 < "$d/in" 3<&0 > "$d/out" 2>&1\'',
  ],
  environmentStart: "exec sh -c 'printf %s \"$$(NAME)\" | tr \"\\n\" \" \"'",
  separator: "/",
  wholePaths: "/*",
  sftpPath: "$(PATH)",
  chatFolder: `$(HOME)/.local/share/${FOLDER}/ssh-workspace/threads/$(CHATID)`,
  sftpStart: "",
};

/** Each has the ssh-bridge for one processor. For another one, the user enters its name. */
const systems = [
  ["unix", "Linux", "ssh-bridge-linux-x86_64"],
  ["macos", "macOS", "ssh-bridge-darwin-aarch64"],
];

export const presets = [
  ...shells.map((shell) => ({ ...windows, ...shell })),
  ...[].concat(
    ...systems.map(([id, name, bridgeFiles]) => [
      { id, name, ...unix, bridgeFiles, instructions: `${unix.instructions} If a command is stopped, only the part that runs is. What comes after it still runs, also on the same line.`, writeToFile: false, commandExt: "", prefix: [] },
      // In a loop, for the shells in which the trap can end nothing but that. Not all of them see the loop from within a file.
      { id: `${id}-file`, name: `${name} with command file`, ...unix, bridgeFiles, writeToFile: true, commandExt: ".sh", prefix: ['for JAN_ONCE in 1; do eval "$(cat "$(COMMANDFILE)$(COMMANDEXT)")"; done </dev/null'] },
    ]),
  ),
];

/** What there is as long as the user has set nothing: `[name, preset]`, tried in this order. */
export const FIRST = [
  ["Windows", "powershell-file"],
  ["Linux", "unix-file"],
];
