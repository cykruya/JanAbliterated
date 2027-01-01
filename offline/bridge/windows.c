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

/** Where Jan is. */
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

/** What a function has written into `text`, if there was room for it, and how much that is or would take. */
static uint give_text(const WCHAR *text, DWORD count, DWORD room) {
  uint i, n = count < room ? count : 0;
  add32(&output, n * 2);
  for (i = 0; i < n; i++) add16(&output, text[i]);
  return count;
}

/** What Windows says of the last thing that did not work. */
static uint fail_as_here(void) {
  DWORD error = GetLastError();
  return fail(error ? error : GEN_FAILURE);
}
static uint done(BOOL is) { return is ? 1 : fail_as_here(); }

static HANDLE handle_in(struct reader *from) { return (HANDLE)(LONG_PTR)(int)take32(from); }
static uint number_of(HANDLE handle) { return (uint)(ULONG_PTR)handle; }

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

static uint get_environment_variable(struct reader *from) {
  static WCHAR value[LONG];
  const WCHAR *name = text_of(take_flat(from));
  DWORD room = take32(from), count;
  TAKEN(from);
  if (room > LONG) room = LONG;
  SetLastError(0);
  count = GetEnvironmentVariableW(name, value, room);
  if (!count && GetLastError()) return fail_as_here();
  return give_text(value, count, room);
}

/* --------------------------------------------------- files and folders -- */

static uint get_short_path_name(struct reader *from) {
  static WCHAR path[LONG];
  const WCHAR *given = text_of(take_flat(from));
  DWORD room = take32(from), count;
  TAKEN(from);
  if (room > LONG) room = LONG;
  count = GetShortPathNameW(given, path, room);
  return count ? give_text(path, count, room) : fail_as_here();
}

