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

/** Set if a function has not worked. What it writes to where a pointer leads goes into `output`. */
static uint last_error;
static struct bytes output;

static uint fail(uint error) {
  last_error = error;
  return 0;
}
#define TAKEN(from) if ((from)->is_wrong) return fail(INVALID_PARAMETER)
/** For a function that gives a handle, or what one waits for. */
static uint fail_with_handle(uint error) {
  last_error = error;
  return NO_HANDLE;
}

/** Of a pointer to a number. */
static void put_number(uint number) {
  add32(&output, 4);
  add32(&output, number);
}

/** Set by what has made this connection that of a process: `hand_over` does the rest, once the answer is there. */
static int is_handed_over;
static void hand_over(void);

/** Takes its parameters from the message, and gives what the function returns. */
typedef uint function(struct reader *from);

/* ----------------------------------------------- what goes with this -- */

/** The temporary files, and the folders: how long the name is, whether it is a folder, and the name as it has come. */
static struct bytes made;

static int remove_file(struct flat name);
static int remove_folder(struct flat name);

static uint after_one(uint at) { return at + 8 + read32(made.all + at); }

static void forget_made(struct flat name) {
  uint at, next, i;
  for (at = 0; at < made.end; at = next) {
    next = after_one(at);
    if (next - at - 8 != name.length) continue;
    for (i = 0; i < name.length && made.all[at + 8 + i] == name.data[i]; i++);
    if (i < name.length) continue;
    copy(made.all + at, made.all + next, made.end - next);
    made.end -= next - at;
    return;
  }
}
static void remember_made(struct flat name, int is_folder) {
  forget_made(name);
  add32(&made, name.length);
  add32(&made, (uint)is_folder);
  add(&made, name.data, name.length);
}

static void remove_made(void) {
  int is_folder;
  uint at;
  for (is_folder = 0; is_folder < 2; is_folder++) {
    for (at = 0; at < made.end; at = after_one(at)) {
      struct flat name;
      name.length = read32(made.all + at);
      name.data = made.all + at + 8;
      if (read32(made.all + at + 4) != (uint)is_folder) continue;
      if (is_folder) remove_folder(name);
      else remove_file(name);
    }
  }
}

/* ---------------------------------------------------------- messages -- */

static void begin(struct bytes *message, uint method) {
  message->end = 0;
  add16(message, method);
  add32(message, 0);
}
/** Once all is there. */
static void finish(struct bytes *message) { write32(message->all + 2, message->end - 6); }

static void say_hello(uint process, struct flat token);
/** Answers until there is nobody left to ask. */
static void listen_to_jan(void);

#ifdef _WIN32
#include "windows.c"
#else
#include "unix.c"
#endif

static const struct {
  unsigned short method;
  function *run;
  /** How many pointers it has to where it writes. */
  int outputs;
} methods[] = {
  {CREATE_PROCESS, create_process, 1},
  {OPEN_PROCESS, open_process, 0},
  {TERMINATE_PROCESS, terminate_process, 0},
  {WAIT_FOR_SINGLE_OBJECT, wait_for_single_object, 0},
  {CREATE_JOB_OBJECT, create_job_object, 0},
  {SET_INFORMATION_JOB_OBJECT, set_information_job_object, 0},
  {ASSIGN_PROCESS_TO_JOB_OBJECT, assign_process_to_job_object, 0},
  {TERMINATE_JOB_OBJECT, terminate_job_object, 0},
  {ATTACH_CONSOLE, attach_console, 0},
  {FREE_CONSOLE, free_console, 0},
  {GENERATE_CONSOLE_CTRL_EVENT, generate_console_ctrl_event, 0},
  {GET_STD_HANDLE, get_std_handle, 0},
  {SET_HANDLE_INFORMATION, set_handle_information, 0},
  {CREATE_FILE, create_file, 0},
  {WRITE_FILE, write_file, 1},
  {CLOSE_HANDLE, close_handle, 0},
  {DELETE_FILE, delete_file, 0},
  {GET_TEMP_PATH, get_temp_path, 1},
  {CREATE_DIRECTORY, create_directory, 0},
  {REMOVE_DIRECTORY, remove_directory, 0},
  {GET_ENVIRONMENT_VARIABLE, get_environment_variable, 1},
#ifdef _WIN32
  {GET_EXIT_CODE_PROCESS, get_exit_code_process, 1},
  {REGISTER_WAIT_FOR_SINGLE_OBJECT, register_wait_for_single_object, 1},
  {UNREGISTER_WAIT, unregister_wait, 0},
  {RESUME_THREAD, resume_thread, 0},
  {WRITE_CONSOLE_INPUT, write_console_input, 1},
  {GET_SHORT_PATH_NAME, get_short_path_name, 1},
#endif
};

static void say_hello(uint process, struct flat token) {
  struct bytes message = {0};
  uint i;
  begin(&message, HELLO);
  add32(&message, MAGIC);
  add32(&message, VERSION);
  add32(&message, process);
  add32(&message, COUNT(methods) * 2);
  for (i = 0; i < COUNT(methods); i++) add16(&message, methods[i].method);
  add_flat(&message, token.data, token.length);
  finish(&message);
  write_message(message.all, message.end);
}

/** Does it, and sees to it that `output` has something for each of its pointers in any case. */
static uint call(uint method, struct reader *from) {
  uint i, result;
  int n;
  for (i = 0; i < COUNT(methods) && methods[i].method != method; i++);
  if (i == COUNT(methods)) return fail(CALL_NOT_IMPLEMENTED);
  result = methods[i].run(from);
  if (last_error) output.end = 0;
  if (!output.end) for (n = 0; n < methods[i].outputs; n++) add32(&output, 0);
  return result;
}

static void listen_to_jan(void) {
  static struct bytes got, message;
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
    begin(&message, read16(head));
    add32(&message, result);
    add32(&message, last_error);
    add(&message, output.all, output.end);
    finish(&message);
    write_message(message.all, message.end);
    if (is_handed_over) hand_over();
  }
}
