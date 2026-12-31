/*
 * For everything but Windows. With BARE, no library is used but what is in linux.c or macos.c, so
 * that it runs on systems of any age.
 */

#if !defined(BARE)
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>
static byte *more(uint size) {
  byte *all = malloc(size);
  if (!all) _exit(126);
  return all;
}
#elif defined(__linux__)
#include "linux.c"
#else
#include "macos.c"
#endif

static char **environment;

static int write_all(int file, const void *bytes, uint count) {
  const byte *from = bytes;
  while (count) {
    long n = write(file, from, count);
    if (n <= 0) return 0;
    from += n;
    count -= n;
  }
  return 1;
}
static void write_message(const byte *bytes, uint count) { write_all(1, bytes, count); }

static int read_all(byte *to, uint count) {
  while (count) {
    long n = read(0, to, count);
    if (n <= 0) return 0;
    to += n;
    count -= n;
  }
  return 1;
}

/** What Windows would call what has just gone wrong. */
static uint fail_as_here(void) {
  switch (errno) {
    case ENOENT:
      return fail(FILE_NOT_FOUND);
    case ENOTDIR:
      return fail(PATH_NOT_FOUND);
    case EEXIST:
      return fail(ALREADY_EXISTS);
    case EACCES:
      return fail(ACCESS_DENIED);
    case ENOSPC:
      return fail(DISK_FULL);
    case ESRCH:
      return fail(INVALID_PARAMETER);
    default:
      return fail(GEN_FAILURE);
  }
}

/* ------------------------------------------------------------- texts -- */

static uint length(const char *text) {
  uint n = 0;
  while (text[n]) n++;
  return n;
}

/** A text of Windows as it is written here. It ends where it does, or with a 0. */
static char *narrow(struct flat text) {
  struct bytes to = {0};
  uint i;
  for (i = 0; i + 1 < text.length; i += 2) {
    uint c = read16(text.data + i), low, n;
    byte all[4];
    if (!c) break;
    if (c >= 0xd800 && c < 0xdc00 && i + 3 < text.length && (low = read16(text.data + i + 2)) >= 0xdc00 && low < 0xe000) c = 0x10000 + ((c - 0xd800) << 10) + (low - 0xdc00), i += 2;
    n = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    if (n == 1) all[0] = (byte)c;
    else {
      uint k;
      for (k = n - 1; k; k--) all[k] = (byte)(0x80 | (c & 63)), c >>= 6;
      all[0] = (byte)((0xf0 << (4 - n)) | c);
    }
    add(&to, all, n);
  }
  add(&to, "", 1);
  return (char *)to.all;
}

/** What a function writes as a text, if there is room for it, and how much that is or would take. */
static uint give_text(const char *text, uint room) {
  struct bytes to = {0};
  const byte *c = (const byte *)text;
  while (*c) {
    uint n = *c < 0xc0 ? 1 : *c < 0xe0 ? 2 : *c < 0xf0 ? 3 : 4, code = n == 1 ? *c : *c & (0xff >> (n + 1));
    for (c++; --n && (*c & 0xc0) == 0x80; c++) code = code << 6 | (*c & 63);
    if (code < 0x10000) add16(&to, code);
    else add16(&to, 0xd800 + ((code - 0x10000) >> 10)), add16(&to, 0xdc00 + ((code - 0x10000) & 0x3ff));
  }
  if (to.end / 2 < room) return add_flat(&output, to.all, to.end), to.end / 2;
  add32(&output, 0);
  return to.end / 2 + 1;
}

/** Puts `rest` at the end of `text`, which has room for `room` characters. */
static void append(char *text, uint room, const char *rest) {
  uint n = length(text), count = length(rest);
  if (n + count + 1 > room) count = room - n - 1;
  copy(text + n, rest, count);
  text[n + count] = 0;
}

static const char *value_of(const char *name) {
  uint n = length(name), i, k;
  for (i = 0; environment[i]; i++) {
    for (k = 0; k < n && environment[i][k] == name[k]; k++);
    if (k == n && environment[i][k] == '=') return environment[i] + n + 1;
  }
  return 0;
}

static uint get_environment_variable(struct reader *from) {
  const char *value = value_of(narrow(take_flat(from)));
  uint room = take32(from);
  TAKEN(from);
  return value ? give_text(value, room) : fail(ENVVAR_NOT_FOUND);
}

/* ----------------------------------------------------------- handles -- */

/** Those of files are what they are here. These are for all others, and come after them. */
#define OTHERS 1024
enum { NOTHING, PROCESS, JOB };
static struct {
  int what;
  /** Its number, or that of the first one in the job, which has a group with all it starts. */
  int process;
  /** Whether all in the job is to end with this. */
  int ends_with_this;
} others[4096];

