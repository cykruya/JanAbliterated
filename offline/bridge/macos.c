/*
 * What it takes of macOS on i386, asked of the kernel itself. The numbers are those of
 * bsd/kern/syscalls.master in the source of XNU, and have been the same since the first version.
 */

#define O_RDONLY 0
#define O_WRONLY 1
#define O_RDWR 2
#define O_CREAT 0x200
#define O_EXCL 0x800
#define O_TRUNC 0x400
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

/** The arguments are on the stack, behind the place to return to. The carry flag says whether something is wrong, and is the upper half of the result here. */
long long ask(long number, ...);
__asm__(".globl ask\nask: pop %ecx\n pop %eax\n push %ecx\n int $0x80\n mov (%esp), %ecx\n push %ecx\n sbb %edx, %edx\n ret\n");
static long result_of(long long all) {
  if (!(all >> 32)) return (long)all;
  errno = (int)all;
  return -1;
}
#define ASK(number, a, b, c) result_of(ask(number, (long)(a), (long)(b), (long)(c)))

static void _exit(int code) { for (;;) ASK(1, code, 0, 0); }
static long read(int file, void *to, uint count) { return ASK(3, file, to, count); }
static long write(int file, const void *from, uint count) { return ASK(4, file, from, count); }
static int open(const char *path, int how, int mode) { return ASK(5, path, how, mode); }
static int close(int file) { return ASK(6, file, 0, 0); }
static int unlink(const char *path) { return ASK(10, path, 0, 0); }
static int chdir(const char *path) { return ASK(12, path, 0, 0); }
static int getpid(void) { return ASK(20, 0, 0, 0); }
static int access(const char *path, int how) { return ASK(33, path, how, 0); }
/* With the rules of POSIX, by which it reaches a group. */
static int kill(int process, int signal) { return ASK(37, process, signal, 1); }
static int execve(const char *path, char **arguments, char **all) { return ASK(59, path, arguments, all); }
static int dup2(int from, int to) { return ASK(90, from, to, 0); }
static int mkdir(const char *path, int mode) { return ASK(136, path, mode, 0); }
static int rmdir(const char *path) { return ASK(137, path, 0, 0); }
static int setsid(void) { return ASK(147, 0, 0, 0); }
static int poll(void *on, uint count, int milliseconds) { return ASK(230, on, count, milliseconds); }

/** Leaves a signal alone, or has the process end with it. */
static void signal(int number, long how) {
  long action[4] = {0};
  action[0] = how;
  ASK(46, number, action, 0);
}

static byte *more(uint size) {
  static byte *next_one;
  static uint left;
  byte *begin;
  size = (size + 15) & ~15U;
  if (size > left) {
    /* PROT_READ | PROT_WRITE, MAP_ANON | MAP_PRIVATE, no file, and where in it, which is a number of 64 bits. */
    left = (size + 0xffff) & ~0xffffU;
    next_one = (byte *)result_of(ask(197, 0L, (long)left, 3L, 0x1002L, -1L, 0L, 0L));
    if (next_one == (byte *)-1) _exit(126);
  }
  begin = next_one;
  next_one += size;
  left -= size;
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
