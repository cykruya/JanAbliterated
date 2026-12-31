//! How the shell of a chat is started and talked to, as the user has set it in
//! Settings > Shell.
//!
//! This is all Jan knows about a shell. It writes [`Terminal::initialize`] to a new one,
//! and then, for every command, [`Terminal::prefix`], the command and
//! [`Terminal::postfix`]. What the shell prints until it comes to
//! [`Terminal::terminator`] is the output. The presets in `shell-presets.json` only
//! fill in the form: none of them, and no program, is treated in any way of its own.
//!
//! Every field may contain [macros](crate::macros), where environment variables count, too.
//! One that does not exist is empty.

use std::path::Path;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use super::breaking::{keys, Break, BreakEvent};
use super::proc::{self, ShellConfig};
use crate::macros::{fill, mentions};
use crate::notes::note;

/// The form in Settings > Shell.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Terminal {
    /// A program: its name, if it is in a folder of `PATH`, or its full path.
    pub shell: String,
    /// The rest of its command line, which it gets as it is.
    pub parameters: String,
    /// What the shell reads once, before anything else. This and the next two may have
    /// several lines, and make up lines of their own.
    pub initialize: String,
    /// Whether a command goes into a file, [`COMMANDFILE`] with [`COMMANDEXT`], instead of
    /// between the next two.
    pub write_to_file: bool,
    /// What the name of that file ends with, such as `.txt`.
    pub command_ext: String,
    /// How the lines end in all that the shell reads, there as well as in the files.
    pub line_end: LineEnd,
    /// What it reads before and after every command.
    pub prefix: String,
    pub postfix: String,
    /// Tells the end of the output. Without a terminator there is nothing to tell it but the end of
    /// the shell itself, so that every command gets one of its own.
    pub terminator: String,
    /// How a command is stopped.
    pub break_event: BreakEvent,
    /// For [`BreakEvent::Keys`]: which ones, see [`keys`].
    pub break_keys: String,
    /// What to write to the [`TERMINATERESPONSE`] when a command is stopped with Ctrl+C, for a
    /// shell that then asks something. May have several lines.
    pub interrupt: String,
    /// What the model is told about writing commands for this shell.
    pub instructions: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LineEnd {
    #[default]
    Lf,
    CrLf,
    Cr,
}

impl LineEnd {
    /// `text` with all its lines ending in this way, also the last one.
    pub(super) fn of(self, text: &str) -> String {
        let end = match self {
            LineEnd::Lf => "\n",
            LineEnd::CrLf => "\r\n",
            LineEnd::Cr => "\r",
        };
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        let lines = text.strip_suffix('\n').unwrap_or(&text);
        if text.is_empty() {
            return text;
        }
        lines.split('\n').flat_map(|line| [line, end]).collect()
    }
}

/// One of the shells the settings suggest.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preset {
    pub id: String,
    pub name: String,
    shell: String,
    parameters: String,
    initialize: Vec<String>,
    write_to_file: bool,
    command_ext: String,
    line_end: LineEnd,
    prefix: Vec<String>,
    postfix: Vec<String>,
    terminator: String,
    break_event: BreakEvent,
    break_keys: Vec<String>,
    interrupt: Vec<String>,
    instructions: String,
}