/** The connection. Nobody else has these numbers: there is always something at 0 to 2. */
#define CHANNEL_IN 3
#define CHANNEL_OUT 4
#define CHANNEL_ERR 5
/** The files that the process this becomes gets as well. */
static byte is_inherited[OTHERS];

static uint new_handle(int what, int process) {
  uint i;
  for (i = 0; i < COUNT(others) && others[i].what; i++);
  if (i == COUNT(others)) return fail(GEN_FAILURE);
  others[i].what = what;
  others[i].process = process;
  others[i].ends_with_this = 0;
  return OTHERS + i;
}

/** Where it is, if it is one of these. */
static int place_of(uint handle, int what) {
  uint i = handle - OTHERS;
  return i < COUNT(others) && others[i].what == what ? (int)i : -1;
}
static int is_file(uint handle) { return handle > 2 && handle < OTHERS; }

static uint get_std_handle(struct reader *from) {
  uint which = take32(from);
  if (which == (uint)-10) return CHANNEL_IN;
  if (which == (uint)-11) return CHANNEL_OUT;
  if (which == (uint)-12) return CHANNEL_ERR;
  return fail_with_handle(INVALID_HANDLE);
}

static uint set_handle_information(struct reader *from) {
  uint handle = take32(from), mask = take32(from), flags = take32(from);
  TAKEN(from);
  if (!is_file(handle)) return fail(INVALID_HANDLE);
  /* HANDLE_FLAG_INHERIT is all there is here. */
  if (mask & 1) is_inherited[handle] = flags & 1;
  return 1;
}

/** Ends all that is in a job. */
static int end_job(int at) {
  int process = others[at].process;
  return !process || !kill(-process, SIGKILL) || errno == ESRCH;
}

static uint close_handle(struct reader *from) {
  uint handle = take32(from);
  int at;
  TAKEN(from);
  if (is_file(handle)) {
    is_inherited[handle] = 0;
    return !close((int)handle) || fail(INVALID_HANDLE);
  }
  at = place_of(handle, JOB);
  if (at >= 0 && others[at].ends_with_this) end_job(at);
  if (at < 0) at = place_of(handle, PROCESS);
  if (at < 0) return fail(INVALID_HANDLE);
  others[at].what = NOTHING;
  return 1;
}

/* --------------------------------------------------- files and folders -- */

static uint get_temp_path(struct reader *from) {
  const char *all = value_of("TMPDIR");
  uint room = take32(from), n;
  char *path;
  TAKEN(from);
  if (!all || !*all) all = "/tmp";
  n = length(all);
  path = (char *)more(n + 2);
  path[0] = 0;
  append(path, n + 2, all);
  if (path[n - 1] != '/') append(path, n + 2, "/");
  return give_text(path, room);
}

static int remove_file(struct flat name) { return !unlink(narrow(name)); }
static int remove_folder(struct flat name) { return !rmdir(narrow(name)); }