static uint get_temp_path(struct reader *from) {
  static WCHAR path[LONG];
  DWORD room = take32(from), count;
  TAKEN(from);
  if (room > LONG) room = LONG;
  count = GetTempPathW(room, path);
  return count ? give_text(path, count, room) : fail_as_here();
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

static int remove_file(struct flat name) { return DeleteFileW(text_of(name)); }
static int remove_folder(struct flat name) { return RemoveDirectoryW(text_of(name)); }

static uint create_directory(struct reader *from) {
  SECURITY_ATTRIBUTES security;
  struct flat name = take_flat(from), given = take_flat(from);
  TAKEN(from);
  if (!CreateDirectoryW(text_of(name), security_of(given, &security))) return fail_as_here();
  remember_made(name, 1);
  return 1;
}

static uint remove_directory(struct reader *from) {
  struct flat name = take_flat(from);
  TAKEN(from);
  if (!remove_folder(name)) return fail_as_here();
  forget_made(name);
  return 1;
}

static uint delete_file(struct reader *from) {
  struct flat name = take_flat(from);
  TAKEN(from);
  if (!remove_file(name)) return fail_as_here();
  forget_made(name);
  return 1;
}

/** Of the console another ssh-bridge is at, see below. Windows itself has no handle with that number. */
#define ELSEWHERE 0x7ffffff3
static DWORD elsewhere;

static uint create_file(struct reader *from) {
  SECURITY_ATTRIBUTES security;
  struct flat name = take_flat(from);
  uint access = take32(from), share = take32(from);
  struct flat given = take_flat(from);
  uint how = take32(from), flags = take32(from);
  HANDLE like = handle_in(from), file;
  const WCHAR *path = text_of(name);
  if (from->is_wrong) return fail_with_handle(INVALID_PARAMETER);
  if (elsewhere && !lstrcmpiW(path, L"CONIN$")) return ELSEWHERE;
  file = CreateFileW(path, access, share, security_of(given, &security), how, flags, like);
  if (file == INVALID_HANDLE_VALUE) return fail_as_here(), NO_HANDLE;
  if (flags & TEMPORARY) remember_made(name, 0);
  return number_of(file);
}

static uint write_file(struct reader *from) {
  HANDLE file = handle_in(from);
  struct flat content = take_flat(from);
  uint count = take32(from);
  take_flat(from);
  if (count > content.length) from->is_wrong = 1;
  TAKEN(from);
  if (!write_all(file, content.data, count)) return fail_as_here();
  put_number(count);
  return 1;
}

static uint get_std_handle(struct reader *from) {
  uint which = take32(from);
  if (which == STD_INPUT_HANDLE) return number_of(channel_in);
  if (which == STD_OUTPUT_HANDLE) return number_of(channel_out);
  if (which == STD_ERROR_HANDLE) return number_of(channel_err);
  return fail_with_handle(INVALID_HANDLE);
}

static uint set_handle_information(struct reader *from) {
  HANDLE handle = handle_in(from);
  DWORD mask = take32(from), flags = take32(from);
  TAKEN(from);
  return done(SetHandleInformation(handle, mask, flags));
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

/** At the console this is at. */
static int press_here(DWORD event, DWORD group) {
  ResetEvent(heard);
  /* Going to another console may have taken it away. */
  SetConsoleCtrlHandler(ignore, TRUE);
  if (!GenerateConsoleCtrlEvent(event, group)) return 0;
  /* If that is for all programs there, this one hears of it, too, and must not be elsewhere then. */
  if (!group) WaitForSingleObject(heard, 1000);
  return 1;
}

/** What a program reads at a console, as if somebody had typed it. Gives how many there were. */
static uint type_keys(HANDLE keyboard, struct flat keys) {
  struct reader from = reader_of(keys);
  uint count = 0;
  while (from.left >= 20) {
    INPUT_RECORD key;
    DWORD typed;
    memset(&key, 0, sizeof key);
    key.EventType = (WORD)take16(&from);
    take16(&from);
    key.Event.KeyEvent.bKeyDown = (BOOL)take32(&from);
    key.Event.KeyEvent.wRepeatCount = (WORD)take16(&from);
    key.Event.KeyEvent.wVirtualKeyCode = (WORD)take16(&from);
    key.Event.KeyEvent.wVirtualScanCode = (WORD)take16(&from);
    key.Event.KeyEvent.uChar.UnicodeChar = (WCHAR)take16(&from);
    key.Event.KeyEvent.dwControlKeyState = take32(&from);
    if (!WriteConsoleInputW(keyboard, &key, 1, &typed)) break;
    count++;
  }
  return count;
}
static uint type_keys_here(struct flat keys) {
  HANDLE keyboard = CreateFileW(L"CONIN$", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, 0, OPEN_EXISTING, 0, 0);
  uint count;
  if (keyboard == INVALID_HANDLE_VALUE) return 0;
  count = type_keys(keyboard, keys);
  CloseHandle(keyboard);
  return count;
}

/** For the event, that it is some keys. */
#define KEYS 0xffffffff

/*
 * Before Windows XP, no program can go to the console of another one. Only who is there already can do all that: the one that has
 * started the shell and waits for its end. It is asked through a pipe: for an event and a group, or for keys.
 */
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
    if (ReadFile(pipe, asked, sizeof asked, &n, 0) && n >= 8) {
      struct flat keys;
      byte is_done;
      keys.data = asked + 8;
      keys.length = n - 8;
      is_done = (byte)(read32(asked) == KEYS ? type_keys_here(keys) * 20 == keys.length : press_here(read32(asked), read32(asked + 4)));
      WriteFile(pipe, &is_done, 1, &n, 0);
      FlushFileBuffers(pipe);
    }
    DisconnectNamedPipe(pipe);
  }
  return 0;
}