impl Preset {
    pub fn terminal(&self) -> Terminal {
        Terminal {
            shell: self.shell.clone(),
            parameters: self.parameters.clone(),
            initialize: self.initialize.join("\n"),
            write_to_file: self.write_to_file,
            command_ext: self.command_ext.clone(),
            line_end: self.line_end,
            prefix: self.prefix.join("\n"),
            postfix: self.postfix.join("\n"),
            terminator: self.terminator.clone(),
            break_event: self.break_event,
            break_keys: self.break_keys.join("\n"),
            interrupt: self.interrupt.join("\n"),
            instructions: self.instructions.clone(),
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
/// The file with the command and nothing else, but for what its name ends with, if
/// [`Terminal::write_to_file`] says that there is one.
pub const COMMANDFILE: &str = "COMMANDFILE";
/// What its name ends with: [`Terminal::command_ext`].
pub const COMMANDEXT: &str = "COMMANDEXT";
/// In what the shell reads: a file with the response to what the shell asks after Ctrl+C, such
/// as whether to terminate a batch file. [`Terminal::interrupt`] is written to it then. Until
/// that, it is empty, so what reads it finds nothing. (`NUL` is out of reach inside the
/// AppContainer.)
pub const TERMINATERESPONSE: &str = "TERMINATERESPONSE";

/// `text` with the macros replaced by what `value` has for them, given in capitals, or
/// by the environment variable of that name.
fn expand(text: &str, value: &dyn Fn(&str) -> Option<String>) -> String {
    let variable = |name: &str| std::env::var(name).unwrap_or_default();
    fill(text, |name| Some(value(&name.to_ascii_uppercase()).unwrap_or_else(|| variable(name))))
}

/// Digits only: they go through every shell and code page as they are.
pub(super) fn random_number() -> String {
    use std::hash::{BuildHasher, Hasher, RandomState};
    let word = || RandomState::new().build_hasher().finish();
    format!("{:020}{:020}", word(), word())
}

/// In ASCII if Windows has a name of that kind for it, as not every shell reads the others.
fn chat_dir(chat: &Path) -> String {
    let path = proc::ascii_path(&proc::without_verbatim_prefix(chat));
    let path = path.to_string_lossy();
    format!("{}{}", path.trim_end_matches(std::path::MAIN_SEPARATOR), std::path::MAIN_SEPARATOR)
}

/// The names of the files a command may have, in the folder for temporary ones.
pub(super) fn command_file(number: &str) -> String {
    format!("jan-{number}")
}
pub(super) fn response_file(number: &str) -> String {
    format!("jan-{number}-response")
}

/// Where such a file is. In ASCII if Windows has a name of that kind for the folder, since
/// not every shell can read all characters.
fn file_path(folder: &Path, file: &str) -> String {
    let folder = proc::without_verbatim_prefix(folder);
    proc::ascii_path(&folder).join(file).to_string_lossy().into_owned()
}

impl Terminal {
    /// Whether the shell stays for the next command.
    pub fn stays(&self) -> bool {
        !self.frame(Path::new(""), Path::new(""), "0").terminator.is_empty()
    }

    pub(super) fn wants_response(&self) -> bool {
        [&self.initialize, &self.prefix, &self.postfix].iter().any(|text| mentions(text, TERMINATERESPONSE))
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
        let program = proc::find_program(&shell)?;
        Ok(ShellConfig::new(program, &expand(&self.parameters, &value)))
    }

    /// What to do to stop a command. The error is about the first line that is no key event.
    pub(crate) fn breaking(&self) -> Result<Break, String> {
        Ok(match self.break_event {
            BreakEvent::CtrlC => Break::CtrlC,
            BreakEvent::CtrlBreak => Break::CtrlBreak,
            BreakEvent::Keys => {
                let text = expand(&self.break_keys, &|_| None);
                let no_key = |line| format!("its Break event has a line that is no key event: {line}");
                Break::Keys(keys(&text).map_err(no_key)?)
            }
        })
    }

    /// The form for the command with this number, whose files are in `folder`.
    pub(super) fn frame(&self, chat: &Path, folder: &Path, number: &str) -> Terminal {
        self.expand(&|name| match name {
            RNG => Some(number.to_string()),
            CHATDIR => Some(chat_dir(chat)),
            COMMANDFILE => Some(file_path(folder, &command_file(number))),
            COMMANDEXT => Some(self.command_ext.clone()),
            TERMINATERESPONSE => Some(file_path(folder, &response_file(number))),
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
            break_keys: expand(&self.break_keys, value),
            interrupt: expand(&self.interrupt, value),
            instructions: expand(&self.instructions, value),
            ..self.clone()
        }
    }

    /// The form as it looks with every macro replaced, and those that are Jan's own with
    /// an example of their value. For the settings.
    pub fn evaluated(&self, chat: &Path, folder: &Path) -> (Terminal, Vec<(&'static str, String)>) {
        // Shorter than the real ones, but of the same kind.
        let number = &random_number()[..20];
        let macros = vec![
            (RNG, number.to_string()),
            (CHATDIR, chat_dir(chat)),
            (PIPE, "1234".to_string()),
            (COMMANDFILE, file_path(folder, &command_file(number))),
            (COMMANDEXT, self.command_ext.clone()),
            (TERMINATERESPONSE, file_path(folder, &response_file(number))),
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
        let command = command.filter(|_| !self.write_to_file);
        let parts = [initialize, Some(&*self.prefix), command, Some(&*self.postfix)];
        parts.into_iter().flatten().map(|part| self.line_end.of(part)).collect()
    }

    /// What to tell the model about writing commands for it.
    pub fn note(&self) -> Option<String> {
        let instructions = expand(&self.instructions, &|_| None);
        let anew = if self.stays() { String::new() } else { note("shellAnew", &[]) };
        let parts = [instructions.trim(), &*anew];
        let parts: Vec<&str> = parts.into_iter().filter(|part| !part.is_empty()).collect();
        (!parts.is_empty()).then(|| parts.join(" "))
    }
}

/// One of the two presets for bash as it is on Unix, for the tests.
#[cfg(all(test, unix))]
pub(crate) fn unix_preset(id: &str, shell: &str) -> Terminal {
    let parameters = "--norc --noprofile --noediting -i".into();
    // There is no console here that could take a key.
    let break_event = BreakEvent::CtrlC;
    Terminal { shell: shell.into(), parameters, break_event, ..preset(id).expect("there") }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::macros::macros;

    fn show(text: &str) -> String {
        std::env::set_var("JAN_TEST_MACRO", "from the environment");
        expand(text, &|name| (name == RNG).then(|| "123".to_string()))
    }

    /// As in Visual Studio 2019, so also those of the environment.
    #[test]
    fn macros_are_replaced_as_visual_studio_does() {
        assert_eq!(show("echo $(RNG)$(rng) $(Rng)"), "echo 123123 123");
        assert_eq!(show("[$(NoSuchMacro)]"), "[]");
        assert_eq!(show("$(JAN_TEST_MACRO)"), "from the environment");
        assert_eq!(show("$(ProgramFiles(x86))\\x"), show("$(ProgramFiles(X86))\\x"));
    }

    #[test]
    fn the_command_is_never_expanded() {
        let terminal = Terminal { prefix: "<$(RNG)\r\n".into(), postfix: ">".into(), ..Default::default() };
        let frame = terminal.frame(Path::new("/chat"), Path::new("/temp"), "7");
        assert_eq!(frame.text(false, Some("$(RNG)\n$(date)")), "<7\n$(RNG)\n$(date)\n>\n");
        assert_eq!(frame.text(false, None), "<7\n>\n");
        assert_eq!(Terminal::default().text(false, Some("x")), "x\n");
    }

    #[test]
    fn only_a_new_shell_is_initialized() {
        let text = |text: &str| text.to_string();
        let terminal =
            Terminal { initialize: text("a\nb $(RNG)"), prefix: text("c"), postfix: text("d"), ..Default::default() };
        let frame = terminal.frame(Path::new("/chat"), Path::new("/temp"), "7");
        assert_eq!(frame.text(true, Some("x")), "a\nb 7\nc\nx\nd\n");
        assert_eq!(frame.text(false, Some("x")), "c\nx\nd\n");
    }

    #[test]
    fn all_lines_end_as_the_user_has_set() {
        let of = |line_end: LineEnd| line_end.of("a\r\nb\rc\n\nd");
        assert_eq!(of(LineEnd::Lf), "a\nb\nc\n\nd\n");
        assert_eq!(of(LineEnd::CrLf), "a\r\nb\r\nc\r\n\r\nd\r\n");
        assert_eq!(of(LineEnd::Cr), "a\rb\rc\r\rd\r");
        assert_eq!([LineEnd::CrLf.of(""), LineEnd::CrLf.of("a\n")], ["", "a\r\n"]);
        let terminal = Terminal {
            line_end: LineEnd::CrLf,
            initialize: "i".into(),
            prefix: "a\nb".into(),
            postfix: "c\n".into(),
            ..Default::default()
        };
        assert_eq!(terminal.text(true, Some("x\ny")), "i\r\na\r\nb\r\nx\r\ny\r\nc\r\n");
    }

    #[test]
    fn a_command_in_a_file_is_not_sent() {
        let terminal = Terminal {
            write_to_file: true,
            command_ext: ".sh".into(),
            prefix: "run $(CommandFile)$(CommandExt)".into(),
            ..Default::default()
        };
        let frame = terminal.frame(Path::new("/chat"), Path::new("/temp"), "7");
        let file = Path::new("/temp").join("jan-7");
        assert_eq!(frame.text(false, Some("x")), format!("run {}.sh\n", file.display()));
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
    fn the_user_chooses_how_to_stop_a_command() {
        let form = |break_event, keys: &str| Terminal { break_event, break_keys: keys.into(), ..Default::default() };
        let of = |event, keys| form(event, keys).breaking();
        // Those of another choice stay in the form.
        assert_eq!(of(BreakEvent::CtrlC, "no key"), Ok(Break::CtrlC));
        assert_eq!(of(BreakEvent::CtrlBreak, ""), Ok(Break::CtrlBreak));
        let Break::Keys(keys) = of(BreakEvent::Keys, "bKeyDown=1$(NOTHING) UnicodeChar=3").unwrap() else { panic!() };
        assert_eq!((keys.len(), keys[0].unicode_char), (1, 3));
        assert!(of(BreakEvent::Keys, "Ctrl+C").unwrap_err().ends_with(": Ctrl+C"));
        let saved: Terminal = serde_json::from_str(r#"{"breakEvent":"ctrl-break"}"#).unwrap();
        assert_eq!(saved.break_event, BreakEvent::CtrlBreak);
    }

    #[test]
    fn the_settings_show_what_comes_out() {
        let (values, macros) = preset("cmd-file").unwrap().evaluated(Path::new("/chats/1"), Path::new("/temp"));
        let of = |name| &macros.iter().find(|(own, _)| *own == name).unwrap().1;
        assert!(values.terminator.contains(&**of(RNG)), "{values:?}");
        for file in [format!("{}.cmd", of(COMMANDFILE)), of(TERMINATERESPONSE).to_string()] {
            assert!(values.prefix.contains(&format!("\"{file}\"")), "{values:?}");
        }
        assert!(!format!("{values:?}").contains("$("), "{values:?}");
    }

    #[test]
    fn every_preset_can_be_told_apart_and_stays_open() {
        let mut ids: Vec<&str> = presets().iter().map(|p| &*p.id).collect();
        ids.dedup();
        assert_eq!(ids.len(), presets().len());
        for preset in presets() {
            let terminal = preset.terminal();
            assert!(terminal.stays() && mentions(&terminal.terminator, RNG), "{}", preset.name);
            assert!(terminal.postfix.contains(&terminal.terminator), "{}", preset.name);
            // Nothing to be mistaken for a macro by accident.
            let Terminal { parameters, initialize, prefix, postfix, break_keys, interrupt, .. } = &terminal;
            assert!(interrupt.is_empty() || terminal.wants_response(), "{}", preset.name);
            assert_eq!(terminal.write_to_file, mentions(prefix, COMMANDFILE), "{}", preset.name);
            assert_eq!(terminal.break_event == BreakEvent::Keys, !break_keys.is_empty(), "{}", preset.name);
            assert!(terminal.breaking().is_ok(), "{}", preset.name);
            assert!(terminal.instructions.starts_with("Commands "), "{}", preset.name);
            // Two for each shell: what is typed, and what is in a file.
            let (id, name) = (preset.id.trim_end_matches("-file"), &preset.name);
            assert_eq!(terminal.write_to_file, id != preset.id, "{name}");
            assert_eq!(terminal.write_to_file, name.ends_with(" with command file"), "{name}");
            assert!(super::preset(id).is_some(), "{name}");
            for (_, _, name) in [parameters, initialize, prefix, postfix, break_keys, interrupt]
                .into_iter()
                .flat_map(|text| macros(text))
            {
                let known = [RNG, CHATDIR, PIPE, COMMANDFILE, COMMANDEXT, TERMINATERESPONSE, "ProgramFiles"];
                assert!(known.contains(&name), "{}: $({name})", preset.name);
            }
        }
    }

    #[test]
    fn the_model_is_told_what_the_user_has_written() {
        let form = |instructions: &str, terminator: &str| Terminal {
            shell: "x".into(),
            instructions: instructions.into(),
            terminator: terminator.into(),
            ..Default::default()
        };
        assert_eq!(form("", "end").note(), None);
        assert_eq!(form(" Write Nu. ", "end").note().unwrap(), "Write Nu.");
        let once = form("Write Nu.", "").note().unwrap();
        assert!(once.starts_with("Write Nu. A shell takes one command"), "{once}");
    }
}
