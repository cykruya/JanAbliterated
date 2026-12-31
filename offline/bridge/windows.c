/*
 * For Windows, from 2000 on: only what kernel32.dll and user32.dll had then, and no C
 * library, so the program is all there is. One of 32 bits runs everywhere.
 */

#define WIN32_LEAN_AND_MEAN
#define UNICODE
#include <windows.h>
#include <tlhelp32.h>

/** As long as Windows lets a command line and the value of a variable be. */
#define LONG 32768

/** Where Jan is. Nobody else writes to `channel_err`. */
static HANDLE channel_in, channel_out, channel_err;
static CRITICAL_SECTION writing;

/** The compiler makes calls of these by itself. */
#pragma function(memset, memcpy)
void *__cdecl memset(void *to, int value, size_t count) {
  volatile char *c = to;
  while (count--) *c++ = (char)value;
  return to;
}
void *__cdecl memcpy(void *to, const void *from, size_t count) {
  copy(to, from, (uint)count);
  return to;
}

static char *more(uint size) {
  char *all = HeapAlloc(GetProcessHeap(), 0, size);
  if (!all) ExitProcess(126);
  return all;
}

/* ------------------------------------------------------------- texts -- */

static WCHAR *wide(const char *text, WCHAR *to, int room) {
  if (!MultiByteToWideChar(CP_UTF8, 0, text, -1, to, room)) to[0] = 0;
  return to;
}

/** Puts `rest` at the end of `text`, which has room for `room` characters. */
static void append(WCHAR *text, uint room, const WCHAR *rest) {
  uint n = lstrlenW(text);
  while (*rest && n + 1 < room) text[n++] = *rest++;
  text[n] = 0;
}

static void append_number(WCHAR *text, uint room, DWORD number) {
  WCHAR digits[12];
  int at = COUNT(digits) - 1;
  digits[at] = 0;
  do digits[--at] = (WCHAR)('0' + number % 10);
  while (number /= 10);
  append(text, room, digits + at);
}

static int write_all(HANDLE file, const char *bytes, uint count) {
  DWORD n;
  while (count) {
    if (!WriteFile(file, bytes, count, &n, 0) || !n) return 0;
    bytes += n;
    count -= n;
  }
  return 1;
}
static void write_message(const char *bytes, uint count) {
  EnterCriticalSection(&writing);
  write_all(channel_out, bytes, count);
  LeaveCriticalSection(&writing);
}

/** OpenSSH has made its pipes for overlapped reading, and they may hang after some kilobytes if a program reads them in another way. */
static int read_all(char *to, uint count) {
  static HANDLE event;
  if (!event) event = CreateEventW(0, TRUE, FALSE, 0);
  while (count) {
    OVERLAPPED how;
    DWORD n = 0;
    memset(&how, 0, sizeof how);
    how.hEvent = event;
    if (!ReadFile(channel_in, to, count, &n, &how) && GetLastError() != ERROR_IO_PENDING) return 0;
    if (!GetOverlappedResult(channel_in, &how, &n, TRUE) || !n) return 0;
    to += n;
    count -= n;
  }
  return 1;
}

static const char *narrow(const WCHAR *text) {
  static char bytes[LONG * 3];
  if (!WideCharToMultiByte(CP_UTF8, 0, text, -1, bytes, sizeof bytes, 0, 0)) bytes[0] = 0;
  return bytes;
}

static void say_variable(uint number, const char *name) {
  static WCHAR named[1024], value[LONG];
  if (GetEnvironmentVariableW(wide(name, named, COUNT(named)), value, LONG) == 0) value[0] = 0;
  say_text(number, narrow(value));
}

/**
 * Not every shell can read all characters. Windows may have a short name without them for a
 * folder or file that is there, which this puts into `path`.
 */
static void in_ascii(WCHAR path[MAX_PATH]) {
  WCHAR ascii[MAX_PATH];
  int k;
  for (k = 0; path[k] && path[k] < 128; k++);
  if (!path[k] || !GetShortPathNameW(path, ascii, MAX_PATH)) return;
  for (k = 0; ascii[k] && ascii[k] < 128; k++);
  if (!ascii[k]) lstrcpyW(path, ascii);
}

