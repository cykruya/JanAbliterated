//! How the shell of a chat is started and talked to, as the user has set it in
//! Settings > Shell.
//!
//! This is all Jan knows about a shell. It writes [`Terminal::initialize`] to a new one,
//! and then, for every command, [`Terminal::prefix`], the command and
//! [`Terminal::postfix`]. What the shell prints until it comes to
//! [`Terminal::terminator`] is the output. The presets in `shell-presets.json` only
//! fill in the form: none of them is treated in any way of its own.
//!
//! Every field may contain macros, which work as those of Visual Studio 2019 do:
//! `$(Name)`, in upper or lower case, where environment variables count, too. One
//! that does not exist is empty. Anything else in brackets, such as `$(cat x)`, is no
//! macro and stays as it is, and `%24(` stands for a `$(` that is not to be one.

use std::path::Path;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use super::proc::{self, ShellConfig, ShellKind};

/// The form in Settings > Shell.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Terminal {
    /// A program: its name, if Windows finds it by that, or its full path.
    pub shell: String,
    /// The rest of its command line, which it gets as it is.
    pub parameters: String,
    /// What the shell reads once, before anything else. This and the next two may have
    /// several lines, and make up lines of their own.
    pub initialize: String,
    /// What it reads before and after every command.
    pub prefix: String,
    pub postfix: String,
    /// Tells the end of the output. Without a terminator there is nothing to tell it but the end of
    /// the shell itself, so that every command gets one of its own.
    pub terminator: String,
    /// What to write to the [`EMPTYFILE`] when a command is stopped with Ctrl+C, for a
    /// shell that then asks something. May have several lines.
    pub interrupt: String,
}

/// One of the shells the settings suggest.
#[derive(Debug, Clone, Deserialize)]
pub struct Preset {
    pub id: String,
    pub name: String,
    shell: String,
    parameters: String,
    initialize: Vec<String>,
    prefix: Vec<String>,
    postfix: Vec<String>,
    terminator: String,
    interrupt: Vec<String>,
}

impl Preset {
    pub fn terminal(&self) -> Terminal {
        Terminal {
            shell: self.shell.clone(),
            parameters: self.parameters.clone(),
            initialize: self.initialize.join("\n"),
            prefix: self.prefix.join("\n"),
            postfix: self.postfix.join("\n"),
            terminator: self.terminator.clone(),
            interrupt: self.interrupt.join("\n"),
        }
    }
}

/// What the settings suggest. They read the file themselves; this is for the tests.
pub fn presets() -> &'static [Preset] {
    static PRESETS: OnceLock<Vec<Preset>> = OnceLock::new();
    PRESETS.get_or_init(|| {
        serde_json::from_str(include_str!("../../shell-presets.json")).expect("valid presets")
    })
}

pub fn preset(id: &str) -> Option<Terminal> {
    presets().iter().find(|preset| preset.id == id).map(Preset::terminal)
}

/// A random number: another one for each command. In `shell` and `parameters`, which
/// must not change from command to command, always the same.
pub const RNG: &str = "RNG";
/// The folder of the chat, which the shell starts in, and which is all it may change
/// inside the AppContainer. Ends in a backslash, like the folders of Visual Studio.
pub const CHATDIR: &str = "CHATDIR";
/// In `parameters`: a handle, open for reading. The shell then gets its commands
/// there, and has nothing to read on its standard input. So nothing it starts can take
/// away the commands to come.
pub const PIPE: &str = "PIPE";
/// In `prefix` or `postfix`: a batch file with the command and nothing else, which is
/// then not written in between.
pub const BATCHFILE: &str = "BATCHFILE";
/// In what the shell reads: an empty file, for what must find nothing to read. `NUL` is
/// out of reach inside the AppContainer. On Ctrl+C, [`Terminal::interrupt`] is written to it.
pub const EMPTYFILE: &str = "EMPTYFILE";

/// Holds the folder of the last two for the shell. In their paths, it stands for that
/// folder: cmd reads what it is told in a code page that may lack its characters.
pub(super) const FOLDER_VAR: &str = "JAN_FOLDER";