static uint ask_elsewhere(DWORD event, DWORD group, struct flat keys) {
  struct bytes asked = {0};
  byte is_done = 0;
  DWORD n;
  HANDLE pipe;
  if (!WaitNamedPipeW(pipe_of(elsewhere), 2000)) return fail(INVALID_HANDLE);
  pipe = CreateFileW(pipe_of(elsewhere), GENERIC_READ | GENERIC_WRITE, 0, 0, OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, 0);
  if (pipe == INVALID_HANDLE_VALUE) return fail_as_here();
  add32(&asked, event);
  add32(&asked, group);
  add(&asked, keys.data, keys.length);
  if (WriteFile(pipe, asked.all, asked.end, &n, 0)) ReadFile(pipe, &is_done, 1, &n, 0);
  CloseHandle(pipe);
  return is_done ? 1 : fail(GEN_FAILURE);
}

static uint attach_console(struct reader *from) {
  DWORD process = take32(from);
  TAKEN(from);
  if (go_to_console_of) return done(go_to_console_of(process));
  if (elsewhere) return fail(ACCESS_DENIED);
  if (!WaitNamedPipeW(pipe_of(process), 2000)) return fail(INVALID_PARAMETER);
  elsewhere = process;
  return 1;
}

static uint free_console(struct reader *from) {
  (void)from;
  if (!elsewhere) return done(FreeConsole());
  elsewhere = 0;
  return 1;
}

static uint generate_console_ctrl_event(struct reader *from) {
  static const struct flat nothing = {0, 0};
  DWORD event = take32(from), group = take32(from);
  if (event > CTRL_BREAK_EVENT) from->is_wrong = 1;
  TAKEN(from);
  return elsewhere ? ask_elsewhere(event, group, nothing) : done(press_here(event, group));
}

static uint write_console_input(struct reader *from) {
  HANDLE keyboard = handle_in(from);
  struct flat keys = take_flat(from);
  uint count = take32(from), typed;
  if (count > keys.length / 20) from->is_wrong = 1;
  TAKEN(from);
  keys.length = count * 20;
  if (number_of(keyboard) == ELSEWHERE) {
    if (!elsewhere || !ask_elsewhere(KEYS, 0, keys)) return fail(INVALID_HANDLE);
    typed = count;
  } else typed = type_keys(keyboard, keys);
  if (typed < count) return fail_as_here();
  put_number(typed);
  return 1;
}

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

/** The numbers of the processes there is a handle of here. Before Windows XP, nobody can say which process one is of. */
static struct {
  HANDLE handle;
  DWORD id;
} processes[1024];

/** The jobs there is a handle of here. */
static struct {
  HANDLE handle;
  /** Whether all in it is to end with this. */
  int ends_with_this;
  /** A process that could not be put into it, and stands for all it has started. */
  DWORD id;
} jobs[1024];

static void remember_process(HANDLE handle, DWORD id) {
  uint i;
  for (i = 0; i < COUNT(processes) && processes[i].handle; i++);
  if (i == COUNT(processes)) return;
  processes[i].handle = handle;
  processes[i].id = id;
}

/** Where `job` is, or a place for another one. */
static int place_of(HANDLE job) {
  int i;
  for (i = 0; i < (int)COUNT(jobs) && jobs[i].handle != job; i++);
  return i < (int)COUNT(jobs) ? i : -1;
}

static uint open_process(struct reader *from) {
  DWORD access = take32(from), inherits = take32(from), id = take32(from);
  HANDLE process;
  TAKEN(from);
  process = OpenProcess(access, (BOOL)inherits, id);
  if (!process) return fail_as_here();
  remember_process(process, id);
  return number_of(process);
}

static uint terminate_process(struct reader *from) {
  HANDLE process = handle_in(from);
  uint code = take32(from);
  TAKEN(from);
  return done(TerminateProcess(process, code));
}

static uint get_exit_code_process(struct reader *from) {
  HANDLE process = handle_in(from);
  DWORD code;
  TAKEN(from);
  if (!GetExitCodeProcess(process, &code)) return fail_as_here();
  put_number(code);
  return 1;
}