static void say_short(uint number, const char *given) {
  static WCHAR path[MAX_PATH];
  in_ascii(wide(given, path, MAX_PATH));
  /* One that is longer stays as it is. */
  say_text(number, path[0] ? narrow(path) : given);
}

/** Says why `what` was not possible, as Windows has it. */
static void say_error(uint number, const WCHAR *what) {
  static WCHAR text[2048];
  WCHAR why[1024];
  DWORD error = GetLastError();
  uint i;
  text[0] = why[0] = 0;
  FormatMessageW(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, 0, error, 0, why, COUNT(why), 0);
  for (i = lstrlenW(why); i && (why[i - 1] == '\n' || why[i - 1] == '\r' || why[i - 1] == ' ');) why[--i] = 0;
  append(text, COUNT(text), what);
  append(text, COUNT(text), L": ");
  append(text, COUNT(text), why[0] ? why : L"error ");
  if (!why[0]) append_number(text, COUNT(text), error);
  say_wrong(number, "failed", narrow(text));
}

/* ------------------------------------------------------------- files -- */

/** The folder for them, once anybody has asked, and what is in there: each with a 0. */
static WCHAR folder[MAX_PATH];
static struct bytes files;

static WCHAR *path_of(const char *name) {
  static WCHAR path[MAX_PATH * 2];
  WCHAR last[MAX_PATH];
  path[0] = 0;
  append(path, COUNT(path), folder);
  append(path, COUNT(path), L"\\");
  append(path, COUNT(path), wide(name, last, COUNT(last)));
  return path;
}

static int has_folder(void) {
  DWORD number = GetCurrentProcessId();
  int i;
  for (i = 0; !folder[0] && i < 100; i++, number += GetTickCount() | 1) {
    WCHAR path[MAX_PATH];
    if (!GetTempPathW(MAX_PATH - 32, path)) return 0;
    append(path, MAX_PATH, L"jan-ssh-");
    append_number(path, MAX_PATH, number);
    if (!CreateDirectoryW(path, 0)) continue;
    in_ascii(path);
    lstrcpyW(folder, path);
  }
  return folder[0];
}

static void say_folder(uint number) {
  if (has_folder()) say_text(number, narrow(folder));
  else say_error(number, L"There is no folder for temporary files");
}

static void write_file(uint number, const char *name, struct part content) {
  HANDLE file;
  int is_there;
  if (!has_folder()) { say_error(number, L"There is no folder for temporary files"); return; }
  /* A program may be reading it. */
  file = CreateFileW(path_of(name), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0, OPEN_ALWAYS, 0, 0);
  if (file == INVALID_HANDLE_VALUE) { say_error(number, L"The file cannot be written"); return; }
  add(&files, name, length(name) + 1);
  is_there = write_all(file, content.bytes, content.length);
  if (is_there) say_ok(number);
  else say_error(number, L"The file cannot be written");
  CloseHandle(file);
}

static void delete_file(uint number, const char *name) {
  if (folder[0]) DeleteFileW(path_of(name));
  say_ok(number);
}

/* ---------------------------------------------------------- consoles -- */

/** Since Windows XP, a program can go to the console of another one. */
static BOOL(WINAPI *go_to_console_of)(DWORD);
/** Set once this has heard of a key itself, as everybody at the console does. */
static HANDLE heard;

/** Neither Ctrl+C nor Ctrl+Break is for this. */
static BOOL WINAPI ignore(DWORD event) {
  if (event != CTRL_C_EVENT && event != CTRL_BREAK_EVENT) return FALSE;
  SetEvent(heard);
  return TRUE;
}