/// What `text` has as `$(name)`, with the place where that begins and ends.
fn macros(text: &str) -> impl Iterator<Item = (usize, usize, &str)> {
    let mut from = 0;
    std::iter::from_fn(move || loop {
        let start = from + text[from..].find("$(")?;
        let name = start + 2;
        let is_name = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
        let mut end = name + text[name..].find(|c| !is_name(c)).unwrap_or(text.len() - name);
        from = name;
        if end == name || text.as_bytes()[name].is_ascii_digit() {
            continue;
        }
        // The one name with brackets: `ProgramFiles(x86)`.
        if text[end..].to_ascii_lowercase().starts_with("(x86)") {
            end += "(x86)".len();
        }
        if text[end..].starts_with(')') {
            from = end + 1;
            return Some((start, from, &text[name..end]));
        }
    })
}

/// Whether `text` has this macro.
pub(super) fn mentions(text: &str, name: &str) -> bool {
    macros(text).any(|(_, _, found)| found.eq_ignore_ascii_case(name))
}

/// `text` with the macros replaced by what `value` has for them, given in capitals, or
/// by the environment variable of that name.
fn expand(text: &str, value: &dyn Fn(&str) -> Option<String>) -> String {
    let mut out = String::with_capacity(text.len());
    let plain = |text: &str| text.replace("%24(", "$(");
    let mut from = 0;
    for (start, end, name) in macros(text) {
        out.push_str(&plain(&text[from..start]));
        let variable = || std::env::var(name).unwrap_or_default();
        out.push_str(&value(&name.to_ascii_uppercase()).unwrap_or_else(variable));
        from = end;
    }
    out.push_str(&plain(&text[from..]));
    out
}

/// Digits only: they go through every shell and code page as they are.
pub(super) fn random_number() -> String {
    use std::hash::{BuildHasher, Hasher, RandomState};
    let word = || RandomState::new().build_hasher().finish();
    format!("{:020}{:020}", word(), word())
}

fn chat_dir(chat: &Path) -> String {
    let path = proc::without_verbatim_prefix(chat);
    let path = path.to_string_lossy();
    format!("{}{}", path.trim_end_matches(std::path::MAIN_SEPARATOR), std::path::MAIN_SEPARATOR)
}

/// Where the shell finds a file that Jan has put into its folder for temporary files.
fn file_path(file: &str) -> String {
    match cfg!(windows) {
        true => format!("%{FOLDER_VAR}%\\{file}"),
        false => format!("${FOLDER_VAR}/{file}"),
    }
}

pub(super) fn batch_file(number: &str) -> String {
    format!("jan-{number}.cmd")
}

pub(super) fn empty_file(number: &str) -> String {
    format!("jan-{number}.in")
}

impl Terminal {
    /// What it is until the user sets something else.
    pub fn standard() -> Terminal {
        if cfg!(windows) {
            return preset("powershell").expect("the first one");
        }
        let shell = proc::shell().program.to_string_lossy().into_owned();
        Terminal { shell, ..preset("bash").expect("there") }
    }

    /// Whether the shell stays for the next command.
    pub fn stays(&self) -> bool {
        !self.frame(Path::new(""), "0").terminator.is_empty()
    }

    /// Whether the command is in a file, instead of between `prefix` and `postfix`.
    pub(super) fn in_file(&self) -> bool {
        mentions(&self.prefix, BATCHFILE) || mentions(&self.postfix, BATCHFILE)
    }

    pub(super) fn wants_empty_file(&self) -> bool {
        [&self.initialize, &self.prefix, &self.postfix].iter().any(|text| mentions(text, EMPTYFILE))
    }

    /// The program of the shell and what it is started with, for a chat in this folder.
    /// `$(PIPE)` is up to whoever starts it, see [`proc::PIPE_MACRO`].
    pub fn program(&self, chat: &Path) -> Result<ShellConfig, String> {
        static NUMBER: OnceLock<String> = OnceLock::new();
        let value = |name: &str| match name {
            RNG => Some(NUMBER.get_or_init(random_number).clone()),
            CHATDIR => Some(chat_dir(chat)),
            PIPE => Some(proc::PIPE_MACRO.to_string()),
            _ => None,
        };
        let shell = expand(&self.shell, &value);
        if shell.trim().is_empty() {
            return Err("no program is set".to_string());
        }
        let shell = proc::named_shell(&shell)?;
        Ok(shell.with_command_line(expand(&self.parameters, &value).trim()))
    }

    /// The form for the command with this number.
    pub(super) fn frame(&self, chat: &Path, number: &str) -> Terminal {
        self.expand(&|name| match name {
            RNG => Some(number.to_string()),
            CHATDIR => Some(chat_dir(chat)),
            BATCHFILE => Some(file_path(&batch_file(number))),
            EMPTYFILE => Some(file_path(&empty_file(number))),
            _ => None,
        })
    }

