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

/** Puts a text into the output as Windows has it. */
static void put_text(const char *text) {
  struct bytes to = {0};
  const byte *c = (const byte *)text;
  while (*c) {
    uint n = *c < 0xc0 ? 1 : *c < 0xe0 ? 2 : *c < 0xf0 ? 3 : 4, code = n == 1 ? *c : *c & (0xff >> (n + 1));
    for (c++; --n && (*c & 0xc0) == 0x80; c++) code = code << 6 | (*c & 63);
    if (code < 0x10000) add16(&to, code);
    else add16(&to, 0xd800 + ((code - 0x10000) >> 10)), add16(&to, 0xdc00 + ((code - 0x10000) & 0x3ff));
  }
  add_flat(&output, to.all, to.end);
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

static uint get_environment_variable(struct flat name) {
  const char *value = value_of(narrow(name));
  if (!value) return fail(ENVVAR_NOT_FOUND);
  put_text(value);
  return 1;
}

/** There are no other names here. */
static uint get_short_path_name(struct flat path) {
  put_text(narrow(path));
  return 1;
}

/* ------------------------------------------------------------- files -- */

/** The folder for them, once anybody has asked, and what is in there: each with a 0. */
static char folder[4096];
static struct bytes files;

/** Only a name, and no way out of the folder. */
static const char *path_of(const char *name) {
  static char path[4096 + 256];
  const char *c;
  for (c = name; *c; c++) if (*c == '/') return 0;
  if (!*name || *name == '.') return 0;
  path[0] = 0;
  append(path, sizeof path, folder);
  append(path, sizeof path, "/");
  append(path, sizeof path, name);
  return path;
}

static int has_folder(void) {
  const char *all = value_of("TMPDIR");
  uint process = getpid(), i;
  for (i = 0; !folder[0] && i < 100; i++, process += 7919) {
    static const char name[] = "/jan-ssh-";
    struct bytes path = {0};
    char digits[12];
    uint at = sizeof digits, number = process;
    if (!all || !*all) all = "/tmp";
    do digits[--at] = '0' + number % 10;
    while (number /= 10);
    add(&path, all, length(all));
    add(&path, name, sizeof name - 1);
    add(&path, digits + at, sizeof digits - at);
    add(&path, "", 1);
    if (path.end < sizeof folder && !mkdir((char *)path.all, 0700)) append(folder, sizeof folder, (char *)path.all);
  }
  return folder[0];
}

static uint get_temp_folder(void) {
  if (!has_folder()) return fail_as_here();
  put_text(folder);
  return 1;
}

static uint save_file(struct flat given, struct flat content) {
  const char *name = narrow(given), *path;
  int file, is_there;
  if (!has_folder()) return fail_as_here();
  path = path_of(name);
  if (!path) return fail(INVALID_PARAMETER);
  file = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
  if (file < 0) return fail_as_here();
  add(&files, name, length(name) + 1);
  is_there = write_all(file, content.data, content.length) || fail_as_here();
  close(file);
  return is_there;
}

static uint delete_file(struct flat given) {
  const char *path = path_of(narrow(given));
  if (!path) return fail(INVALID_PARAMETER);
  return !unlink(path) || fail_as_here();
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
  int has_pipe;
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

static uint start_process(struct reader *from) {
  static const char exec[] = "exec \"$0\"", mark[] = "\1PIPE\1";
  struct flat application = take_flat(from), line = take_flat(from), variables, dir, startup;
  struct bytes script = {0};
  const char *program;
  char *whole, *rest, *c;
  uint how, i;
  /* There are no security descriptors here, no flags, and nothing that could not be inherited. */
  take_flat(from), take_flat(from), take32(from), take32(from);
  variables = take_flat(from), dir = take_flat(from), startup = take_flat(from);
  if (from->is_wrong) return fail(INVALID_PARAMETER);
  *from = reader_of(startup);
  take32(from), take_flat(from), take_flat(from), take_flat(from);
  for (how = i = 0; i < 8; i++) how = take32(from);
  take16(from), take16(from), take_flat(from);
  /* STARTF_USESTDHANDLES: they can only be those of this connection. */
  if (how & 0x100 && (take32(from) != (uint)-10 || take32(from) != (uint)-11)) return fail(INVALID_HANDLE);
  if (from->is_wrong) return fail(INVALID_PARAMETER);
  whole = narrow(line);
  /* The first word is the program again, or its only name. */
  while (*whole == ' ') whole++;
  c = *whole == '"' ? whole + 1 : whole;
  for (rest = c; *rest && *rest != (*whole == '"' ? '"' : ' '); rest++);
  if (*rest) *rest++ = 0;
  program = find(application.length ? narrow(application) : c);
  if (!program) return fail_as_here();
  if (dir.length && chdir(narrow(dir))) return fail(errno == EACCES ? ACCESS_DENIED : NOT_A_DIRECTORY);
  add(&script, exec, sizeof exec - 1);
  add(&script, " ", 1);
  while (*rest) {
    for (i = 0; i < sizeof mark - 1 && rest[i] == mark[i]; i++);
    if (i == sizeof mark - 1) add(&script, "3", 1), rest += i, next.has_pipe = 1;
    else add(&script, rest++, 1);
  }
  add(&script, "", 1);
  /* The arguments are as one would type them. */
  next.arguments[0] = "sh";
  next.arguments[1] = "-c";
  next.arguments[2] = (char *)script.all;
  next.arguments[3] = (char *)more(length(program) + 1);
  copy(next.arguments[3], program, length(program) + 1);
  next.environment = take_environment(variables);
  /* With a group of its own, by which it is found with all it starts. It may be the first of one already. */
  setsid();
  add32(&output, 16);
  add32(&output, 0), add32(&output, 0), add32(&output, getpid()), add32(&output, 0);
  is_handed_over = 1;
  return 1;
}

static void after_answer(void) {}

/** This becomes the process. */
static void hand_over(void) {
  int file = 3;
  if (next.has_pipe) {
    file = open("/dev/null", O_RDONLY, 0);
    dup2(0, 3);
    dup2(file, 0);
    file = 4;
  }
  dup2(1, 2);
  for (; file < 32; file++) close(file);
  signal(SIGPIPE, SIG_DFL);
  signal(SIGTERM, SIG_DFL);
  signal(SIGHUP, SIG_DFL);
  signal(SIGINT, SIG_DFL);
  signal(SIGQUIT, SIG_DFL);
  execve("/bin/sh", next.arguments, next.environment);
  write_all(2, "There is no /bin/sh.\n", 21);
  _exit(127);
}

/** Those that are to end with this. */
static int watched[4096];

static uint watch_process(uint process, int is_on) {
  uint i;
  for (i = 0; i < COUNT(watched); i++) if (watched[i] == (int)process) watched[i] = 0;
  for (i = 0; i < COUNT(watched) && watched[i]; i++);
  if (!is_on) return 1;
  if (i == COUNT(watched) || process < 2) return fail(INVALID_PARAMETER);
  watched[i] = (int)process;
  return 1;
}

/** The signals those keys stand for at a terminal. There is none here, so nobody would read others. */
static uint generate_console_ctrl_event(uint process, uint event) {
  if (process < 2 || event > 1) return fail(INVALID_PARAMETER);
  return !kill(-(int)process, event ? SIGQUIT : SIGINT) || fail_as_here();
}

static uint terminate_process(uint process, uint code, int is_tree, uint milliseconds) {
  int whom = is_tree ? -(int)process : (int)process;
  uint waited;
  (void)code;
  if (process < 2) return fail(INVALID_PARAMETER);
  if (kill(whom, SIGKILL) && errno != ESRCH) return fail_as_here();
  for (waited = 0; !kill(whom, 0); waited += 10) {
    if (waited >= milliseconds) return fail(TIMED_OUT);
    poll(0, 0, 10);
  }
  return 1;
}

static int bridge(int arguments) {
  static const struct flat nothing = {0, 0};
  uint i;
  if (arguments > 1) return write_all(1, "ssh-bridge 1\n", 13), 0;
  signal(SIGPIPE, SIG_IGN);
  /* It ends by itself when the connection does, and then takes with it whatever is to go. */
  signal(SIGTERM, SIG_IGN);
  signal(SIGHUP, SIG_IGN);
  say_hello(getpid(), nothing);
  listen_to_jan();
  for (i = 0; i < COUNT(watched); i++) if (watched[i] > 1) kill(-watched[i], SIGKILL);
  for (i = 0; i < files.end; i += length((char *)files.all + i) + 1) unlink(path_of((char *)files.all + i));
  if (folder[0]) rmdir(folder);
  return 0;
}

#ifndef BARE
int main(int count, char **arguments, char **all) {
  (void)arguments;
  environment = all;
  return bridge(count);
}
#endif
