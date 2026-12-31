/*
 * ssh-bridge: starts shells for JanAbliterated, and stops and ends them. It does so on another
 * computer, where it comes to over SSH (offline/mcp/src/ssh/bridge.js), and on Windows on this
 * one, with the rights of the user or with more (tauri-plugin-agent-tools, bridge.rs).
 *
 * There is one that stays, and which is asked for everything but a shell. For each shell, there is
 * another one, over a connection of its own. That hands its input and its output over to the shell,
 * so nobody is between Jan and the shell then. Where it can, it becomes the shell itself.
 *
 *   Jan --a connection--> ssh-bridge, which stays --Ctrl+C, and the end--+
 *    |                                                                   v
 *    +----another one---> ssh-bridge, which hands it over to -------> shell
 *
 * On this computer, the one that stays opens the shells as well, each with pipes of its own.
 *
 * The other computer may be very old: this runs on Windows 2000 and on Linux 2.4. So it
 * needs no library but what those systems have, and there is one source for all of them.
 * This file is what they have in common.
 *
 * What goes back and forth are messages, in both directions alike. One is a line with a number, a
 * word and the length of each of its parts, and then the parts as they are, whatever is in them, each
 * with a 0 after it that does not count. The first one comes from here, with the number 0:
 *
 *   hello protocol process words    what this speaks, its process, and the words it knows
 *
 * Then Jan asks, one thing after the other, with any numbers:
 *
 *   start program line folder       hand this connection over to a shell, with the arguments as one line
 *   open program line folder environment input output
 *                                   start a shell with these pipes
 *   press process what [keys]       do `ctrl-c` or `ctrl-break` to all at its console, or type `keys`
 *   kill process milliseconds       end a shell with all it has started, and see for so long whether it is gone
 *   end process                     end a shell that was opened, but nothing it has started
 *   watch process                   end that with all it has started when this connection ends
 *   forget process                  or not
 *   folder                          where the files are
 *   write name bytes                write a file there
 *   delete name                     delete it
 *   variable name                   the value of an environment variable
 *   short path                      that path in ASCII, if there is such a one
 *
 * There is one answer to each, with the same number: `ok`, with what was asked for, or `error` with
 * `unknown` if this does not know the word, `missing` if there is no such program, or else `failed`, and
 * the reason. After the `ok` to a `start`, there are no more messages: what follows is what the
 * shell prints, and what it is to read. If a shell that was opened ends, there is a message with the
 * number 0, `exit process code`. One that was started ends the program, whose exit code is that of the
 * shell. As not every SSH server passes that on as it is, there is `exit code` on stderr, too, as long as
 * there is anybody left to say so.
 *
 * With one argument, this only says what it speaks. With two, the connection is a pair of pipes whose
 * names are the first one with `-in` and `-out` after it. The second one is the last part of `hello`.
 */

#define PROTOCOL "ssh-bridge 1"

typedef unsigned int uint;
#define COUNT(array) (sizeof(array) / sizeof *(array))

/* ------------------------------------------------------------ memory -- */

/** A piece of memory that is never given back. */
static char *more(uint size);

static void copy(char *to, const char *from, uint count) {
  /* The compiler is not to make this a call of memcpy, which nobody has here. */
  volatile char *out = to;
  while (count--) *out++ = *from++;
}

static uint length(const char *text) {
  uint n = 0;
  while (text[n]) n++;
  return n;
}

static int is_same(const char *one, const char *other) {
  while (*one && *one == *other) one++, other++;
  return *one == *other;
}

struct bytes {
  char *all;
  uint end, room;
};

/** Has room for so many more. If there is none, twice as much is taken, so what is left behind is never more than what is in use. */
static void reserve(struct bytes *to, uint count) {
  char *all = to->all;
  if (to->end + count <= to->room) return;
  to->room = (to->end + count) * 2 + 4096;
  to->all = more(to->room);
  copy(to->all, all, to->end);
}

static void add(struct bytes *to, const char *from, uint count) {
  reserve(to, count);
  copy(to->all + to->end, from, count);
  to->end += count;
}

static void add_number(struct bytes *to, uint number) {
  char digits[12];
  uint at = sizeof digits;
  do digits[--at] = '0' + number % 10;
  while (number /= 10);
  add(to, digits + at, sizeof digits - at);
}

static uint number_in(const char *text) {
  uint number = 0;
  while (*text >= '0' && *text <= '9') number = number * 10 + (*text++ - '0');
  return number;
}

/* ----------------------------------------------- what each system does -- */

struct part {
  char *bytes;
  uint length;
};
#define AS_PART(text) ((struct part){(char *)(text), length(text)})

/** The next bytes from Jan, and no more. Whether there are so many. */
static int read_all(char *to, uint count);
/** One message at once, whoever says it. */
static void write_message(const char *bytes, uint count);

/* Each gives its answer. */
static void start_shell(uint number, struct part *part);
#ifdef _WIN32
static void open_shell(uint number, struct part *part);
static void end_shell(uint number, uint process);
#endif
static void press(uint number, uint process, const char *what, struct part keys);
static void kill_shell(uint number, uint process, uint milliseconds);
static void watch(uint number, uint process, int is_on);
static void say_folder(uint number);
static void write_file(uint number, const char *name, struct part content);
static void delete_file(uint number, const char *name);
static void say_variable(uint number, const char *name);
static void say_short(uint number, const char *path);

