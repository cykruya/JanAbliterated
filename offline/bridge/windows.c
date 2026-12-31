/*
 * For Windows, from 2000 on: only what kernel32.dll and user32.dll had then, and no C
 * library, so the program is all there is. One of 32 bits runs everywhere.
 */

#define WIN32_LEAN_AND_MEAN
#define UNICODE
#include <windows.h>
#include <tlhelp32.h>

/** How long a shell has for ending by itself when it is no longer needed. */
#define LEAVE 1500
/** As long as Windows lets a command line and the value of a variable be. */
#define LONG 32768

static HANDLE channel_in, channel_out, channel_err;
static WCHAR folder[MAX_PATH];

static HANDLE shell, job, to_shell, keyboard;
static DWORD shell_id;
/** What the shell is to read, which it may not do for long. */
static struct bytes input;
static int input_ends;
static CRITICAL_SECTION using_input;
static HANDLE has_input;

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

static void write_all(HANDLE file, const char *bytes, uint count) {
  DWORD n;
  while (count && WriteFile(file, bytes, count, &n, 0) && n) {
    bytes += n;
    count -= n;
  }
}

static void say(const char *word, const char *rest) {
  /* From here and from who waits for the shell, but never at the same time. */
  static struct bytes line;
  line.first = line.end = 0;
  add(&line, "\1", 1);
  add(&line, word, length(word));
  if (*rest) add(&line, " ", 1);
  add(&line, rest, length(rest));
  add(&line, "\n", 1);
  write_all(channel_err, line.all, line.end);
}

static void say_wide(const char *word, WCHAR *rest) {
  static char text[LONG * 3];
  uint i;
  /* One line, whatever is in there. */
  for (i = 0; rest[i]; i++) if (rest[i] == '\n' || rest[i] == '\r') rest[i] = ' ';
  if (!WideCharToMultiByte(CP_UTF8, 0, rest, -1, text, sizeof text, 0, 0)) text[0] = 0;
  say(word, text);
}

