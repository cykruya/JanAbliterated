/*
 * What it takes of Linux on i386, asked of the kernel itself: this works with every version since
 * 2.4, with or without any library.
 */

#define O_RDONLY 0
#define O_WRONLY 1
#define O_RDWR 2
#define O_CREAT 0100
#define O_EXCL 0200
#define O_TRUNC 01000
#define X_OK 1
#define SIGHUP 1
#define SIGINT 2
#define SIGQUIT 3
#define SIGKILL 9
#define SIGPIPE 13
#define SIGTERM 15
#define SIG_DFL 0
#define SIG_IGN 1
#define ENOENT 2
#define ESRCH 3
#define EACCES 13
#define EEXIST 17
#define ENOTDIR 20
#define ENOSPC 28

static int errno;

static long ask(long number, long a, long b, long c, long d) {
  long result;
  __asm__ volatile("int $0x80" : "=a"(result) : "0"(number), "b"(a), "c"(b), "d"(c), "S"(d) : "memory");
  if (result >= 0 || result < -4095) return result;
  errno = (int)-result;
  return -1;
}
#define ASK(number, a, b, c, d) ask(number, (long)(a), (long)(b), (long)(c), (long)(d))

static void _exit(int code) { for (;;) ASK(1, code, 0, 0, 0); }
static long read(int file, void *to, uint count) { return ASK(3, file, to, count, 0); }
static long write(int file, const void *from, uint count) { return ASK(4, file, from, count, 0); }
static int open(const char *path, int how, int mode) { return ASK(5, path, how, mode, 0); }
static int close(int file) { return ASK(6, file, 0, 0, 0); }
static int unlink(const char *path) { return ASK(10, path, 0, 0, 0); }
static int execve(const char *path, char **arguments, char **all) { return ASK(11, path, arguments, all, 0); }
static int chdir(const char *path) { return ASK(12, path, 0, 0, 0); }
static int getpid(void) { return ASK(20, 0, 0, 0, 0); }
static int access(const char *path, int how) { return ASK(33, path, how, 0, 0); }
static int kill(int process, int signal) { return ASK(37, process, signal, 0, 0); }
static int mkdir(const char *path, int mode) { return ASK(39, path, mode, 0, 0); }
static int rmdir(const char *path) { return ASK(40, path, 0, 0, 0); }
static int dup2(int from, int to) { return ASK(63, from, to, 0, 0); }
static int setsid(void) { return ASK(66, 0, 0, 0, 0); }
static int poll(void *on, uint count, int milliseconds) { return ASK(168, on, count, milliseconds, 0); }

/** Leaves a signal alone, or has the process end with it. */
static void signal(int number, long how) {
  long action[5] = {0};
  action[0] = how;
  ASK(174, number, action, 0, 8);
}

static byte *more(uint size) {
  static byte *end;
  byte *begin;
  if (!end) end = (byte *)((ASK(45, 0, 0, 0, 0) + 15) & ~15L);
  begin = end;
  end += (size + 15) & ~15U;
  if ((byte *)ASK(45, end, 0, 0, 0) < end) _exit(126);
  return begin;
}

static int bridge(int arguments);
static char **environment;

/** The kernel has put the number of arguments here, then them, and after a 0 the environment. */
__attribute__((used)) static void begin_here(long *stack) {
  environment = (char **)stack + 1 + stack[0] + 1;
  _exit(bridge(stack[0]));
}
__asm__(".globl _start\n_start: mov %esp, %eax\n and $-16, %esp\n sub $12, %esp\n push %eax\n call begin_here\n");