static uint resume_thread(struct reader *from) {
  HANDLE thread = handle_in(from);
  DWORD count;
  if (from->is_wrong) return fail_with_handle(INVALID_PARAMETER);
  count = ResumeThread(thread);
  if (count == NO_HANDLE) fail_as_here();
  return count;
}

static uint wait_for_single_object(struct reader *from) {
  HANDLE on = handle_in(from);
  DWORD milliseconds = take32(from), what;
  if (from->is_wrong) return fail_with_handle(INVALID_PARAMETER);
  what = WaitForSingleObject(on, milliseconds);
  if (what == WAIT_FAILED) fail_as_here();
  return what;
}

/** What somebody waits with: the function they have given, and its parameter. */
struct wait {
  uint callback, parameter;
};

/** Windows calls this in a thread of its own. */
static VOID CALLBACK say_waited(PVOID given, BOOLEAN is_late) {
  const struct wait *it = given;
  struct bytes message;
  byte room[16];
  message.all = room;
  message.room = sizeof room;
  begin(&message, it->callback);
  add32(&message, it->parameter);
  add(&message, &is_late, 1);
  finish(&message);
  write_message(message.all, message.end);
}

static uint register_wait_for_single_object(struct reader *from) {
  HANDLE on = handle_in(from), wait;
  struct wait *it = (struct wait *)(void *)more(sizeof *it);
  DWORD milliseconds, flags;
  it->callback = take32(from), it->parameter = take32(from);
  milliseconds = take32(from), flags = take32(from);
  if (it->callback > 0xffff) from->is_wrong = 1;
  TAKEN(from);
  if (!RegisterWaitForSingleObject(&wait, on, say_waited, it, milliseconds, flags)) return fail_as_here();
  put_number(number_of(wait));
  return 1;
}

static uint unregister_wait(struct reader *from) {
  HANDLE wait = handle_in(from);
  TAKEN(from);
  return done(UnregisterWait(wait));
}

static uint create_job_object(struct reader *from) {
  SECURITY_ATTRIBUTES security;
  struct flat given = take_flat(from), name = take_flat(from);
  HANDLE job;
  int at = place_of(0);
  TAKEN(from);
  if (at < 0) return fail(GEN_FAILURE);
  job = CreateJobObjectW(security_of(given, &security), pointer_to(name));
  if (!job) return fail_as_here();
  jobs[at].handle = job;
  jobs[at].ends_with_this = 0;
  jobs[at].id = 0;
  return number_of(job);
}

static uint set_information_job_object(struct reader *from) {
  HANDLE job = handle_in(from);
  uint which = take32(from);
  struct flat what = take_flat(from);
  uint length = take32(from);
  int at = place_of(job), is_done;
  if (length > what.length) from->is_wrong = 1;
  TAKEN(from);
  is_done = SetInformationJobObject(job, (JOBOBJECTINFOCLASS)which, (void *)what.data, length);
  if (at >= 0 && which == JobObjectExtendedLimitInformation && length >= 20) {
    jobs[at].ends_with_this = (read32(what.data + 16) & KILL_ON_CLOSE) != 0;
    /* Windows 2000 does not know that. There, it only happens if this gets to it. */
    if (jobs[at].ends_with_this) is_done = 1;
  }
  return done(is_done);
}