static void say_value(const char *name) {
  static WCHAR named[1024], value[LONG];
  if (GetEnvironmentVariableW(wide(name, named, COUNT(named)), value, LONG) == 0) value[0] = 0;
  say_wide("value", value);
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

static void say_path(const char *given) {
  static WCHAR path[MAX_PATH];
  in_ascii(wide(given, path, MAX_PATH));
  /* One that is longer stays as it is. */
  if (path[0]) say_wide("value", path);
  else say("value", given);
}

/** Says why `what` was not possible, as Windows has it. */
static void say_error(const WCHAR *what) {
  static WCHAR text[2048];
  WCHAR why[1024];
  DWORD error = GetLastError();
  text[0] = why[0] = 0;
  FormatMessageW(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, 0, error, 0, why, COUNT(why), 0);
  append(text, COUNT(text), what);
  append(text, COUNT(text), L": ");
  append(text, COUNT(text), why[0] ? why : L"error ");
  if (!why[0]) append_number(text, COUNT(text), error);
  say_wide("failed", text);
}

/* ------------------------------------------------------------- files -- */

static WCHAR *path_of(const char *name) {
  static WCHAR path[MAX_PATH * 2];
  WCHAR last[MAX_PATH];
  path[0] = 0;
  append(path, COUNT(path), folder);
  append(path, COUNT(path), wide(name, last, COUNT(last)));
  return path;
}

static void write_file(const char *name, struct part content) {
  /* A program may be reading it. */
  HANDLE file = CreateFileW(path_of(name), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0, OPEN_ALWAYS, 0, 0);
  if (file == INVALID_HANDLE_VALUE) return;
  write_all(file, content.bytes, content.length);
  CloseHandle(file);
}

static void delete_file(const char *name) { DeleteFileW(path_of(name)); }

static int make_folder(void) {
  DWORD number = GetCurrentProcessId();
  int i;
  for (i = 0; i < 100; i++, number += GetTickCount() | 1) {
    WCHAR path[MAX_PATH];
    if (!GetTempPathW(MAX_PATH - 32, path)) return 0;
    append(path, MAX_PATH, L"jan-ssh-");
    append_number(path, MAX_PATH, number);
    if (!CreateDirectoryW(path, 0)) continue;
    in_ascii(path);
    lstrcpyW(folder, path);
    append(folder, MAX_PATH, L"\\");
    return 1;
  }
  return 0;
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
 * Gives this a console with a hidden window, for the shell and what it starts. MSYS2 takes
 * only one with a window for a terminal, and does not notice Ctrl+C without that.
 */
static void make_console(void) {
  FreeConsole();
  AllocConsole();
  ShowWindow(GetConsoleWindow(), SW_HIDE);
  keyboard = CreateFileW(L"CONIN$", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, 0, OPEN_EXISTING, 0, 0);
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

static void end_all(int code) {
  WCHAR path[MAX_PATH];
  delete_all_files();
  lstrcpyW(path, folder);
  path[lstrlenW(path) - 1] = 0;
  SetCurrentDirectoryW(L"\\");
  RemoveDirectoryW(path);
  ExitProcess(code);
}

static DWORD WINAPI wait_for_shell(void *nothing) {
  DWORD code = 1;
  WCHAR digits[16];
  (void)nothing;
  WaitForSingleObject(shell, INFINITE);
  GetExitCodeProcess(shell, &code);
  digits[0] = 0;
  if ((int)code < 0) append(digits, COUNT(digits), L"-"), code = 0 - code;
  append_number(digits, COUNT(digits), code);
  say_wide("exit", digits);
  end_all(0);
  return 0;
}

static DWORD WINAPI write_to_shell(void *nothing) {
  (void)nothing;
  for (;;) {
    char bytes[2048];
    uint count;
    int ends;
    EnterCriticalSection(&using_input);
    count = input.end - input.first;
    if (count > sizeof bytes) count = sizeof bytes;
    copy(bytes, input.all + input.first, count);
    input.first += count;
    ends = input_ends;
    LeaveCriticalSection(&using_input);
    if (count) write_all(to_shell, bytes, count);
    else if (ends) break;
    else WaitForSingleObject(has_input, INFINITE);
  }
  CloseHandle(to_shell);
  return 0;
}

static void limit_job(void) {
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
  memset(&limits, 0, sizeof limits);
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  job = CreateJobObjectW(0, 0);
  /* If this goes without a word, so does all it has started. Older systems have to be told. */
  SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits);
}

/** Neither Ctrl+C nor Ctrl+Break is for this. */
static BOOL WINAPI ignore(DWORD event) { return event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT; }

static int start_shell(const char *name, struct part line, const char *where) {
  static WCHAR whole[LONG], given[LONG], dir[MAX_PATH];
  WCHAR *program = find(name), digits[16];
  char number[16];
  STARTUPINFOW how;
  PROCESS_INFORMATION it;
  HANDLE from, nothing;
  int has_number;
  uint i;
  if (!program) return say("missing", ""), 0;
  if (!CreatePipe(&from, &to_shell, 0, 0)) return say_error(L"No pipe"), 0;
  digits[0] = 0;
  append_number(digits, COUNT(digits), (DWORD)(ULONG_PTR)from);
  for (i = 0; (number[i] = (char)digits[i]) != 0; i++);
  has_number = put_number(&line, number);
  whole[0] = 0;
  append(whole, LONG, L"\"");
  append(whole, LONG, program);
  append(whole, LONG, L"\" ");
  append(whole, LONG, wide(line.bytes, given, LONG));
  nothing = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, 0, OPEN_EXISTING, 0, 0);
  memset(&how, 0, sizeof how);
  how.cb = sizeof how;
  how.dwFlags = STARTF_USESTDHANDLES;
  how.hStdInput = has_number ? nothing : from;
  /* Both what it writes and its error messages. */
  how.hStdOutput = how.hStdError = channel_out;
  SetHandleInformation(from, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
  SetHandleInformation(nothing, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
  SetHandleInformation(channel_out, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
  /* Whatever has started this may ignore Ctrl+C, and that is inherited. */
  SetConsoleCtrlHandler(0, FALSE);
  if (!CreateProcessW(program, whole, 0, 0, TRUE, CREATE_SUSPENDED, 0, wide(where, dir, MAX_PATH), &how, &it)) {
    say_error(program);
    CloseHandle(from);
    CloseHandle(to_shell);
    return 0;
  }
  SetConsoleCtrlHandler(ignore, TRUE);
  CloseHandle(from);
  CloseHandle(nothing);
  shell = it.hProcess;
  shell_id = it.dwProcessId;
  limit_job();
  /* Before Windows 8, a process that is in a job already cannot be put in another one. */
  if (!AssignProcessToJobObject(job, shell)) CloseHandle(job), job = 0;
  InitializeCriticalSection(&using_input);
  has_input = CreateEventW(0, FALSE, FALSE, 0);
  say("ready", "");
  ResumeThread(it.hThread);
  CloseHandle(it.hThread);
  CloseHandle(CreateThread(0, 0, write_to_shell, 0, 0, &it.dwThreadId));
  CloseHandle(CreateThread(0, 0, wait_for_shell, 0, 0, &it.dwThreadId));
  return 1;
}

static void give(const char *bytes, uint count) {
  EnterCriticalSection(&using_input);
  if (!input_ends) add(&input, bytes, count);
  LeaveCriticalSection(&using_input);
  SetEvent(has_input);
}

static void end_input(void) {
  EnterCriticalSection(&using_input);
  input_ends = 1;
  LeaveCriticalSection(&using_input);
  SetEvent(has_input);
}

/* Windows tells all programs at this console. */
static void press_ctrl_c(void) { GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0); }
static void press_ctrl_break(void) { GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, 0); }

/** What a program reads there, as if somebody had typed it. */
static void type_keys(struct part keys) {
  uint at = 0;
  while (at < keys.length) {
    DWORD number[6] = {0}, typed;
    INPUT_RECORD key;
    uint n = 0;
    for (; at < keys.length && keys.bytes[at] != '\n'; at++) {
      char c = keys.bytes[at];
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
    WriteConsoleInputW(keyboard, &key, 1, &typed);
  }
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

static void kill_shell(void) {
  if (job) TerminateJobObject(job, 1);
  else kill_tree(shell_id, 0);
}

/** Reads from the channel. OpenSSH has made that for overlapped reading, and it hangs after some kilobytes if it is read in another way. */
static uint read_channel(char *to, uint count) {
  static HANDLE event;
  OVERLAPPED how;
  DWORD n = 0;
  if (!event) event = CreateEventW(0, TRUE, FALSE, 0);
  memset(&how, 0, sizeof how);
  how.hEvent = event;
  if (!ReadFile(channel_in, to, count, &n, &how) && GetLastError() != ERROR_IO_PENDING) return 0;
  return GetOverlappedResult(channel_in, &how, &n, TRUE) ? n : 0;
}

void __cdecl start(void) {
  static char bytes[65536];
  static WCHAR shown[MAX_PATH];
  uint n;
  channel_in = GetStdHandle(STD_INPUT_HANDLE);
  channel_out = GetStdHandle(STD_OUTPUT_HANDLE);
  channel_err = GetStdHandle(STD_ERROR_HANDLE);
  /* The shell gets the output of the channel, and nothing of what is said here. */
  SetHandleInformation(channel_in, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(channel_err, HANDLE_FLAG_INHERIT, 0);
  leave_32_bits();
  if (!make_folder()) {
    write_all(channel_err, "There is no folder for temporary files.\n", 40);
    ExitProcess(1);
  }
  make_console();
  lstrcpyW(shown, folder);
  shown[lstrlenW(shown) - 1] = 0;
  say_wide("hello", shown);
  while ((n = read_channel(bytes, sizeof bytes)) > 0) take(bytes, n);
  if (!has_shell) end_all(0);
  /* It ends by itself when it has read everything, and says so. */
  end_input();
  if (WaitForSingleObject(shell, LEAVE) == WAIT_TIMEOUT) kill_shell();
  WaitForSingleObject(shell, LEAVE);
  Sleep(LEAVE);
  end_all(0);
}
