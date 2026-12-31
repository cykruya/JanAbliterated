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

static byte *more(uint size) {
  byte *all = HeapAlloc(GetProcessHeap(), 0, size);
  if (!all) ExitProcess(126);
  return all;
}

/* ------------------------------------------------------------- texts -- */

/** A text of Windows, in its own place and with a 0 at the end. */
static WCHAR *text_of(struct flat text) {
  WCHAR *to = (WCHAR *)(void *)more((text.length / 2 + 1) * sizeof(WCHAR));
  uint i;
  for (i = 0; i < text.length / 2; i++) to[i] = (WCHAR)read16(text.data + i * 2);
  to[i] = 0;
  return to;
}
/** The same, or nothing where there is nothing. */
static WCHAR *pointer_to(struct flat text) { return text.length ? text_of(text) : 0; }

static void put_text(const WCHAR *text) {
  uint i, n = lstrlenW(text);
  add32(&output, n * 2);
  for (i = 0; i < n; i++) add16(&output, text[i]);
}

/** What Windows says of the last thing that did not work. */
static uint fail_as_here(void) { return fail(GetLastError()); }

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

static int write_all(HANDLE file, const void *bytes, uint count) {
  const byte *from = bytes;
  DWORD n;
  while (count) {
    if (!WriteFile(file, from, count, &n, 0) || !n) return 0;
    from += n;
    count -= n;
  }
  return 1;
}
static void write_message(const byte *bytes, uint count) {
  EnterCriticalSection(&writing);
  write_all(channel_out, bytes, count);
  LeaveCriticalSection(&writing);
}