/* ---------------------------------------------------------- messages -- */

static void put(struct bytes *to, uint number, const char *word, const struct part *part, uint parts) {
  uint i;
  to->end = 0;
  add_number(to, number);
  add(to, " ", 1);
  add(to, word, length(word));
  for (i = 0; i < parts; i++) add(to, " ", 1), add_number(to, part[i].length);
  add(to, "\n", 1);
  for (i = 0; i < parts; i++) add(to, part[i].bytes, part[i].length), add(to, "", 1);
}

/** An answer. Only for the thread that reads. */
static void say(uint number, const char *word, const struct part *part, uint parts) {
  static struct bytes line;
  put(&line, number, word, part, parts);
  write_message(line.all, line.end);
}
static void say_ok(uint number) { say(number, "ok", 0, 0); }
static void say_text(uint number, const char *text) {
  struct part part = AS_PART(text);
  say(number, "ok", &part, 1);
}
static void say_wrong(uint number, const char *what, const char *why) {
  struct part part[2];
  part[0] = AS_PART(what);
  part[1] = AS_PART(why);
  say(number, "error", part, 2);
}

static void say_hello(uint process, const char *word) {
  static const char words[] = "start "
#ifdef _WIN32
                              "open end "
#endif
                              "press kill watch forget folder write delete variable short";
  struct bytes digits = {0};
  struct part part[4];
  add_number(&digits, process);
  add(&digits, "", 1);
  part[0] = AS_PART(PROTOCOL);
  part[1] = AS_PART(digits.all);
  part[2] = AS_PART(words);
  part[3] = AS_PART(word ? word : "");
  say(0, "hello", part, word ? 4 : 3);
}

/** Whether it is a name, and not a way out of the folder. */
static int is_name(const char *name) {
  const char *c = name;
  for (; *c; c++) {
    int is_letter = (*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || (*c >= '0' && *c <= '9');
    if (!is_letter && (c == name || (*c != '-' && *c != '_' && *c != '.'))) return 0;
  }
  return c > name;
}

/** `line` with `number` where the user has written $(PIPE), which comes as PIPE between two of the character 1, and whether that was there. */
static int put_pipe(struct part *line, const char *number) {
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

/** Does what one message asks for. */
static void answer(uint number, const char *word, struct part *part, uint parts) {
  struct part none = {0};
  uint process = parts ? number_in(part[0].bytes) : 0;
  none.bytes = "";
  if (is_same(word, "start") && parts == 3) start_shell(number, part);
#ifdef _WIN32
  else if (is_same(word, "open") && parts == 6) open_shell(number, part);
  else if (is_same(word, "end") && parts == 1) end_shell(number, process);
#endif
  else if (is_same(word, "press") && (parts == 2 || parts == 3)) press(number, process, part[1].bytes, parts == 3 ? part[2] : none);
  else if (is_same(word, "kill") && parts == 2) kill_shell(number, process, number_in(part[1].bytes));
  else if (is_same(word, "watch") && parts == 1) watch(number, process, 1);
  else if (is_same(word, "forget") && parts == 1) watch(number, process, 0);
  else if (is_same(word, "folder") && parts == 0) say_folder(number);
  else if (is_same(word, "write") && parts == 2 && is_name(part[0].bytes)) write_file(number, part[0].bytes, part[1]);
  else if (is_same(word, "delete") && parts == 1 && is_name(part[0].bytes)) delete_file(number, part[0].bytes);
  else if (is_same(word, "variable") && parts == 1) say_variable(number, part[0].bytes);
  else if (is_same(word, "short") && parts == 1) say_short(number, part[0].bytes);
  else say_wrong(number, "unknown", word);
}

/** Answers until there is nobody left to ask. */
static void listen(void) {
  static struct bytes got;
  for (;;) {
    char line[256];
    struct part part[6];
    uint n = 0, i, at = 0, all = 0, parts = 0, word;
    do if (n == sizeof line || !read_all(line + n, 1)) return;
    while (line[n++] != '\n');
    line[n - 1] = 0;
    for (word = 0; line[word] && line[word] != ' '; word++);
    while (line[word] == ' ') word++;
    for (i = word; line[i];) {
      if (line[i] != ' ') { i++; continue; }
      line[i++] = 0;
      if (parts == COUNT(part)) return;
      part[parts].length = number_in(line + i);
      /* More than anybody sends. There is no way to go on after that. */
      if (part[parts].length > 1 << 28) return;
      all += part[parts++].length + 1;
      while (line[i] && line[i] != ' ') i++;
      if (all > 1 << 28) return;
    }
    got.end = 0;
    reserve(&got, all);
    if (!read_all(got.all, all)) return;
    for (i = 0; i < parts; at += part[i++].length + 1) part[i].bytes = got.all + at;
    answer(number_in(line), line + word, part, parts);
  }
}

#ifdef _WIN32
#include "windows.c"
#else
#include "unix.c"
#endif
