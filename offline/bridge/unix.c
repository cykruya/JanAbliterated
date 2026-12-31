/* For Linux, without any library, and for macOS, whose programs have to use that of the system. */

#ifdef __linux__
#include "linux.c"
#else
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/stat.h>
#include <unistd.h>
#include <stdlib.h>
static char *more(uint size) {
  char *all = malloc(size);
  if (!all) _exit(126);
  return all;
}
#endif

static char **environment;

static void write_all(int file, const char *bytes, uint count) {
  while (count) {
    long n = write(file, bytes, count);
    if (n <= 0) return;
    bytes += n;
    count -= n;
  }
}
static void write_message(const char *bytes, uint count) { write_all(1, bytes, count); }

static int read_all(char *to, uint count) {
  while (count) {
    long n = read(0, to, count);
    if (n <= 0) return 0;
    to += n;
    count -= n;
  }
  return 1;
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
  return "";
}

static void say_variable(uint number, const char *name) { say_text(number, value_of(name)); }
/** There are no other names for it here. */
static void say_short(uint number, const char *path) { say_text(number, path); }

/* ------------------------------------------------------------- files -- */

/** The folder for them, once anybody has asked, and what is in there: each with a 0. */
static char folder[4096];
static struct bytes files;

static const char *path_of(const char *name) {
  static char path[4096 + 256];
  path[0] = 0;
  append(path, sizeof path, folder);
  append(path, sizeof path, "/");
  append(path, sizeof path, name);
  return path;
}

static int has_folder(void) {
  const char *all = value_of("TMPDIR");
  uint process = getpid();
  int i;
  for (i = 0; !folder[0] && i < 100; i++, process += 7919) {
    struct bytes path = {0};
    if (!*all) all = "/tmp";
    add(&path, all, length(all));
    add(&path, "/jan-ssh-", 9);
    add_number(&path, process);
    add(&path, "", 1);
    if (path.end < sizeof folder && !mkdir(path.all, 0700)) append(folder, sizeof folder, path.all);
  }
  return folder[0];
}

static void say_folder(uint number) {
  if (has_folder()) say_text(number, folder);
  else say_wrong(number, "failed", "There is no folder for temporary files.");
}

static void write_file(uint number, const char *name, struct part content) {
  const char *left = content.bytes;
  int file = has_folder() ? open(path_of(name), O_WRONLY | O_CREAT | O_TRUNC, 0600) : -1;
  if (file < 0) { say_wrong(number, "failed", "The file cannot be written."); return; }
  add(&files, name, length(name) + 1);
  while (left < content.bytes + content.length) {
    long n = write(file, left, content.bytes + content.length - left);
    if (n <= 0) break;
    left += n;
  }
  close(file);
  if (left < content.bytes + content.length) say_wrong(number, "failed", "There is no space left for the file.");
  else say_ok(number);
}

static void delete_file(uint number, const char *name) {
  if (folder[0]) unlink(path_of(name));
  say_ok(number);
}

/* ------------------------------------------------------------ shells -- */

/** Where the program is, if it is anywhere: a path, or in one of the folders for programs. */
static const char *find(const char *name) {
  static char found[4096];
  const char *all = value_of("PATH"), *c;
  for (c = name; *c; c++) if (*c == '/') return access(name, X_OK) ? 0 : name;
  if (!*name) return 0;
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
  return 0;
}

/** This becomes the shell. */
static void start_shell(uint number, struct part *part) {
  static const char begin[] = "exec \"$0\" ";
  const char *program = find(part[0].bytes);
  char *arguments[5];
  struct bytes script = {0};
  int file;
  if (!program) { say_wrong(number, "missing", part[0].bytes); return; }
  if (chdir(part[2].bytes)) { say_wrong(number, "failed", "Its folder cannot be used."); return; }
  if (put_pipe(&part[1], "3")) {
    file = open("/dev/null", O_RDONLY, 0);
    dup2(0, 3);
    dup2(file, 0);
    file = 4;
  } else file = 3;
  dup2(1, 2);
  for (; file < 32; file++) close(file);
  /* The arguments are as one would type them. */
  add(&script, begin, sizeof begin - 1);
  add(&script, part[1].bytes, part[1].length + 1);
  arguments[0] = "sh";
  arguments[1] = "-c";
  arguments[2] = script.all;
  arguments[3] = (char *)program;
  arguments[4] = 0;
  /* With a group of its own, by which it is found with all it starts. It may be the first of one already. */
  setsid();
  signal(SIGPIPE, SIG_DFL);
  signal(SIGTERM, SIG_DFL);
  signal(SIGHUP, SIG_DFL);
  signal(SIGINT, SIG_DFL);
  signal(SIGQUIT, SIG_DFL);
  say_ok(number);
  execve("/bin/sh", arguments, environment);
  write_all(2, "There is no /bin/sh.\n", 21);
  _exit(127);
}

/** Those that are to end with this. */
static int watched[4096];

static void watch(uint number, uint process, int is_on) {
  uint i;
  for (i = 0; i < COUNT(watched); i++) if (watched[i] == (int)process) watched[i] = 0;
  for (i = 0; i < COUNT(watched) && watched[i]; i++);
  if (!is_on) ;
  else if (i < COUNT(watched)) watched[i] = (int)process;
  else { say_wrong(number, "failed", "There are too many of them."); return; }
  say_ok(number);
}

/** The signals those keys stand for at a terminal. There is none here at which anybody would read keys. */
static void press(uint number, uint process, const char *what, struct part keys) {
  int signal = is_same(what, "ctrl-c") ? SIGINT : is_same(what, "ctrl-break") ? SIGQUIT : 0;
  (void)keys;
  if (!signal) { say_wrong(number, "unknown", what); return; }
  if (process < 2 || kill(-(int)process, signal)) { say_wrong(number, "failed", "There is no such process."); return; }
  say_ok(number);
}

static void kill_shell(uint number, uint process, uint milliseconds) {
  uint waited;
  if (process < 2) { say_wrong(number, "failed", "There is no such process."); return; }
  kill(-(int)process, SIGKILL);
  for (waited = 0; !kill(-(int)process, 0); waited += 10) {
    if (waited >= milliseconds) { say_wrong(number, "failed", "It is still there."); return; }
    poll(0, 0, 10);
  }
  say_ok(number);
}

static int bridge(int arguments) {
  uint i;
  if (arguments > 1) return write_all(1, PROTOCOL "\n", sizeof PROTOCOL), 0;
  signal(SIGPIPE, SIG_IGN);
  /* It ends by itself when the connection does, and then takes with it whatever is to go. */
  signal(SIGTERM, SIG_IGN);
  signal(SIGHUP, SIG_IGN);
  say_hello(getpid(), 0);
  listen();
  for (i = 0; i < COUNT(watched); i++) if (watched[i] > 1) kill(-watched[i], SIGKILL);
  for (i = 0; i < files.end; i += length(files.all + i) + 1) unlink(path_of(files.all + i));
  if (folder[0]) rmdir(folder);
  return 0;
}

#ifndef __linux__
int main(int count, char **arguments, char **all) {
  (void)arguments;
  environment = all;
  return bridge(count);
}
#endif
