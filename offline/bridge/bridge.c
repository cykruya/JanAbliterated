/*
 * ssh-bridge: starts shells for JanAbliterated, and stops and ends them. It does so on another
 * computer, where it comes to over SSH (offline/mcp/src/ssh/bridge.js), and on Windows on this
 * one, with the rights of the user or with more (tauri-plugin-agent-tools, bridge.rs). What they
 * say to each other is in protocol.h.
 *
 *   Jan --a connection--> ssh-bridge, which stays --Ctrl+C, and the end--+
 *    |                                                                   v
 *    +----another one---> ssh-bridge, which hands it over to -------> shell
 *
 * On this computer, the one that stays starts the shells as well, each with pipes of its own.
 *
 * It comes for Windows from 2000 on, for Linux from 2.4 on and for macOS from 10.5 on, each on i386, and
 * needs nothing that is not there (see build.ps1 and build.sh). Everywhere else, it only takes a compiler:
 *
 *   cc -O2 -o ssh-bridge bridge.c
 *
 * With one argument, this only says what it is. With two, the connection is a pair of pipes of
 * Windows whose names are the first one with `-in` and `-out` after it. The second one is the token.
 */

#include "protocol.h"

typedef unsigned int uint;
typedef unsigned char byte;
#define COUNT(array) (sizeof(array) / sizeof *(array))

/* ------------------------------------------------------------ memory -- */

/** A piece of memory that is never given back. */
static byte *more(uint size);

static void copy(void *to, const void *from, uint count) {
  /* The compiler is not to make this a call of memcpy, which nobody has here. */
  volatile byte *out = to;
  const byte *in = from;
  while (count--) *out++ = *in++;
}

struct bytes {
  byte *all;
  uint end, room;
};

/** Has room for so many more. If there is none, twice as much is taken, so what is left behind is never more than what is in use. */
static void reserve(struct bytes *to, uint count) {
  byte *all = to->all;
  if (to->end + count <= to->room) return;
  to->room = (to->end + count) * 2 + 4096;
  to->all = more(to->room);
  copy(to->all, all, to->end);
}

static void add(struct bytes *to, const void *from, uint count) {
  reserve(to, count);
  copy(to->all + to->end, from, count);
  to->end += count;
}

/* ------------------------------------------------- numbers and texts -- */

/*
 * Byte by byte, whatever order the processor has them in: little-endian outside, and its own order within.
 */
static uint read16(const byte *from) { return from[0] | (uint)from[1] << 8; }
static uint read32(const byte *from) { return read16(from) | read16(from + 2) << 16; }
static void write16(byte *to, uint number) { to[0] = (byte)number, to[1] = (byte)(number >> 8); }
static void write32(byte *to, uint number) { write16(to, number), write16(to + 2, number >> 16); }

static void add16(struct bytes *to, uint number) {
  byte all[2];
  write16(all, number);
  add(to, all, 2);
}
static void add32(struct bytes *to, uint number) {
  byte all[4];
  write32(all, number);
  add(to, all, 4);
}

/** A pointer, laid flat. */
struct flat {
  const byte *data;
  uint length;
};

static void add_flat(struct bytes *to, const void *data, uint count) {
  add32(to, count);
  add(to, data, count);
}

/** What is left to be read of a message, or of a structure in it. If there is less than somebody wants, all of it is wrong. */
struct reader {
  const byte *at;
  uint left;
  int is_wrong;
};

static const byte *take(struct reader *from, uint count) {
  static const byte nothing[8] = {0};
  const byte *at = from->at;
  if (count > from->left) return from->is_wrong = 1, from->left = 0, nothing;
  from->at += count;
  from->left -= count;
  return at;
}
static uint take32(struct reader *from) { return read32(take(from, 4)); }
static uint take16(struct reader *from) { return read16(take(from, 2)); }
static struct flat take_flat(struct reader *from) {
  struct flat it;
  it.length = take32(from);
  it.data = take(from, it.length);
  if (from->is_wrong) it.length = 0;
  return it;
}
static struct reader reader_of(struct flat it) {
  struct reader all;
  all.at = it.data;
  all.left = it.length;
  all.is_wrong = 0;
  return all;
}

/* ----------------------------------------------- what each system does -- */

/** The next bytes from Jan, and no more. Whether there are so many. */
static int read_all(byte *to, uint count);
/** One message at once, whoever says it. */
static void write_message(const byte *bytes, uint count);

/* Each gives what the function returns, sets `last_error` if that is a failure, and puts what it writes into `output`. */
static uint last_error;
static struct bytes output;
/** Set by what has made this connection that of a process: `hand_over` does the rest, once the answer is there. */
static int is_handed_over;
static void hand_over(void);
/** To be called after each answer. */
static void after_answer(void);
static uint start_process(struct reader *from);
static uint generate_console_ctrl_event(uint process, uint event);
static uint terminate_process(uint process, uint code, int is_tree, uint milliseconds);
static uint watch_process(uint process, int is_on);
static uint get_temp_folder(void);
static uint save_file(struct flat name, struct flat content);
static uint delete_file(struct flat name);
static uint get_environment_variable(struct flat name);
static uint get_short_path_name(struct flat path);
#ifdef _WIN32
static uint write_console_input(uint process, struct flat keys);
static uint create_file(struct reader *from);
static uint close_handle(uint handle);
#endif