static uint assign_process_to_job_object(struct reader *from) {
  HANDLE job = handle_in(from), process = handle_in(from);
  int at = place_of(job);
  uint i;
  TAKEN(from);
  if (AssignProcessToJobObject(job, process)) return 1;
  /* Before Windows 8, a process that is in a job already cannot be put in another one. */
  for (i = 0; i < COUNT(processes) && processes[i].handle != process; i++);
  if (at < 0 || i == COUNT(processes) || jobs[at].id || GetLastError() != ERROR_ACCESS_DENIED) return fail_as_here();
  jobs[at].id = processes[i].id;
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

static uint terminate_job_object(struct reader *from) {
  HANDLE job = handle_in(from);
  uint code = take32(from);
  int at = place_of(job);
  TAKEN(from);
  if (!TerminateJobObject(job, code)) return fail_as_here();
  if (at >= 0 && jobs[at].id) kill_tree(jobs[at].id, 0);
  return 1;
}

static void close_job(int at) {
  if (jobs[at].ends_with_this) {
    TerminateJobObject(jobs[at].handle, 1);
    if (jobs[at].id) kill_tree(jobs[at].id, 0);
  }
  CloseHandle(jobs[at].handle);
  jobs[at].handle = 0;
}

static uint close_handle(struct reader *from) {
  HANDLE handle = handle_in(from);
  int at = place_of(handle);
  uint i;
  if (!handle) from->is_wrong = 1;
  TAKEN(from);
  if (number_of(handle) == ELSEWHERE) return 1;
  if (at >= 0) return close_job(at), 1;
  for (i = 0; i < COUNT(processes); i++) if (processes[i].handle == handle) processes[i].handle = 0;
  return done(CloseHandle(handle));
}

/** The process this connection is handed over to. It does nothing before it is resumed. */
static PROCESS_INFORMATION begun;

static uint create_process(struct reader *from) {
  struct flat application = take_flat(from), line = take_flat(from), of_process = take_flat(from), of_thread = take_flat(from);
  BOOL inherits = (BOOL)take32(from);
  DWORD flags = take32(from), thread;
  struct flat variables = take_flat(from), dir = take_flat(from), startup = take_flat(from);
  SECURITY_ATTRIBUTES security[2];
  PROCESS_INFORMATION it;
  STARTUPINFOW how;
  int is_ours;
  TAKEN(from);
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
    how.hStdInput = handle_in(from), how.hStdOutput = handle_in(from), how.hStdError = handle_in(from);
    TAKEN(from);
  }
  is_ours = how.dwFlags & STARTF_USESTDHANDLES && how.hStdOutput == channel_out;
  if (is_ours && !go_to_console_of && flags & CREATE_NEW_CONSOLE) {
    /* Then this has to be at its console: it is the only one that can press a key there. MSYS2 takes only one with a window for a terminal. */
    flags &= ~CREATE_NEW_CONSOLE;
    FreeConsole();
    AllocConsole();
    ShowWindow(GetConsoleWindow(), SW_HIDE);
  }
  /* Whatever has started this may ignore Ctrl+C, and that is inherited. */
  SetConsoleCtrlHandler(0, FALSE);
  if (is_ours) flags |= CREATE_SUSPENDED;
  if (!CreateProcessW(pointer_to(application), pointer_to(line), security_of(of_process, &security[0]), security_of(of_thread, &security[1]), inherits, flags, pointer_to(variables), pointer_to(dir), &how, &it)) return fail_as_here();
  remember_process(it.hProcess, it.dwProcessId);
  add32(&output, 16);
  add32(&output, number_of(it.hProcess)), add32(&output, number_of(it.hThread)), add32(&output, it.dwProcessId), add32(&output, it.dwThreadId);
  if (is_ours) {
    begun = it;
    is_handed_over = 1;
    SetConsoleCtrlHandler(ignore, TRUE);
    if (!go_to_console_of) CloseHandle(CreateThread(0, 0, press_when_asked, (void *)(ULONG_PTR)it.dwProcessId, 0, &thread));
  }
  return 1;
}

/**
 * This cannot become the process, as every one has a number of its own here, and an SSH server takes the
 * connection away once the one it has started is gone. So it waits.
 */
static void hand_over(void) {
  DWORD code = 1;
  ResumeThread(begun.hThread);
  CloseHandle(channel_in);
  CloseHandle(channel_out);
  WaitForSingleObject(begun.hProcess, INFINITE);
  GetExitCodeProcess(begun.hProcess, &code);
  ExitProcess(code);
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
  for (i = 0; i < COUNT(jobs); i++) if (jobs[i].handle) close_job((int)i);
  remove_made();
  ExitProcess(0);
}