/** What a program reads at this console, as if somebody had typed it: one key on each line, as the six numbers of a KEY_EVENT_RECORD. */
static int type_keys(const char *keys, uint count) {
  HANDLE keyboard = CreateFileW(L"CONIN$", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, 0, OPEN_EXISTING, 0, 0);
  int is_typed = keyboard != INVALID_HANDLE_VALUE;
  uint at = 0;
  while (is_typed && at < count) {
    DWORD number[6] = {0}, typed;
    INPUT_RECORD key;
    uint n = 0;
    for (; at < count && keys[at] != '\n'; at++) {
      char c = keys[at];
      if (c == ' ') n++;
      else if (c >= '0' && c <= '9' && n < COUNT(number)) number[n] = number[n] * 10 + (c - '0');
    }
    at++;
    memset(&key, 0, sizeof key);
    key.EventType = KEY_EVENT;
    key.Event.KeyEvent.bKeyDown = (BOOL)number[0];
    key.Event.KeyEvent.wRepeatCount = (WORD)number[1];
    key.Event.KeyEvent.wVirtualKeyCode = (WORD)number[2];
    key.Event.KeyEvent.wVirtualScanCode = (WORD)number[3];
    key.Event.KeyEvent.uChar.UnicodeChar = (WCHAR)number[4];
    key.Event.KeyEvent.dwControlKeyState = number[5];
    is_typed = WriteConsoleInputW(keyboard, &key, 1, &typed);
  }
  if (keyboard != INVALID_HANDLE_VALUE) CloseHandle(keyboard);
  return is_typed;
}

/** At the console this is at. */
static int press_here(const char *what, const char *keys, uint count) {
  if (is_same(what, "keys")) return type_keys(keys, count);
  ResetEvent(heard);
  /* Going to another console may have taken it away. */
  SetConsoleCtrlHandler(ignore, TRUE);
  /* Windows tells all programs there. */
  if (!GenerateConsoleCtrlEvent(is_same(what, "ctrl-c") ? CTRL_C_EVENT : CTRL_BREAK_EVENT, 0)) return 0;
  /* This one hears of it, too, and must not be elsewhere then. */
  WaitForSingleObject(heard, 1000);
  return 1;
}

/** Before Windows XP, only who is at the console already can do that: the one that has started the shell and waits for its end. It is asked here. */
static WCHAR *pipe_of(DWORD process) {
  static WCHAR name[64];
  lstrcpyW(name, L"\\\\.\\pipe\\ssh-bridge-");
  append_number(name, COUNT(name), process);
  return name;
}

static DWORD WINAPI press_when_asked(void *nothing) {
  static char asked[65536];
  HANDLE pipe = CreateNamedPipeW(pipe_of(GetCurrentProcessId()), PIPE_ACCESS_DUPLEX, PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT, 1, sizeof asked, sizeof asked, 0, 0);
  (void)nothing;
  while (pipe != INVALID_HANDLE_VALUE) {
    DWORD n = 0;
    uint word;
    char is_done = 0;
    if (!ConnectNamedPipe(pipe, 0) && GetLastError() != ERROR_PIPE_CONNECTED) break;
    if (ReadFile(pipe, asked, sizeof asked - 1, &n, 0)) {
      asked[n] = 0;
      word = length(asked);
      is_done = (char)press_here(asked, asked + word + 1, word < n ? n - word - 1 : 0);
      WriteFile(pipe, &is_done, 1, &n, 0);
      FlushFileBuffers(pipe);
    }
    DisconnectNamedPipe(pipe);
  }
  return 0;
}

static int ask_to_press(DWORD process, const char *what, struct part keys) {
  struct bytes asked = {0};
  char is_done = 0;
  DWORD n;
  HANDLE pipe;
  if (!WaitNamedPipeW(pipe_of(process), 2000)) return 0;
  pipe = CreateFileW(pipe_of(process), GENERIC_READ | GENERIC_WRITE, 0, 0, OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, 0);
  if (pipe == INVALID_HANDLE_VALUE) return 0;
  add(&asked, what, length(what) + 1);
  add(&asked, keys.bytes, keys.length);
  if (WriteFile(pipe, asked.all, asked.end, &n, 0)) ReadFile(pipe, &is_done, 1, &n, 0);
  CloseHandle(pipe);
  return is_done;
}

static void press(uint number, uint process, const char *what, struct part keys) {
  int is_done;
  if (!is_same(what, "ctrl-c") && !is_same(what, "ctrl-break") && !is_same(what, "keys")) { say_wrong(number, "unknown", what); return; }
  if (go_to_console_of) {
    FreeConsole();
    if (!go_to_console_of(process)) { say_error(number, L"There is no way to its console"); return; }
    is_done = press_here(what, keys.bytes, keys.length);
    if (!is_done) say_error(number, L"Its console does not take it");
    FreeConsole();
  } else {
    is_done = ask_to_press(process, what, keys);
    if (!is_done) say_error(number, L"There is no way to its console");
  }
  if (is_done) say_ok(number);
}

