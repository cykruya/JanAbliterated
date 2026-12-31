/*
 * ssh-bridge: keeps a shell on another computer for the SSH server, which puts this there
 * and starts it over SSH (offline/mcp/src/ssh/remote.js).
 *
 *   SSH server --input of the channel, messages--> ssh-bridge
 *    ^  ^                                           |  starts it, writes to it, presses Ctrl+C
 *    |  +--errors of the channel, one line each-----+  and ends it
 *    |                                              v
 *    +-----------output of the channel------------ shell
 *
 * What the shell prints does not pass through here: it writes to the channel by itself.
 *
 * The other computer may be very old: this runs on Windows 2000 and on Linux 2.4. So it
 * needs no library but what those systems have, and there is one source for all of them.
 * This file is what they have in common.
 *
 * A message is a line with a letter and the length of each of its parts, and then the parts
 * as they are, whatever is in them, each with a 0 after it that does not count:
 *
 *   S program line folder   start the shell, with the arguments as one line
 *   I bytes                 input for it
 *   E                       the end of its input
 *   F name bytes            write a file in the folder for that
 *   D name                  delete it
 *   C                       press Ctrl+C
 *   B                       press Ctrl+Break
 *   T keys                  type these keys, where there is a console: one on each line, as the six
 *                           numbers of a KEY_EVENT_RECORD of Windows
 *   K                       end the shell and all it has started
 *   Q name                  ask for an environment variable
 *   A path                  ask how to write that path in ASCII
 *
 * What this says is a line that begins with the character 1: `hello` with the folder for
 * files, `value` with that of a variable or a path, `ready`, `missing` or `failed` with the reason
 * once the shell is to start, and `exit` with its exit code.
 */

typedef unsigned int uint;
#define COUNT(array) (sizeof(array) / sizeof *(array))

/* ------------------------------------------------------------ memory -- */

/** A piece of memory that is never given back. */
static char *more(uint size);

static void copy(char *to, const char *from, uint count) {
  /* The compiler is not to make this a call of memcpy, which nobody has here. */
  volatile char *out = to;
  if (to <= from) while (count--) *out++ = *from++;
  else while (count--) out[count] = from[count];
}

static uint length(const char *text) {
  uint n = 0;
  while (text[n]) n++;
  return n;
}

/** Bytes that wait: they come at the end, and go at the beginning. */
struct bytes {
  char *all;
  uint first, end, room;
};

static void add(struct bytes *to, const char *from, uint count) {
  if (to->first == to->end) to->first = to->end = 0;
  if (to->end + count > to->room) {
    uint kept = to->end - to->first;
    char *all = to->all;
    /* Where it begins is free again. If that is not enough, twice as much is taken, so what is left behind is never more than what is in use. */
    if (kept + count > to->room / 2) {
      to->room = (kept + count) * 2 + 4096;
      all = more(to->room);
    }
    copy(all, to->all + to->first, kept);
    to->all = all;
    to->first = 0;
    to->end = kept;
  }
  copy(to->all + to->end, from, count);
  to->end += count;
}

/* ----------------------------------------------- what each system does -- */

struct part {
  char *bytes;
  uint length;
};

/** Says one line, `word` and then `rest`. */
static void say(const char *word, const char *rest);
static void say_value(const char *name);
static void say_path(const char *path);
/** Whether the shell has started, after having said so. */
static int start_shell(const char *program, struct part line, const char *folder);
static void give(const char *bytes, uint count);
static void end_input(void);
static void write_file(const char *name, struct part content);
static void delete_file(const char *name);
static void press_ctrl_c(void);
static void press_ctrl_break(void);
static void type_keys(struct part keys);
static void kill_shell(void);

/* ---------------------------------------------------------- messages -- */

static int has_shell;

/** The files that are there, so that they can go at the end: each with a 0. */
static struct bytes files;

/** Whether it is a name, and not a way out of the folder. */
static int is_name(const char *name) {
  const char *c = name;
  for (; *c; c++) {
    int is_letter = (*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || (*c >= '0' && *c <= '9');
    if (!is_letter && (c == name || (*c != '-' && *c != '_' && *c != '.'))) return 0;
  }
  return c > name;
}

static void delete_all_files(void) {
  while (files.first < files.end) {
    const char *name = files.all + files.first;
    files.first += length(name) + 1;
    delete_file(name);
  }
}

/** `line` with `number` where the user has written $(PIPE), and whether that was there. */
static int put_number(struct part *line, const char *number) {
  static const char mark[] = "\1PIPE\1";
  struct bytes out = {0};
  uint at = 0;
  int found = 0;
  while (at < line->length) {
    uint n = 0;
    while (n < sizeof mark - 1 && at + n < line->length && line->bytes[at + n] == mark[n]) n++;
    if (n == sizeof mark - 1) {
      add(&out, number, length(number));
      at += n;
      found = 1;
    } else add(&out, line->bytes + at++, 1);
  }
  if (!found) return 0;
  line->length = out.end;
  add(&out, "", 1);
  line->bytes = out.all;
  return 1;
}

static void handle(char what, struct part *part, uint parts) {
  if (what == 'S' && parts == 3 && !has_shell) has_shell = start_shell(part[0].bytes, part[1], part[2].bytes);
  else if (what == 'Q' && parts == 1) say_value(part[0].bytes);
  else if (what == 'A' && parts == 1) say_path(part[0].bytes);
  else if (what == 'F' && parts == 2 && is_name(part[0].bytes)) {
    add(&files, part[0].bytes, part[0].length + 1);
    write_file(part[0].bytes, part[1]);
  } else if (what == 'D' && parts == 1 && is_name(part[0].bytes)) delete_file(part[0].bytes);
  if (!has_shell) return;
  if (what == 'I' && parts == 1) give(part[0].bytes, part[0].length);
  else if (what == 'E') end_input();
  else if (what == 'K') kill_shell();
  else if (what == 'C') press_ctrl_c();
  else if (what == 'B') press_ctrl_break();
  else if (what == 'T' && parts == 1) type_keys(part[0]);
}

/** Takes what has come, and does what is complete. */
static void take(const char *bytes, uint count) {
  static struct bytes got;
  add(&got, bytes, count);
  for (;;) {
    struct part part[3];
    uint parts = 0, at = got.first, i;
    char what;
    while (at < got.end && got.all[at] != '\n') {
      char c = got.all[at++];
      if (c == ' ' && parts < COUNT(part)) part[parts++].length = 0;
      else if (c >= '0' && c <= '9' && parts > 0) part[parts - 1].length = part[parts - 1].length * 10 + (c - '0');
    }
    if (at++ == got.end) return;
    for (i = 0; i < parts; i++) {
      part[i].bytes = got.all + at;
      at += part[i].length + 1;
      if (at > got.end) return;
    }
    what = got.all[got.first];
    got.first = at;
    handle(what, part, parts);
  }
}

#ifdef _WIN32
#include "windows.c"
#else
#include "unix.c"
#endif
