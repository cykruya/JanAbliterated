/* For Linux, without any library, and for macOS, whose programs have to use that of the system. */

#ifdef __linux__
#include "linux.c"
#else
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <unistd.h>
#include <stdlib.h>
static char *more(uint size) { return malloc(size); }
#endif

/** How long a shell has for ending by itself when it is no longer needed. */
#define LEAVE 2000

static char **environment;
/** The folder for files, once there is one. */
static char folder[4096];

static struct bytes input;
static int input_ends;
/** To the shell, from whoever waits for its end, and the process it is. */
static int to_shell = -1, news = -1;
static int shell;

static void write_all(int file, const char *bytes, uint count) {
  while (count) {
    long n = write(file, bytes, count);
    if (n <= 0) return;
    bytes += n;
    count -= n;
  }
}

static void say(const char *word, const char *rest) {
  static struct bytes line;
  line.first = line.end = 0;
  add(&line, "\1", 1);
  add(&line, word, length(word));
  if (*rest) add(&line, " ", 1);
  add(&line, rest, length(rest));
  add(&line, "\n", 1);
  write_all(2, line.all, line.end);
}

/** Puts `rest` at the end of `text`, which has room for `room` characters. */
static void append(char *text, uint room, const char *rest) {
  uint n = length(text), count = length(rest);
  if (n + count + 1 > room) count = room - n - 1;
  copy(text + n, rest, count);
  text[n + count] = 0;
}

static void append_number(char *text, uint room, uint number) {
  char digits[12];
  uint at = sizeof digits - 1;
  digits[at] = 0;
  do digits[--at] = '0' + number % 10;
  while (number /= 10);
  append(text, room, digits + at);
}

static const char *value_of(const char *name) {
  uint n = length(name), i, k;
  for (i = 0; environment[i]; i++) {
    for (k = 0; k < n && environment[i][k] == name[k]; k++);
    if (k == n && environment[i][k] == '=') return environment[i] + n + 1;
  }
  return "";
}

static void say_value(const char *name) {
  /* One line, whatever is in there. */
  static char value[65536];
  uint i;
  value[0] = 0;
  append(value, sizeof value, value_of(name));
  for (i = 0; value[i]; i++) if (value[i] == '\n') value[i] = ' ';
  say("value", value);
}

/** There are no other names for it here. */
static void say_path(const char *path) { say("value", path); }

static const char *path_of(const char *name) {
  static char path[4096 + 256];
  path[0] = 0;
  append(path, sizeof path, folder);
  append(path, sizeof path, "/");
  append(path, sizeof path, name);
  return path;
}

static void write_file(const char *name, struct part content) {
  int file = open(path_of(name), O_WRONLY | O_CREAT | O_TRUNC, 0600);
  if (file < 0) return;
  write_all(file, content.bytes, content.length);
  close(file);
}

static void delete_file(const char *name) { unlink(path_of(name)); }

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

static int start_shell(const char *name, struct part line, const char *where) {
  static const char begin[] = "exec \"$0\" ";
  const char *program = find(name);
  char *arguments[5];
  struct bytes script = {0};
  int in[2], end[2], has_number, waiter;
  if (!program) return say("missing", ""), 0;
  if (chdir(where)) return say("failed", "Its folder cannot be used."), 0;
  if (pipe(in) || pipe(end)) return say("failed", "There are too many open files."), 0;
  has_number = put_number(&line, "3");
  /* The arguments are as one would type them. */
  add(&script, begin, sizeof begin - 1);
  add(&script, line.bytes, line.length + 1);
  arguments[0] = "sh";
  arguments[1] = "-c";
  arguments[2] = script.all;
  arguments[3] = (char *)program;
  arguments[4] = 0;
  waiter = fork();
  if (waiter < 0) return say("failed", "There are too many processes."), 0;
  if (!waiter) {
    /* This one does nothing but wait for the shell. That is the only way to hear of its end that needs no signal. */
    int code, pid = fork();
    if (!pid) {
      int nothing = open("/dev/null", O_RDONLY, 0), keep = has_number ? 3 : 0;
      /* A session of its own: it has no terminal then, and Ctrl+C is for it and what it starts, and nobody else. */
      setsid();
      /* In an order in which none of them takes the place of another. */
      in[0] = fcntl(in[0], F_DUPFD, 10);
      if (has_number) dup2(nothing, 0);
      dup2(in[0], keep);
      dup2(1, 2);
      for (code = has_number ? 4 : 3; code < 32; code++) close(code);
      signal(SIGPIPE, SIG_DFL);
      signal(SIGTERM, SIG_DFL);
      signal(SIGHUP, SIG_DFL);
      signal(SIGINT, SIG_DFL);
      signal(SIGQUIT, SIG_DFL);
      execve("/bin/sh", arguments, environment);
      _exit(127);
    }
    for (code = 0; code < 3; code++) close(code);
    close(in[0]);
    close(in[1]);
    write_all(end[1], (char *)&pid, sizeof pid);
    code = 0;
    if (pid > 0) waitpid(pid, &code, 0);
    code = code & 127 ? 128 + (code & 127) : (code >> 8) & 255;
    write_all(end[1], (char *)&code, sizeof code);
    _exit(0);
  }
  close(in[0]);
  close(end[1]);
  to_shell = in[1];
  news = end[0];
  fcntl(to_shell, F_SETFL, O_NONBLOCK);
  /* What a command starts is not to keep the input of the shell open. */
  fcntl(to_shell, F_SETFD, FD_CLOEXEC);
  if (read(news, (char *)&shell, sizeof shell) != sizeof shell || shell <= 0) return say("failed", "There are too many processes."), 0;
  say("ready", "");
  return 1;
}