/* ------------------------------------------------------------ shells -- */

/** Where the program is, if it is anywhere: a path, or in one of the folders for programs. */
static WCHAR *find(const char *name) {
  static WCHAR all[LONG], given[MAX_PATH * 2], found[MAX_PATH * 2];
  WCHAR *begin = given, *c;
  int is_path = 0;
  wide(name, given, COUNT(given));
  while (*begin == '"' || *begin == ' ') begin++;
  for (c = begin; *c; c++) if (*c == '\\' || *c == '/') is_path = 1;
  while (c > begin && (c[-1] == '"' || c[-1] == ' ')) *--c = 0;
  if (!*begin) return 0;
  if (is_path) {
    DWORD what = GetFileAttributesW(begin);
    if (what == INVALID_FILE_ATTRIBUTES) what = GetFileAttributesW((append(begin, MAX_PATH, L".exe"), begin));
    return what == INVALID_FILE_ATTRIBUTES || what & FILE_ATTRIBUTE_DIRECTORY ? 0 : begin;
  }
  /* In the folders of PATH, in their order, and nowhere else. */
  GetEnvironmentVariableW(L"PATH", all, LONG);
  return SearchPathW(all, begin, L".exe", COUNT(found), found, &c) ? found : 0;
}

/**
 * Every process Windows starts from one of 32 bits looks for the programs of 64 bits among
 * those of 32, and has their folders in its environment. Not from here.
 */
static void leave_32_bits(void) {
  static const WCHAR *const names[][2] = {{L"ProgramFiles", L"ProgramW6432"}, {L"CommonProgramFiles", L"CommonProgramW6432"}, {L"PROCESSOR_ARCHITECTURE", L"PROCESSOR_ARCHITEW6432"}};
  static WCHAR value[LONG];
  typedef BOOL(WINAPI * Leave)(void **);
  Leave leave = (Leave)(void *)GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "Wow64DisableWow64FsRedirection");
  void *before;
  uint i;
  if (!GetEnvironmentVariableW(names[2][1], value, LONG)) return;
  if (leave) leave(&before);
  for (i = 0; i < COUNT(names); i++) if (GetEnvironmentVariableW(names[i][1], value, LONG)) SetEnvironmentVariableW(names[i][0], value);
  SetEnvironmentVariableW(names[2][1], 0);
}

/** The shells that end with this: those it has opened, with a job in which all is that they start, and those it watches. */
static struct {
  DWORD id;
  HANDLE process, job;
} shells[1024];

static int place_of(DWORD id) {
  int i;
  for (i = 0; i < (int)COUNT(shells) && shells[i].id != id; i++);
  return i < (int)COUNT(shells) ? i : -1;
}

static void forget(int at) {
  if (shells[at].job) CloseHandle(shells[at].job);
  CloseHandle(shells[at].process);
  shells[at].id = 0;
}

static void limit(HANDLE job, DWORD how) {
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
  memset(&limits, 0, sizeof limits);
  limits.BasicLimitInformation.LimitFlags = how;
  SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits);
}

static WCHAR *job_of(DWORD process) {
  static WCHAR name[64];
  lstrcpyW(name, L"ssh-bridge-");
  append_number(name, COUNT(name), process);
  return name;
}

/** Puts the shell into one, before it has started anything. If this program goes without a word, so does all that is in there; Windows 2000 has to be told. */
static HANDLE new_job(const WCHAR *name, HANDLE process) {
  HANDLE job = CreateJobObjectW(0, name);
  if (!job) return 0;
  limit(job, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE);
  /* Before Windows 8, a process that is in a job already cannot be put in another one. */
  if (AssignProcessToJobObject(job, process)) return job;
  CloseHandle(job);
  return 0;
}