    fn expand(&self, value: &dyn Fn(&str) -> Option<String>) -> Terminal {
        Terminal {
            shell: expand(&self.shell, value),
            parameters: expand(&self.parameters, value),
            initialize: expand(&self.initialize, value),
            prefix: expand(&self.prefix, value),
            postfix: expand(&self.postfix, value),
            terminator: expand(&self.terminator, value),
            interrupt: expand(&self.interrupt, value),
        }
    }

    /// The form as it looks with every macro replaced, and those that are Jan's own with
    /// an example of their value. For the settings.
    pub fn evaluated(&self, chat: &Path) -> (Terminal, Vec<(&'static str, String)>) {
        // Shorter than the real ones, but of the same kind.
        let number = &random_number()[..20];
        let macros = vec![
            (RNG, number.to_string()),
            (CHATDIR, chat_dir(chat)),
            (PIPE, "1234".to_string()),
            (BATCHFILE, file_path(&batch_file(number))),
            (EMPTYFILE, file_path(&empty_file(number))),
        ];
        let value = |name: &str| {
            macros.iter().find(|(own, _)| *own == name).map(|(_, value)| value.clone())
        };
        (self.expand(&value), macros)
    }

    /// What the shell reads for `command`: with it in between, unless that is in a file.
    /// A `new` shell reads `initialize` before that. Only meant for what [`Self::frame`]
    /// returns.
    pub(super) fn text(&self, new: bool, command: Option<&str>) -> String {
        let initialize = new.then_some(&*self.initialize);
        let parts = [initialize, Some(&*self.prefix), command, Some(&*self.postfix)];
        let mut text = String::new();
        for part in parts.into_iter().flatten().filter(|part| !part.is_empty()) {
            text.push_str(&part.replace("\r\n", "\n"));
            if !text.ends_with('\n') {
                text.push('\n');
            }
        }
        text
    }

    /// What to tell the model about writing commands for it.
    pub fn note(&self, program: &ShellConfig) -> Option<String> {
        let note = match program.kind {
            // Typed, not in a batch file.
            ShellKind::Cmd if !self.in_file() => Some(
                "Commands are typed into cmd.exe: write what one would type at the Command Prompt \
                 (e.g. `type`, `copy`, `set`, `%VAR%`, and `%i` in `for`), not bash/POSIX or \
                 PowerShell."
                    .to_string(),
            ),
            ShellKind::Other => Some(format!(
                "Commands go to the program `{}`, which the user has set as the shell: write what \
                 that program reads, not bash/POSIX, PowerShell or cmd.",
                program.program.display()
            )),
            _ => program.syntax_note().map(String::from),
        };
        let anew = "The shell is started anew for every command, so nothing carries over to the \
                    next one.";
        if self.stays() {
            return note;
        }
        Some(note.map_or(anew.to_string(), |note| format!("{note} {anew}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn show(text: &str) -> String {
        std::env::set_var("JAN_TEST_MACRO", "from the environment");
        expand(text, &|name| (name == RNG).then(|| "123".to_string()))
    }

    /// As in Visual Studio 2019.
    #[test]
    fn macros_are_replaced_as_visual_studio_does() {
        assert_eq!(show("echo $(RNG)$(rng) $(Rng)"), "echo 123123 123");
        assert_eq!(show("[$(NoSuchMacro)]"), "[]");
        assert_eq!(show("$(JAN_TEST_MACRO)"), "from the environment");
        assert_eq!(show("a %24(RNG) b"), "a $(RNG) b");
        assert_eq!(show("$(RNG"), "$(RNG");
        assert_eq!(show("$ (RNG) $RNG ( $( ) $() %24"), "$ (RNG) $RNG ( $( ) $() %24");
    }

    /// Shells use the same brackets.
    #[test]
    fn what_is_no_macro_stays() {
        for text in ["$(cat <<'x'", "$( RNG )", "$((1 + 2))", "$(2)", "$(Get-Date).Year()x$(a b)"] {
            let expected = text.replace("$(Get-Date)", "");
            assert_eq!(show(text), expected);
        }
        assert_eq!(show("$(cat <<'$(RNG)'\né中$(RNG)"), "$(cat <<'123'\né中123");
        assert_eq!(show("$(ProgramFiles(x86))\\x"), show("$(ProgramFiles(X86))\\x"));
        assert!(!show("$(ProgramFiles(x86))\\x").contains("x86"));
    }

    #[test]
    fn the_command_is_never_expanded() {
        let terminal = Terminal { prefix: "<$(RNG)\r\n".into(), postfix: ">".into(), ..Default::default() };
        let frame = terminal.frame(Path::new("/chat"), "7");
        assert_eq!(frame.text(false, Some("$(RNG)\n$(date)")), "<7\n$(RNG)\n$(date)\n>\n");
        assert_eq!(frame.text(false, None), "<7\n>\n");
        assert_eq!(Terminal::default().text(false, Some("x")), "x\n");
    }

    #[test]
    fn only_a_new_shell_is_initialized() {
        let text = |text: &str| text.to_string();
        let terminal =
            Terminal { initialize: text("a\nb $(RNG)"), prefix: text("c"), postfix: text("d"), ..Default::default() };
        let frame = terminal.frame(Path::new("/chat"), "7");
        assert_eq!(frame.text(true, Some("x")), "a\nb 7\nc\nx\nd\n");
        assert_eq!(frame.text(false, Some("x")), "c\nx\nd\n");
    }

    #[test]
    fn a_program_needs_a_name() {
        for shell in ["", " ", "$(NoSuchMacro)"] {
            let terminal = Terminal { shell: shell.into(), ..Default::default() };
            assert!(terminal.program(Path::new("/chat")).is_err(), "{shell:?}");
        }
    }

    #[test]
    fn the_folder_of_the_chat_ends_as_those_of_visual_studio_do() {
        let end = std::path::MAIN_SEPARATOR;
        assert_eq!(chat_dir(Path::new("/chats/1")), format!("/chats/1{end}"));
        assert_eq!(chat_dir(Path::new(&format!("/chats/1{end}"))), format!("/chats/1{end}"));
    }

    #[test]
    fn the_settings_show_what_comes_out() {
        let (values, macros) = preset("cmd").unwrap().evaluated(Path::new("/chats/1"));
        let of = |name| &macros.iter().find(|(own, _)| *own == name).unwrap().1;
        assert!(values.terminator.contains(&**of(RNG)), "{values:?}");
        assert!(values.postfix.contains(&**of(BATCHFILE)) && values.postfix.contains(&**of(EMPTYFILE)));
        assert!(!format!("{values:?}").contains("$("), "{values:?}");
    }

    #[test]
    fn every_preset_can_be_told_apart_and_stays_open() {
        let mut ids: Vec<&str> = presets().iter().map(|p| &*p.id).collect();
        assert_eq!(ids[0], "powershell", "the default");
        ids.dedup();
        assert_eq!(ids.len(), presets().len());
        for preset in presets() {
            let terminal = preset.terminal();
            assert!(terminal.stays() && mentions(&terminal.terminator, RNG), "{}", preset.name);
            assert!(terminal.postfix.contains(&terminal.terminator), "{}", preset.name);
            // Nothing to be mistaken for a macro by accident.
            let Terminal { parameters, initialize, prefix, postfix, interrupt, .. } = &terminal;
            assert!(interrupt.is_empty() || terminal.wants_empty_file(), "{}", preset.name);
            for (_, _, name) in [parameters, initialize, prefix, postfix, interrupt]
                .into_iter()
                .flat_map(|text| macros(text))
            {
                let known = [RNG, CHATDIR, PIPE, BATCHFILE, EMPTYFILE];
                assert!(known.contains(&name), "{}: $({name})", preset.name);
            }
        }
    }

    #[test]
    fn the_model_is_told_what_to_write() {
        let program = |name: &str| ShellConfig::new(name.into());
        let cmd = preset("cmd").unwrap();
        assert!(cmd.note(&program("cmd.exe")).unwrap().contains("`%%i`"));
        let typed = Terminal { postfix: "echo $(RNG)".into(), ..cmd };
        assert!(typed.note(&program("cmd.exe")).unwrap().contains("`%i`"));
        let other = typed.note(&program("nu.exe")).unwrap();
        assert!(other.contains("`nu.exe`") && !other.contains("anew"), "{other}");
        let once = Terminal { terminator: String::new(), ..typed };
        assert!(once.note(&program("nu.exe")).unwrap().ends_with("the next one."));
    }
}