/** It is for nobody but the user. */
static uint create_directory(struct reader *from) {
  struct flat name = take_flat(from);
  take_flat(from);
  TAKEN(from);
  if (mkdir(narrow(name), 0700)) return fail_as_here();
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

static int is_same(const char *a, const char *b) {
  while (*a && *a == *b) a++, b++;
  return *a == *b;
}

static uint create_file(struct reader *from) {
  /* CREATE_NEW, CREATE_ALWAYS, OPEN_EXISTING, OPEN_ALWAYS and TRUNCATE_EXISTING. */
  static const int ways[] = {O_CREAT | O_EXCL, O_CREAT | O_TRUNC, 0, O_CREAT, O_TRUNC};
  struct flat name = take_flat(from);
  uint access = take32(from), way, flags;
  const char *path = narrow(name);
  int file;
  take32(from), take_flat(from);
  way = take32(from) - 1, flags = take32(from), take32(from);
  if (from->is_wrong || way >= COUNT(ways)) return fail_with_handle(INVALID_PARAMETER);
  /* There are no consoles here. */
  if (is_same(path, "CONIN$")) return fail_with_handle(CALL_NOT_IMPLEMENTED);
  if (is_same(path, "NUL")) path = "/dev/null";
  /* GENERIC_READ and GENERIC_WRITE */
  file = open(path, ways[way] | (!(access & 0x40000000) ? O_RDONLY : access & 0x80000000 ? O_RDWR : O_WRONLY), 0600);
  if (file < 0) return fail_as_here(), NO_HANDLE;
  if (file >= OTHERS) return close(file), fail_with_handle(GEN_FAILURE);
  if (flags & TEMPORARY) remember_made(name, 0);
  is_inherited[file] = 0;
  return (uint)file;
}

static uint write_file(struct reader *from) {
  uint file = take32(from), count;
  struct flat content = take_flat(from);
  count = take32(from), take_flat(from);
  if (count > content.length) from->is_wrong = 1;
  TAKEN(from);
  if (!is_file(file)) return fail(INVALID_HANDLE);
  if (!write_all((int)file, content.data, count)) return fail_as_here();
  put_number(count);
  return 1;
}

/* --------------------------------------------------------- processes -- */

/** Where the program is, if it is anywhere: a path, or in one of the folders for programs. */
static const char *find(const char *name) {
  static char found[4096];
  const char *all = value_of("PATH"), *c;
  for (c = name; *c; c++) if (*c == '/') return access(name, X_OK) ? 0 : name;
  if (!all || !*name) return errno = ENOENT, (char *)0;
  while (*all) {
    uint n = 0;
    while (all[n] && all[n] != ':') n++;
    if (n + length(name) + 2 < sizeof found) {
      copy(found, all, n);
      found[n] = 0;
      append(found, sizeof found, n ? "/" : "./");
      append(found, sizeof found, name);
      if (!access(found, X_OK)) return found;
    }
    all += all[n] ? n + 1 : n;
  }
  errno = ENOENT;
  return 0;
}

/** What this is going to be. */
static struct {
  char *arguments[5];
  char **environment;
  uint files[3];
} next;

/** The environment as it is here: one text after the other, each with a 0. */
static char **take_environment(struct flat all) {
  uint count = 0, i, begun = 0;
  char **to;
  if (!all.length) return environment;
  for (i = 0; i + 1 < all.length; i += 2) count += !read16(all.data + i);
  to = (char **)(void *)more((count + 2) * sizeof *to);
  for (count = i = 0; i + 1 < all.length; i += 2) {
    struct flat one;
    if (read16(all.data + i)) continue;
    one.data = all.data + begun;
    one.length = i - begun;
    begun = i + 2;
    if (one.length) to[count++] = narrow(one);
  }
  to[count] = 0;
  return to;
}

/** There are no security descriptors here, and no flags. */
static uint create_process(struct reader *from) {
  static const char exec[] = "exec \"$0\" ";
  struct flat application = take_flat(from), line = take_flat(from), variables, dir, startup;
  struct bytes script = {0};
  const char *program;
  char *whole, *rest, *c;
  uint how, i;
  take_flat(from), take_flat(from), take32(from), take32(from);
  variables = take_flat(from), dir = take_flat(from), startup = take_flat(from);
  TAKEN(from);
  *from = reader_of(startup);
  take32(from), take_flat(from), take_flat(from), take_flat(from);
  for (how = i = 0; i < 8; i++) how = take32(from);
  take16(from), take16(from), take_flat(from);
  for (i = 0; i < 3; i++) next.files[i] = take32(from);
  TAKEN(from);
  /* STARTF_USESTDHANDLES. As this becomes the process, that has to have the connection. */
  if (!(how & 0x100) || next.files[1] != CHANNEL_OUT || !is_file(next.files[0]) || !is_file(next.files[2])) return fail(INVALID_HANDLE);
  whole = narrow(line);
  /* The first word is the program again, or its only name. */
  while (*whole == ' ') whole++;
  c = *whole == '"' ? whole + 1 : whole;
  for (rest = c; *rest && *rest != (*whole == '"' ? '"' : ' '); rest++);
  if (*rest) *rest++ = 0;
  program = find(application.length ? narrow(application) : c);
  if (!program) return fail_as_here();
  if (dir.length && chdir(narrow(dir))) return fail(errno == EACCES ? ACCESS_DENIED : NOT_A_DIRECTORY);
  /* The arguments are as one would type them. */
  add(&script, exec, sizeof exec - 1);
  add(&script, rest, length(rest) + 1);
  next.arguments[0] = "sh";
  next.arguments[1] = "-c";
  next.arguments[2] = (char *)script.all;
  next.arguments[3] = (char *)more(length(program) + 1);
  copy(next.arguments[3], program, length(program) + 1);
  next.environment = take_environment(variables);
  add32(&output, 16);
  add32(&output, 0), add32(&output, 0), add32(&output, getpid()), add32(&output, 0);
  is_handed_over = 1;
  return 1;
}

/** This becomes the process. */
static void hand_over(void) {
  int i;
  for (i = 0; i < 3; i++) dup2((int)next.files[i], i);
  /* What it has there, it has only there. */
  for (i = 0; i < 3; i++) is_inherited[next.files[i]] = 0;
  for (i = 3; i < 64; i++) if (!is_inherited[i]) close(i);
  signal(SIGPIPE, SIG_DFL);
  signal(SIGTERM, SIG_DFL);
  signal(SIGHUP, SIG_DFL);
  signal(SIGINT, SIG_DFL);
  signal(SIGQUIT, SIG_DFL);
  execve("/bin/sh", next.arguments, next.environment);
  write_all(2, "There is no /bin/sh.\n", 21);
  _exit(127);
}

static uint open_process(struct reader *from) {
  int process;
  take32(from), take32(from), process = (int)take32(from);
  if (process < 2) from->is_wrong = 1;
  TAKEN(from);
  return kill(process, 0) ? fail_as_here() : new_handle(PROCESS, process);
}

static uint terminate_process(struct reader *from) {
  int at = place_of(take32(from), PROCESS);
  take32(from);
  TAKEN(from);
  if (at < 0) return fail(INVALID_HANDLE);
  return !kill(others[at].process, SIGKILL) || fail_as_here();
}

/** WAIT_OBJECT_0, or WAIT_TIMEOUT. */
static uint wait_for_single_object(struct reader *from) {
  int at = place_of(take32(from), PROCESS);
  uint milliseconds = take32(from), waited;
  if (from->is_wrong) return fail_with_handle(INVALID_PARAMETER);
  if (at < 0) return fail_with_handle(INVALID_HANDLE);
  for (waited = 0; !kill(others[at].process, 0); waited += 10) {
    if (waited >= milliseconds) return 258;
    poll(0, 0, 10);
  }
  return 0;
}

/* Every ssh-bridge has a group of its own, with all that is started by what it becomes. So that is what a job is here. */

static uint create_job_object(struct reader *from) {
  take_flat(from), take_flat(from);
  TAKEN(from);
  return new_handle(JOB, 0);
}

static uint set_information_job_object(struct reader *from) {
  int at = place_of(take32(from), JOB);
  uint which = take32(from), flags;
  struct flat what = take_flat(from);
  struct reader in = reader_of(what);
  take32(from);
  take(&in, 16), flags = take32(&in);
  if (which != 9 || in.is_wrong) from->is_wrong = 1;
  TAKEN(from);
  if (at < 0) return fail(INVALID_HANDLE);
  others[at].ends_with_this = flags & KILL_ON_CLOSE;
  return 1;
}

static uint assign_process_to_job_object(struct reader *from) {
  int job = place_of(take32(from), JOB), at = place_of(take32(from), PROCESS);
  TAKEN(from);
  if (job < 0 || at < 0) return fail(INVALID_HANDLE);
  /* It is the first one of its group, or there is another one in there already. */
  if (others[job].process || kill(-others[at].process, 0)) return fail(ACCESS_DENIED);
  others[job].process = others[at].process;
  return 1;
}

static uint terminate_job_object(struct reader *from) {
  int at = place_of(take32(from), JOB);
  take32(from);
  TAKEN(from);
  if (at < 0) return fail(INVALID_HANDLE);
  return end_job(at) || fail_as_here();
}

/* There are no consoles here, but signals for the same keys. All who would be at the console are in the group. */
static int console;

static uint attach_console(struct reader *from) {
  int process = (int)take32(from);
  if (process < 2) from->is_wrong = 1;
  TAKEN(from);
  if (console) return fail(ACCESS_DENIED);
  if (kill(-process, 0)) return fail_as_here();
  console = process;
  return 1;
}

static uint free_console(struct reader *from) {
  (void)from;
  if (!console) return fail(INVALID_PARAMETER);
  console = 0;
  return 1;
}

static uint generate_console_ctrl_event(struct reader *from) {
  uint event = take32(from);
  int group = (int)take32(from);
  if (event > 1) from->is_wrong = 1;
  TAKEN(from);
  if (!console) return fail(INVALID_HANDLE);
  return !kill(-(group > 1 ? group : console), event ? SIGQUIT : SIGINT) || fail_as_here();
}

static int bridge(int arguments) {
  static const struct flat nothing = {0, 0};
  uint i;
  if (arguments > 1) return write_all(1, "ssh-bridge 1\n", 13), 0;
  signal(SIGPIPE, SIG_IGN);
  /* It ends by itself when the connection does, and then takes with it whatever is to go. */
  signal(SIGTERM, SIG_IGN);
  signal(SIGHUP, SIG_IGN);
  dup2(0, CHANNEL_IN), dup2(1, CHANNEL_OUT), dup2(2, CHANNEL_ERR);
  /* With a group of its own, by which it is found with all it starts. It may be the first of one already. */
  setsid();
  say_hello(getpid(), nothing);
  listen_to_jan();
  for (i = 0; i < COUNT(others); i++) if (others[i].what == JOB && others[i].ends_with_this) end_job((int)i);
  remove_made();
  return 0;
}

#ifndef BARE
int main(int count, char **arguments, char **all) {
  (void)arguments;
  environment = all;
  return bridge(count);
}
#endif