/** Whether the shell has begun. It does nothing before it is resumed. */
static int create(uint number, struct part *part, HANDLE input, HANDLE output, WCHAR *environment, DWORD flags, PROCESS_INFORMATION *it) {
  static WCHAR whole[LONG], given[LONG], dir[MAX_PATH];
  WCHAR *program = find(part[0].bytes), digits[16];
  char name[16];
  STARTUPINFOW how;
  HANDLE nothing;
  int has_begun, has_pipe;
  uint i;
  if (!program) return say_wrong(number, "missing", part[0].bytes), 0;
  digits[0] = 0;
  append_number(digits, COUNT(digits), (DWORD)(ULONG_PTR)input);
  for (i = 0; (name[i] = (char)digits[i]) != 0; i++);
  has_pipe = put_pipe(&part[1], name);
  whole[0] = 0;
  append(whole, LONG, L"\"");
  append(whole, LONG, program);
  append(whole, LONG, L"\" ");
  append(whole, LONG, wide(part[1].bytes, given, LONG));
  nothing = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, 0, OPEN_EXISTING, 0, 0);
  memset(&how, 0, sizeof how);
  how.cb = sizeof how;
  how.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
  how.wShowWindow = SW_HIDE;
  how.hStdInput = has_pipe ? nothing : input;
  /* Both what it writes and its error messages. */
  how.hStdOutput = how.hStdError = output;
  SetHandleInformation(input, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
  SetHandleInformation(nothing, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
  SetHandleInformation(output, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
  /* Whatever has started this may ignore Ctrl+C, and that is inherited. */
  SetConsoleCtrlHandler(0, FALSE);
  has_begun = CreateProcessW(program, whole, 0, 0, TRUE, CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | flags, environment, wide(part[2].bytes, dir, MAX_PATH), &how, it);
  if (!has_begun) say_error(number, program);
  CloseHandle(nothing);
  return has_begun;
}

/**
 * This cannot become the shell, as every process has a number of its own here, and an SSH server takes the
 * connection away once the one it has started is gone. So it waits. Its console, whose window
 * is hidden, is that of the shell, by which that is found. MSYS2 takes only one with a window for a terminal.
 */
static void start_shell(uint number, struct part *part) {
  PROCESS_INFORMATION it;
  char exit[64], digits[16];
  struct bytes line = {0}, code = {0};
  struct part last;
  DWORD is;
  FreeConsole();
  AllocConsole();
  ShowWindow(GetConsoleWindow(), SW_HIDE);
  if (!create(number, part, channel_in, channel_out, 0, 0, &it)) return;
  SetConsoleCtrlHandler(ignore, TRUE);
  /* It goes together with this. */
  new_job(job_of(GetCurrentProcessId()), it.hProcess);
  if (!go_to_console_of) CloseHandle(CreateThread(0, 0, press_when_asked, 0, 0, &is));
  say_ok(number);
  ResumeThread(it.hThread);
  /* From here on, they are for the shell alone. */
  CloseHandle(channel_in);
  CloseHandle(channel_out);
  WaitForSingleObject(it.hProcess, INFINITE);
  is = 1;
  GetExitCodeProcess(it.hProcess, &is);
  line.all = exit;
  line.room = sizeof exit;
  code.all = digits;
  code.room = sizeof digits;
  add_number(&code, is);
  last.bytes = digits;
  last.length = code.end;
  put(&line, 0, "exit", &last, 1);
  write_all(channel_err, line.all, line.end);
  ExitProcess(is);
}

/** Its number is that of the shell for as long as anybody has a handle. */
struct waits {
  HANDLE process;
  DWORD id;
};

/** Says that a shell that was opened has ended. */
static DWORD WINAPI wait_for_shell(void *given) {
  char exit[64], digits[32];
  struct bytes line = {0}, texts = {0};
  struct part part[2];
  DWORD code = 1;
  struct waits it = *(struct waits *)given;
  HeapFree(GetProcessHeap(), 0, given);
  WaitForSingleObject(it.process, INFINITE);
  GetExitCodeProcess(it.process, &code);
  line.all = exit;
  line.room = sizeof exit;
  texts.all = digits;
  texts.room = sizeof digits;
  add_number(&texts, it.id);
  part[0].bytes = digits;
  part[0].length = texts.end;
  add_number(&texts, code);
  part[1].bytes = digits + part[0].length;
  part[1].length = texts.end - part[0].length;
  put(&line, 0, "exit", part, 2);
  write_message(line.all, line.end);
  CloseHandle(it.process);
  return 0;
}

/** Another program with this one's rights at the pipe is not to get them. */
static HANDLE open_pipe(const char *name, DWORD access) {
  WCHAR path[MAX_PATH];
  return CreateFileW(wide(name, path, MAX_PATH), access, 0, 0, OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, 0);
}

static void open_shell(uint number, struct part *part) {
  PROCESS_INFORMATION it;
  struct waits *waits;
  int at = place_of(0), room;
  /* As Windows itself opens the two ends of a pipe without a name. */
  HANDLE input = open_pipe(part[4].bytes, GENERIC_READ | FILE_WRITE_ATTRIBUTES), output = open_pipe(part[5].bytes, GENERIC_WRITE | FILE_READ_ATTRIBUTES);
  WCHAR *environment = 0;
  if (at < 0) say_wrong(number, "failed", "There are too many of them.");
  else if (input == INVALID_HANDLE_VALUE || output == INVALID_HANDLE_VALUE) say_error(number, L"There is no such pipe");
  else {
    /* Each has a 0 at its end, and there is one more after the last. */
    room = MultiByteToWideChar(CP_UTF8, 0, part[3].bytes, part[3].length + 1, 0, 0) + 1;
    environment = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, room * sizeof(WCHAR));
    MultiByteToWideChar(CP_UTF8, 0, part[3].bytes, part[3].length + 1, environment, room);
    if (create(number, part, input, output, environment, CREATE_NEW_CONSOLE, &it)) {
      struct bytes digits = {0};
      struct part id;
      shells[at].id = it.dwProcessId;
      shells[at].process = it.hProcess;
      shells[at].job = new_job(0, it.hProcess);
      add_number(&digits, it.dwProcessId);
      id.bytes = digits.all;
      id.length = digits.end;
      say(number, "ok", &id, 1);
      ResumeThread(it.hThread);
      CloseHandle(it.hThread);
      waits = HeapAlloc(GetProcessHeap(), 0, sizeof *waits);
      waits->id = it.dwProcessId;
      DuplicateHandle(GetCurrentProcess(), it.hProcess, GetCurrentProcess(), &waits->process, 0, FALSE, DUPLICATE_SAME_ACCESS);
      CloseHandle(CreateThread(0, 0, wait_for_shell, waits, 0, &it.dwThreadId));
    }
    HeapFree(GetProcessHeap(), 0, environment);
  }
  if (input != INVALID_HANDLE_VALUE) CloseHandle(input);
  if (output != INVALID_HANDLE_VALUE) CloseHandle(output);
}

static void watch(uint number, uint process, int is_on) {
  int at = place_of(process);
  if (at >= 0 && !is_on && !shells[at].job) forget(at);
  else if (at < 0 && is_on) {
    /* As long as this has a handle, no other process gets the number. */
    HANDLE is = OpenProcess(SYNCHRONIZE | PROCESS_TERMINATE, FALSE, process);
    if (!is) { say_error(number, L"There is no such process"); return; }
    at = place_of(0);
    if (at < 0) { CloseHandle(is); say_wrong(number, "failed", "There are too many of them."); return; }
    shells[at].id = process;
    shells[at].process = is;
    shells[at].job = 0;
  }
  say_ok(number);
}

/** Ends what the process has started, and then the process. */
static void kill_tree(DWORD id, int depth) {
  PROCESSENTRY32W entry;
  HANDLE all = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0), process;
  BOOL is_one;
  entry.dwSize = sizeof entry;
  for (is_one = Process32FirstW(all, &entry); is_one && depth < 50; is_one = Process32NextW(all, &entry)) {
    if (entry.th32ParentProcessID == id && entry.th32ProcessID != id && entry.th32ProcessID != GetCurrentProcessId()) kill_tree(entry.th32ProcessID, depth + 1);
  }
  CloseHandle(all);
  process = OpenProcess(PROCESS_TERMINATE, FALSE, id);
  if (process) {
    TerminateProcess(process, 1);
    CloseHandle(process);
  }
}