static uint fail(uint error) {
  last_error = error;
  return 0;
}

/* ---------------------------------------------------------- messages -- */

static void begin(struct bytes *message, uint method) {
  message->end = 0;
  add16(message, method);
  add32(message, 0);
}
/** Once all is there. */
static void finish(struct bytes *message) { write32(message->all + 2, message->end - 6); }

/** The answer to a question. What is in `output` comes last. */
static void answer(uint method, uint result) {
  static struct bytes message;
  begin(&message, method);
  add32(&message, result);
  add32(&message, last_error);
  add(&message, output.all, output.end);
  finish(&message);
  write_message(message.all, message.end);
}

static void say_hello(uint process, struct flat token) {
  static const unsigned short methods[] = {
    START_PROCESS, GENERATE_CONSOLE_CTRL_EVENT, TERMINATE_PROCESS, WATCH_PROCESS, GET_TEMP_FOLDER, SAVE_FILE, DELETE_FILE, GET_ENVIRONMENT_VARIABLE, GET_SHORT_PATH_NAME,
#ifdef _WIN32
    WRITE_CONSOLE_INPUT, CREATE_FILE, CLOSE_HANDLE,
#endif
  };
  struct bytes message = {0};
  uint i;
  begin(&message, HELLO);
  add32(&message, MAGIC);
  add32(&message, VERSION);
  add32(&message, process);
  add32(&message, sizeof methods);
  for (i = 0; i < COUNT(methods); i++) add16(&message, methods[i]);
  add_flat(&message, token.data, token.length);
  finish(&message);
  write_message(message.all, message.end);
}

static uint call(uint method, struct reader *from) {
  struct flat first, second;
  uint process, a, b, c;
  switch (method) {
    case START_PROCESS:
      return start_process(from);
    case GENERATE_CONSOLE_CTRL_EVENT:
      process = take32(from), a = take32(from);
      return from->is_wrong ? fail(INVALID_PARAMETER) : generate_console_ctrl_event(process, a);
    case TERMINATE_PROCESS:
      process = take32(from), a = take32(from), b = take32(from), c = take32(from);
      return from->is_wrong ? fail(INVALID_PARAMETER) : terminate_process(process, a, (int)b, c);
    case WATCH_PROCESS:
      process = take32(from), a = take32(from);
      return from->is_wrong ? fail(INVALID_PARAMETER) : watch_process(process, (int)a);
    case GET_TEMP_FOLDER:
      return get_temp_folder();
    case SAVE_FILE:
      first = take_flat(from), second = take_flat(from);
      return from->is_wrong ? fail(INVALID_PARAMETER) : save_file(first, second);
    case DELETE_FILE:
      first = take_flat(from);
      return from->is_wrong ? fail(INVALID_PARAMETER) : delete_file(first);
    case GET_ENVIRONMENT_VARIABLE:
      first = take_flat(from);
      return from->is_wrong ? fail(INVALID_PARAMETER) : get_environment_variable(first);
    case GET_SHORT_PATH_NAME:
      first = take_flat(from);
      return from->is_wrong ? fail(INVALID_PARAMETER) : get_short_path_name(first);
#ifdef _WIN32
    case WRITE_CONSOLE_INPUT:
      process = take32(from), first = take_flat(from);
      return from->is_wrong ? fail(INVALID_PARAMETER) : write_console_input(process, first);
    case CREATE_FILE:
      return create_file(from);
    case CLOSE_HANDLE:
      a = take32(from);
      return from->is_wrong ? fail(INVALID_PARAMETER) : close_handle(a);
#endif
    default:
      return fail(CALL_NOT_IMPLEMENTED);
  }
}

/** Answers until there is nobody left to ask. */
static void listen_to_jan(void) {
  static struct bytes got;
  byte head[6];
  while (read_all(head, sizeof head)) {
    struct flat all;
    struct reader from;
    uint result;
    all.length = read32(head + 2);
    /* More than anybody sends. There is no way to go on after that. */
    if (all.length > 1U << 28) return;
    got.end = 0;
    reserve(&got, all.length + 1);
    if (!read_all(got.all, all.length)) return;
    all.data = got.all;
    from = reader_of(all);
    last_error = 0;
    output.end = 0;
    result = call(read16(head), &from);
    answer(read16(head), result);
    if (is_handed_over) hand_over();
    after_answer();
  }
}

#ifdef _WIN32
#include "windows.c"
#else
#include "unix.c"
#endif