static void give(const char *bytes, uint count) {
  if (!input_ends) add(&input, bytes, count);
}

static void end_input(void) { input_ends = 1; }

/* The signals those keys stand for at a terminal. */
static void press_ctrl_c(void) { kill(-shell, SIGINT); }
static void press_ctrl_break(void) { kill(-shell, SIGQUIT); }

/** There is no terminal at which anybody would read them. */
static void type_keys(struct part keys) { (void)keys; }

static void kill_shell(void) { kill(-shell, SIGKILL); }

static void make_folder(void) {
  const char *all = value_of("TMPDIR");
  uint number = getpid();
  int i;
  for (i = 0; i < 100; i++, number += 7919) {
    folder[0] = 0;
    append(folder, sizeof folder - 64, *all ? all : "/tmp");
    append(folder, sizeof folder, "/jan-ssh-");
    append_number(folder, sizeof folder, number);
    if (!mkdir(folder, 0700)) return;
  }
  folder[0] = 0;
}

static int bridge(void) {
  static char bytes[65536];
  int is_open = 1, code = 0;
  char number[16];
  signal(SIGPIPE, SIG_IGN);
  /* It ends by itself when the channel does, and then takes its files with it. */
  signal(SIGTERM, SIG_IGN);
  signal(SIGHUP, SIG_IGN);
  make_folder();
  if (!folder[0]) return write_all(2, "There is no folder for temporary files.\n", 40), 1;
  say("hello", folder);
  for (;;) {
    /* From the channel, from who waits for the shell, and to the shell. */
    struct pollfd on[3];
    int channel = -1, end = -1, to = -1;
    uint count = 0;
    long n;
    if (to_shell >= 0 && input_ends && input.first == input.end) {
      close(to_shell);
      to_shell = -1;
    }
    if (is_open) channel = count++, on[channel].fd = 0, on[channel].events = POLLIN;
    if (has_shell) end = count++, on[end].fd = news, on[end].events = POLLIN;
    if (to_shell >= 0 && input.first < input.end) to = count++, on[to].fd = to_shell, on[to].events = POLLOUT;
    n = poll(on, count, is_open ? -1 : LEAVE);
    if (n < 0) continue;
    if (!n) {
      /* Nobody needs it any more, and it does not end. */
      kill_shell();
      continue;
    }
    if (end >= 0 && on[end].revents) {
      if (read(news, (char *)&code, sizeof code) != sizeof code) code = 1;
      break;
    }
    if (to >= 0 && on[to].revents) {
      n = write(to_shell, input.all + input.first, input.end - input.first);
      if (n > 0) input.first += n;
      else if (on[to].revents & (POLLERR | POLLHUP | POLLNVAL)) input.first = input.end;
    }
    if (channel >= 0 && on[channel].revents) {
      n = read(0, bytes, sizeof bytes);
      if (n > 0) take(bytes, n);
      else {
        is_open = 0;
        end_input();
        if (!has_shell) break;
      }
    }
  }
  delete_all_files();
  rmdir(folder);
  if (has_shell) {
    number[0] = 0;
    append_number(number, sizeof number, code);
    say("exit", number);
  }
  return 0;
}

#ifndef __linux__
int main(int count, char **arguments, char **all) {
  (void)count, (void)arguments;
  environment = all;
  return bridge();
}
#endif