static void kill_all(DWORD process, HANDLE own) {
  HANDLE job = own ? own : OpenJobObjectW(JOB_OBJECT_TERMINATE, FALSE, job_of(process));
  if (job) TerminateJobObject(job, 1);
  else kill_tree(process, 0);
  if (job && !own) CloseHandle(job);
}

static void kill_shell(uint number, uint process, uint milliseconds) {
  int at = place_of(process), is_gone;
  HANDLE is = at < 0 ? OpenProcess(SYNCHRONIZE, FALSE, process) : shells[at].process;
  if (!is && GetLastError() != ERROR_INVALID_PARAMETER) { say_error(number, L"It cannot be ended"); return; }
  if (!is) { say_ok(number); return; }
  kill_all(process, at < 0 ? 0 : shells[at].job);
  is_gone = WaitForSingleObject(is, milliseconds) == WAIT_OBJECT_0;
  if (at < 0) CloseHandle(is);
  else if (is_gone) forget(at);
  if (is_gone) say_ok(number);
  else say_wrong(number, "failed", "It is still there.");
}

static void end_shell(uint number, uint process) {
  int at = place_of(process);
  if (at >= 0) {
    if (shells[at].job) limit(shells[at].job, 0);
    TerminateProcess(shells[at].process, 1);
    forget(at);
  }
  say_ok(number);
}