/** OpenSSH has made its pipes for overlapped reading, and they may hang after some kilobytes if a program reads them in another way. */
static int read_all(byte *to, uint count) {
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

static uint get_environment_variable(struct flat name) {
  static WCHAR value[LONG];
  SetLastError(0);
  if (!GetEnvironmentVariableW(text_of(name), value, LONG) && GetLastError()) return fail_as_here();
  put_text(value);
  return 1;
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

static uint get_short_path_name(struct flat given) {
  WCHAR path[MAX_PATH], *whole = text_of(given);
  /* One that is longer stays as it is. */
  if (lstrlenW(whole) >= MAX_PATH) return put_text(whole), 1;
  lstrcpyW(path, whole);
  in_ascii(path);
  put_text(path);
  return 1;
}

/* ------------------------------------------------------------- files -- */

/** The folder for them, once anybody has asked, and what is in there: each with a 0. */
static WCHAR folder[MAX_PATH];
static struct bytes files;

/** Only a name, and no way out of the folder. */
static WCHAR *path_of(const WCHAR *name) {
  static WCHAR path[MAX_PATH * 2];
  const WCHAR *c;
  for (c = name; *c; c++) if (*c == '\\' || *c == '/' || *c == ':') return 0;
  if (!*name || *name == '.' || c - name >= MAX_PATH) return 0;
  path[0] = 0;
  append(path, COUNT(path), folder);
  append(path, COUNT(path), L"\\");
  append(path, COUNT(path), name);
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

static uint get_temp_folder(void) {
  if (!has_folder()) return fail_as_here();
  put_text(folder);
  return 1;
}

static uint save_file(struct flat given, struct flat content) {
  const WCHAR *name = text_of(given), *path;
  HANDLE file;
  uint is_there;
  if (!has_folder()) return fail_as_here();
  path = path_of(name);
  if (!path) return fail(INVALID_PARAMETER);
  /* A program may be reading it. */
  file = CreateFileW(path, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0, OPEN_ALWAYS, 0, 0);
  if (file == INVALID_HANDLE_VALUE) return fail_as_here();
  add(&files, name, (lstrlenW(name) + 1) * sizeof(WCHAR));
  is_there = write_all(file, content.data, content.length) || fail_as_here();
  CloseHandle(file);
  return is_there;
}

static uint delete_file(struct flat given) {
  const WCHAR *path = path_of(text_of(given));
  if (!path) return fail(INVALID_PARAMETER);
  return DeleteFileW(path) || fail_as_here();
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

/** What a program reads at this console, as if somebody had typed it. */
static int type_keys(struct flat keys) {
  HANDLE keyboard = CreateFileW(L"CONIN$", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, 0, OPEN_EXISTING, 0, 0);
  struct reader from = reader_of(keys);
  int is_typed = keyboard != INVALID_HANDLE_VALUE;
  DWORD typed;
  while (is_typed && from.left >= 20) {
    INPUT_RECORD key;
    memset(&key, 0, sizeof key);
    key.EventType = (WORD)take16(&from);
    take16(&from);
    key.Event.KeyEvent.bKeyDown = (BOOL)take32(&from);
    key.Event.KeyEvent.wRepeatCount = (WORD)take16(&from);
    key.Event.KeyEvent.wVirtualKeyCode = (WORD)take16(&from);
    key.Event.KeyEvent.wVirtualScanCode = (WORD)take16(&from);
    key.Event.KeyEvent.uChar.UnicodeChar = (WCHAR)take16(&from);
    key.Event.KeyEvent.dwControlKeyState = take32(&from);
    is_typed = WriteConsoleInputW(keyboard, &key, 1, &typed);
  }
  if (!is_typed) fail_as_here();
  if (keyboard != INVALID_HANDLE_VALUE) CloseHandle(keyboard);
  return is_typed;
}

/** For an event, one of the two keys, or else some others. */
#define KEYS 0xffffffff

/** At the console this is at. */
static int press_here(uint event, struct flat keys) {
  if (event == KEYS) return type_keys(keys);
  ResetEvent(heard);
  /* Going to another console may have taken it away. */
  SetConsoleCtrlHandler(ignore, TRUE);
  /* Windows tells all programs there. */
  if (!GenerateConsoleCtrlEvent(event, 0)) return fail_as_here();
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

static DWORD WINAPI press_when_asked(void *process) {
  static byte asked[65536];
  HANDLE pipe = CreateNamedPipeW(pipe_of((DWORD)(ULONG_PTR)process), PIPE_ACCESS_DUPLEX, PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT, 1, sizeof asked, sizeof asked, 0, 0);
  while (pipe != INVALID_HANDLE_VALUE) {
    DWORD n = 0;
    if (!ConnectNamedPipe(pipe, 0) && GetLastError() != ERROR_PIPE_CONNECTED) break;
    if (ReadFile(pipe, asked, sizeof asked, &n, 0) && n >= 4) {
      struct flat keys;
      byte is_done;
      keys.data = asked + 4;
      keys.length = n - 4;
      is_done = (byte)press_here(read32(asked), keys);
      WriteFile(pipe, &is_done, 1, &n, 0);
      FlushFileBuffers(pipe);
    }
    DisconnectNamedPipe(pipe);
  }
  return 0;
}

static uint ask_to_press(DWORD process, uint event, struct flat keys) {
  struct bytes asked = {0};
  byte is_done = 0;
  DWORD n;
  HANDLE pipe;
  if (!WaitNamedPipeW(pipe_of(process), 2000)) return fail(INVALID_PARAMETER);
  pipe = CreateFileW(pipe_of(process), GENERIC_READ | GENERIC_WRITE, 0, 0, OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, 0);
  if (pipe == INVALID_HANDLE_VALUE) return fail_as_here();
  add32(&asked, event);
  add(&asked, keys.data, keys.length);
  if (WriteFile(pipe, asked.all, asked.end, &n, 0)) ReadFile(pipe, &is_done, 1, &n, 0);
  CloseHandle(pipe);
  return is_done ? 1 : fail(GEN_FAILURE);
}

static uint press(DWORD process, uint event, struct flat keys) {
  uint is_done;
  if (!go_to_console_of) return ask_to_press(process, event, keys);
  FreeConsole();
  if (!go_to_console_of(process)) return fail_as_here();
  is_done = press_here(event, keys);
  FreeConsole();
  return is_done;
}

static uint generate_console_ctrl_event(uint process, uint event) {
  static const struct flat nothing = {0, 0};
  return event > 1 ? fail(INVALID_PARAMETER) : press(process, event, nothing);
}
static uint write_console_input(uint process, struct flat keys) { return press(process, KEYS, keys); }

/* --------------------------------------------------------- processes -- */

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

/** Who says that a process has ended. */
struct waits {
  HANDLE process, is_answered;
  DWORD id;
};
/** Of the process that has just been started: what waits for the answer, and whether it is to run then. */
static HANDLE is_answered;
static int is_begun;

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

/** Those of this connection are STD_INPUT_HANDLE and so on. */
static HANDLE handle_of(uint number) {
  switch (number) {
    case STD_INPUT_HANDLE:
      return channel_in;
    case STD_OUTPUT_HANDLE:
      return channel_out;
    case STD_ERROR_HANDLE:
      return channel_err;
    default:
      return (HANDLE)(ULONG_PTR)number;
  }
}

static SECURITY_ATTRIBUTES *security_of(struct flat given, SECURITY_ATTRIBUTES *to) {
  struct reader from = reader_of(given);
  struct flat descriptor;
  if (!given.length) return 0;
  take32(&from);
  descriptor = take_flat(&from);
  to->nLength = sizeof *to;
  to->lpSecurityDescriptor = 0;
  if (descriptor.length) copy(to->lpSecurityDescriptor = more(descriptor.length), descriptor.data, descriptor.length);
  to->bInheritHandle = (BOOL)take32(&from);
  return to;
}

static uint create_file(struct reader *from) {
  SECURITY_ATTRIBUTES security;
  struct flat name = take_flat(from);
  uint access = take32(from), share = take32(from);
  struct flat given = take_flat(from);
  uint how = take32(from), flags = take32(from), like = take32(from);
  HANDLE file;
  if (from->is_wrong) return fail(INVALID_PARAMETER), (uint)-1;
  file = CreateFileW(text_of(name), access, share, security_of(given, &security), how, flags, (HANDLE)(ULONG_PTR)like);
  if (file == INVALID_HANDLE_VALUE) fail_as_here();
  return (uint)(ULONG_PTR)file;
}

static uint close_handle(uint handle) { return CloseHandle((HANDLE)(ULONG_PTR)handle) || fail_as_here(); }

/** The text with the number of the handle where the user has written $(PIPE), and whether that was there. */
static int put_pipe(WCHAR **line, HANDLE input) {
  static const char mark[] = "\1PIPE\1";
  WCHAR *from = *line, *to = (WCHAR *)(void *)more((lstrlenW(from) * 2 + 16) * sizeof(WCHAR));
  int is_there = 0;
  uint end = 0, i;
  while (*from) {
    for (i = 0; i < sizeof mark - 1 && from[i] == mark[i]; i++);
    if (i == sizeof mark - 1) {
      to[end] = 0;
      append_number(to, end + 16, (DWORD)(ULONG_PTR)input);
      end = lstrlenW(to);
      from += i;
      is_there = 1;
    } else to[end++] = *from++;
  }
  to[end] = 0;
  if (is_there) *line = to;
  return is_there;
}

/** The one that has begun, and does nothing before it is resumed. */
static PROCESS_INFORMATION begun;

static DWORD WINAPI wait_for_process(void *given);

static uint start_process(struct reader *from) {
  struct flat application = take_flat(from), line = take_flat(from), of_process = take_flat(from), of_thread = take_flat(from);
  BOOL inherits = (BOOL)take32(from);
  DWORD flags = take32(from), thread;
  struct flat variables = take_flat(from), dir = take_flat(from), startup = take_flat(from);
  SECURITY_ATTRIBUTES security[2];
  STARTUPINFOW how;
  WCHAR *whole;
  HANDLE nothing = INVALID_HANDLE_VALUE, all[3];
  int is_ours, at = place_of(0), i;
  uint is_there;
  if (from->is_wrong || at < 0) return fail(INVALID_PARAMETER);
  memset(&how, 0, sizeof how);
  how.cb = sizeof how;
  if (startup.length) {
    struct flat reserved;
    *from = reader_of(startup);
    take32(from);
    how.lpReserved = pointer_to(take_flat(from));
    how.lpDesktop = pointer_to(take_flat(from));
    how.lpTitle = pointer_to(take_flat(from));
    how.dwX = take32(from), how.dwY = take32(from), how.dwXSize = take32(from), how.dwYSize = take32(from);
    how.dwXCountChars = take32(from), how.dwYCountChars = take32(from), how.dwFillAttribute = take32(from), how.dwFlags = take32(from);
    how.wShowWindow = (WORD)take16(from), how.cbReserved2 = (WORD)take16(from);
    reserved = take_flat(from);
    if (reserved.length) copy(how.lpReserved2 = more(reserved.length), reserved.data, reserved.length);
    how.hStdInput = handle_of(take32(from)), how.hStdOutput = handle_of(take32(from)), how.hStdError = handle_of(take32(from));
    if (from->is_wrong) return fail(INVALID_PARAMETER);
  }
  whole = pointer_to(line);
  is_ours = how.dwFlags & STARTF_USESTDHANDLES && how.hStdInput == channel_in;
  if (how.dwFlags & STARTF_USESTDHANDLES) {
    if (whole && put_pipe(&whole, how.hStdInput)) {
      SetHandleInformation(how.hStdInput, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
      how.hStdInput = nothing = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, 0, OPEN_EXISTING, 0, 0);
    }
    all[0] = how.hStdInput, all[1] = how.hStdOutput, all[2] = how.hStdError;
    for (i = 0; i < 3; i++) if (!SetHandleInformation(all[i], HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) return fail_as_here();
  }
  if (is_ours && !go_to_console_of && flags & CREATE_NEW_CONSOLE) {
    /* Then this has to be at its console: it is the only one that can press a key there. MSYS2 takes only one with a window for a terminal. */
    flags &= ~CREATE_NEW_CONSOLE;
    FreeConsole();
    AllocConsole();
    ShowWindow(GetConsoleWindow(), SW_HIDE);
  }
  /* Whatever has started this may ignore Ctrl+C, and that is inherited. */
  SetConsoleCtrlHandler(0, FALSE);
  is_there = CreateProcessW(pointer_to(application), whole, security_of(of_process, &security[0]), security_of(of_thread, &security[1]), inherits, flags | CREATE_SUSPENDED, pointer_to(variables), pointer_to(dir), &how, &begun) || fail_as_here();
  if (nothing != INVALID_HANDLE_VALUE) CloseHandle(nothing);
  if (!is_there) return 0;
  add32(&output, 16);
  add32(&output, (uint)(ULONG_PTR)begun.hProcess), add32(&output, (uint)(ULONG_PTR)begun.hThread), add32(&output, begun.dwProcessId), add32(&output, begun.dwThreadId);
  /* In one job with all that it starts. With the one it is handed over by, it ends as well. */
  shells[at].id = begun.dwProcessId;
  shells[at].process = begun.hProcess;
  shells[at].job = new_job(job_of(begun.dwProcessId), begun.hProcess);
  if (is_ours) {
    SetConsoleCtrlHandler(ignore, TRUE);
    if (!go_to_console_of) CloseHandle(CreateThread(0, 0, press_when_asked, (void *)(ULONG_PTR)begun.dwProcessId, 0, &thread));
    is_handed_over = 1;
  } else {
    struct waits *waits = (struct waits *)(void *)more(sizeof *waits);
    waits->id = begun.dwProcessId;
    DuplicateHandle(GetCurrentProcess(), begun.hProcess, GetCurrentProcess(), &waits->process, 0, FALSE, DUPLICATE_SAME_ACCESS);
    waits->is_answered = CreateEventW(0, TRUE, FALSE, 0);
    is_answered = waits->is_answered;
    CloseHandle(CreateThread(0, 0, wait_for_process, waits, 0, &thread));
  }
  is_begun = !(flags & CREATE_SUSPENDED);
  return 1;
}

static void say_exited(struct bytes *message, DWORD process, DWORD code) {
  begin(message, PROCESS_EXITED);
  add32(message, process);
  add32(message, code);
  finish(message);
}

/** Says that a process has ended, once there is the answer to how it was started. */
static DWORD WINAPI wait_for_process(void *given) {
  struct waits *it = given;
  struct bytes message = {0};
  byte room[32];
  DWORD code = 1;
  WaitForSingleObject(it->is_answered, INFINITE);
  WaitForSingleObject(it->process, INFINITE);
  GetExitCodeProcess(it->process, &code);
  message.all = room;
  message.room = sizeof room;
  say_exited(&message, it->id, code);
  write_message(message.all, message.end);
  CloseHandle(it->process);
  CloseHandle(it->is_answered);
  return 0;
}

static void after_answer(void) {
  if (is_answered) SetEvent(is_answered);
  if (is_begun) ResumeThread(begun.hThread);
  if (is_answered || is_handed_over) CloseHandle(begun.hThread);
  is_answered = 0;
  is_begun = 0;
}

/**
 * This cannot become the process, as every one has a number of its own here, and an SSH server takes the
 * connection away once the one it has started is gone. So it waits.
 */
static void hand_over(void) {
  struct bytes message = {0};
  DWORD code = 1;
  after_answer();
  CloseHandle(channel_in);
  CloseHandle(channel_out);
  WaitForSingleObject(begun.hProcess, INFINITE);
  GetExitCodeProcess(begun.hProcess, &code);
  say_exited(&message, begun.dwProcessId, code);
  write_all(channel_err, message.all, message.end);
  ExitProcess(code);
}

static uint watch_process(uint process, int is_on) {
  int at = place_of(process);
  if (at >= 0 && !is_on && !shells[at].job) forget(at);
  else if (at < 0 && is_on) {
    /* As long as this has a handle, no other process gets the number. */
    HANDLE is = OpenProcess(SYNCHRONIZE | PROCESS_TERMINATE, FALSE, process);
    if (!is) return fail_as_here();
    at = place_of(0);
    if (at < 0) return CloseHandle(is), fail(INVALID_PARAMETER);
    shells[at].id = process;
    shells[at].process = is;
    shells[at].job = 0;
  }
  return 1;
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

static void end_all(DWORD process, HANDLE own, uint code) {
  HANDLE job = own ? own : OpenJobObjectW(JOB_OBJECT_TERMINATE, FALSE, job_of(process));
  if (job) TerminateJobObject(job, code);
  else kill_tree(process, 0);
  if (job && !own) CloseHandle(job);
}

static uint terminate_process(uint process, uint code, int is_tree, uint milliseconds) {
  int at = place_of(process), is_gone;
  HANDLE is = at < 0 ? OpenProcess(SYNCHRONIZE | PROCESS_TERMINATE, FALSE, process) : shells[at].process;
  /* It is gone already. */
  if (!is && GetLastError() == ERROR_INVALID_PARAMETER) return 1;
  if (!is) return fail_as_here();
  if (is_tree) end_all(process, at < 0 ? 0 : shells[at].job, code);
  else {
    if (at >= 0 && shells[at].job) limit(shells[at].job, 0);
    TerminateProcess(is, code);
  }
  is_gone = WaitForSingleObject(is, milliseconds) == WAIT_OBJECT_0;
  if (at < 0) CloseHandle(is);
  else if (is_gone) forget(at);
  return is_gone ? 1 : fail(TIMED_OUT);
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
  struct flat token = {0, 0};
  uint words = arguments(word, 2), i;
  InitializeCriticalSection(&writing);
  channel_in = GetStdHandle(STD_INPUT_HANDLE);
  channel_out = GetStdHandle(STD_OUTPUT_HANDLE);
  channel_err = GetStdHandle(STD_ERROR_HANDLE);
  if (words == 1) {
    write_all(channel_out, "ssh-bridge 1\r\n", 14);
    ExitProcess(0);
  }
  if (words == 2) {
    channel_in = end_of(word[0], L"-in", GENERIC_READ | FILE_WRITE_ATTRIBUTES);
    channel_out = end_of(word[0], L"-out", GENERIC_WRITE | FILE_READ_ATTRIBUTES);
    if (channel_in == INVALID_HANDLE_VALUE || channel_out == INVALID_HANDLE_VALUE) ExitProcess(126);
    token.data = (byte *)word[1];
    token.length = lstrlenW(word[1]) * sizeof(WCHAR);
  }
  SetHandleInformation(channel_in, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(channel_out, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(channel_err, HANDLE_FLAG_INHERIT, 0);
#ifndef AS_BEFORE_XP
  go_to_console_of = (BOOL(WINAPI *)(DWORD))(void *)GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "AttachConsole");
#endif
  heard = CreateEventW(0, TRUE, FALSE, 0);
  leave_32_bits();
  say_hello(GetCurrentProcessId(), token);
  listen_to_jan();
  for (i = 0; i < COUNT(shells); i++) if (shells[i].id) end_all(shells[i].id, shells[i].job, 1);
  for (i = 0; i < files.end; i += (lstrlenW((WCHAR *)(void *)(files.all + i)) + 1) * sizeof(WCHAR)) DeleteFileW(path_of((WCHAR *)(void *)(files.all + i)));
  if (folder[0]) RemoveDirectoryW(folder);
  ExitProcess(0);
}