/* ------------------------------------------------------------- begin -- */

/** The words after the name of the program. There are no spaces in them. */
static uint arguments(WCHAR (*word)[MAX_PATH], uint most) {
  const WCHAR *line = GetCommandLineW();
  int is_quoted = 0;
  uint n = 0;
  for (; *line && (is_quoted || *line != ' '); line++) if (*line == '"') is_quoted = !is_quoted;
  while (n < most) {
    uint i = 0;
    while (*line == ' ') line++;
    if (!*line) break;
    while (*line && *line != ' ' && i < MAX_PATH - 1) word[n][i++] = *line++;
    word[n++][i] = 0;
  }
  return n;
}

/** Jan has made them before it has started this. */
static HANDLE end_of(WCHAR *name, const WCHAR *what, DWORD access) {
  WCHAR path[MAX_PATH];
  path[0] = 0;
  append(path, MAX_PATH, name);
  append(path, MAX_PATH, what);
  return CreateFileW(path, access, 0, 0, OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, 0);
}

void __cdecl start(void) {
  static WCHAR word[2][MAX_PATH];
  uint words = arguments(word, 2), i;
  InitializeCriticalSection(&writing);
  channel_in = GetStdHandle(STD_INPUT_HANDLE);
  channel_out = GetStdHandle(STD_OUTPUT_HANDLE);
  channel_err = GetStdHandle(STD_ERROR_HANDLE);
  if (words == 1) {
    write_all(channel_out, PROTOCOL "\r\n", sizeof PROTOCOL + 1);
    ExitProcess(0);
  }
  if (words == 2) {
    channel_in = end_of(word[0], L"-in", GENERIC_READ | FILE_WRITE_ATTRIBUTES);
    channel_out = end_of(word[0], L"-out", GENERIC_WRITE | FILE_READ_ATTRIBUTES);
    if (channel_in == INVALID_HANDLE_VALUE || channel_out == INVALID_HANDLE_VALUE) ExitProcess(126);
  }
  SetHandleInformation(channel_in, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(channel_out, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(channel_err, HANDLE_FLAG_INHERIT, 0);
#ifndef AS_BEFORE_XP
  go_to_console_of = (BOOL(WINAPI *)(DWORD))(void *)GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "AttachConsole");
#endif
  heard = CreateEventW(0, TRUE, FALSE, 0);
  leave_32_bits();
  say_hello(GetCurrentProcessId(), words == 2 ? narrow(word[1]) : 0);
  listen();
  for (i = 0; i < COUNT(shells); i++) if (shells[i].id) kill_all(shells[i].id, shells[i].job);
  for (i = 0; i < files.end; i += length(files.all + i) + 1) DeleteFileW(path_of(files.all + i));
  if (folder[0]) RemoveDirectoryW(folder);
  ExitProcess(0);
}
