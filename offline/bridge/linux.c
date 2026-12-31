/*
 * What it takes of Linux, asked of the kernel itself: this works with every version since
 * 2.4, with or without any library. Those for newer processors have only the newer calls.
 */

#define O_RDONLY 0
#define O_WRONLY 1
#define X_OK 1
#define SIGHUP 1
#define SIGINT 2
#define SIGQUIT 3
#define SIGKILL 9
#define SIGPIPE 13
#define SIGTERM 15
#define SIG_DFL 0
#define SIG_IGN 1
#define AT_FDCWD (-100)
#define AT_REMOVEDIR 0x200
struct pollfd {
  int fd;
  short events, revents;
};

#if defined(__mips__)
#define O_CREAT 0400
#define O_TRUNC 01000
#else
#define O_CREAT 0100
#define O_TRUNC 01000
#endif

/* The numbers of the calls, and how to make one. */
#if defined(__i386__) || defined(__arm__) || defined(__mips__)
#ifdef __mips__
#define NUMBER(n) (4000 + (n))
#else
#define NUMBER(n) (n)
#endif
enum { EXIT = 1, READ = 3, WRITE, OPEN, CLOSE, UNLINK = 10, EXECVE, CHDIR, GETPID = 20, ACCESS = 33, KILL = 37, MKDIR = 39, RMDIR, BRK = 45, DUP2 = 63, SETSID = 66 };
#ifdef __mips__
enum { POLL = 188, SIGACTION = 194 };
#else
enum { POLL = 168, SIGACTION = 174 };
#endif
#elif defined(__x86_64__)
#define NUMBER(n) (n)
enum { READ, WRITE, OPEN, CLOSE, POLL = 7, BRK = 12, SIGACTION, ACCESS = 21, DUP2 = 33, GETPID = 39, EXECVE = 59, EXIT, KILL = 62, CHDIR = 80, MKDIR = 83, RMDIR, UNLINK = 87, SETSID = 112 };
#else
#define NUMBER(n) (n)
#define NEWER
enum { DUP3 = 24, MKDIRAT = 34, UNLINKAT, FACCESSAT = 48, CHDIR, OPENAT = 56, CLOSE, READ = 63, WRITE, PPOLL = 73, EXIT = 93, KILL = 129, SIGACTION = 134, SETSID = 157, GETPID = 172, BRK = 214, EXECVE = 221 };
#endif

/** The result, or what is wrong as a number less than 0. */
static long ask(long number, long a, long b, long c, long d) {
#if defined(__i386__)
  long result;
  __asm__ volatile("int $0x80" : "=a"(result) : "0"(number), "b"(a), "c"(b), "d"(c), "S"(d) : "memory");
  return result;
#elif defined(__x86_64__)
  long result;
  register long r10 __asm__("r10") = d;
  __asm__ volatile("syscall" : "=a"(result) : "0"(number), "D"(a), "S"(b), "d"(c), "r"(r10) : "rcx", "r11", "memory");
  return result;
#elif defined(__arm__)
  register long r7 __asm__("r7") = number;
  register long r0 __asm__("r0") = a;
  register long r1 __asm__("r1") = b;
  register long r2 __asm__("r2") = c;
  register long r3 __asm__("r3") = d;
  __asm__ volatile("svc 0" : "+r"(r0) : "r"(r7), "r"(r1), "r"(r2), "r"(r3) : "memory");
  return r0;
#elif defined(__aarch64__)
  register long x8 __asm__("x8") = number;
  register long x0 __asm__("x0") = a;
  register long x1 __asm__("x1") = b;
  register long x2 __asm__("x2") = c;
  register long x3 __asm__("x3") = d;
  register long x4 __asm__("x4") = 0;
  __asm__ volatile("svc 0" : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4) : "memory");
  return x0;
#elif defined(__riscv)
  register long a7 __asm__("a7") = number;
  register long a0 __asm__("a0") = a;
  register long a1 __asm__("a1") = b;
  register long a2 __asm__("a2") = c;
  register long a3 __asm__("a3") = d;
  register long a4 __asm__("a4") = 0;
  __asm__ volatile("ecall" : "+r"(a0) : "r"(a7), "r"(a1), "r"(a2), "r"(a3), "r"(a4) : "memory");
  return a0;
#elif defined(__mips__)
  register long v0 __asm__("$2") = number;
  register long a0 __asm__("$4") = a;
  register long a1 __asm__("$5") = b;
  register long a2 __asm__("$6") = c;
  register long a3 __asm__("$7") = d;
  __asm__ volatile("syscall" : "+r"(v0), "+r"(a3) : "r"(a0), "r"(a1), "r"(a2) : "$1", "$3", "$8", "$9", "$10", "$11", "$12", "$13", "$14", "$15", "$24", "$25", "hi", "lo", "memory");
  return a3 ? -v0 : v0;
#endif
}
#define ASK(n, a, b, c, d) ask(NUMBER(n), (long)(a), (long)(b), (long)(c), (long)(d))

static long read(int file, void *to, uint count) { return ASK(READ, file, to, count, 0); }
static long write(int file, const void *from, uint count) { return ASK(WRITE, file, from, count, 0); }
static int close(int file) { return ASK(CLOSE, file, 0, 0, 0); }
static int chdir(const char *path) { return ASK(CHDIR, path, 0, 0, 0); }
static int kill(int process, int signal) { return ASK(KILL, process, signal, 0, 0); }
static int setsid(void) { return ASK(SETSID, 0, 0, 0, 0); }
static int getpid(void) { return ASK(GETPID, 0, 0, 0, 0); }
static int execve(const char *path, char **arguments, char **all) { return ASK(EXECVE, path, arguments, all, 0); }
static void _exit(int code) { for (;;) ASK(EXIT, code, 0, 0, 0); }

#ifdef NEWER
static int open(const char *path, int how, int mode) { return ASK(OPENAT, AT_FDCWD, path, how, mode); }
static int access(const char *path, int how) { return ASK(FACCESSAT, AT_FDCWD, path, how, 0); }
static int unlink(const char *path) { return ASK(UNLINKAT, AT_FDCWD, path, 0, 0); }
static int rmdir(const char *path) { return ASK(UNLINKAT, AT_FDCWD, path, AT_REMOVEDIR, 0); }
static int mkdir(const char *path, int mode) { return ASK(MKDIRAT, AT_FDCWD, path, mode, 0); }
static int dup2(int from, int to) { return ASK(DUP3, from, to, 0, 0); }
static int poll(struct pollfd *on, uint count, int milliseconds) {
  long time[2];
  time[0] = milliseconds / 1000;
  time[1] = milliseconds % 1000 * 1000000L;
  return ASK(PPOLL, on, count, milliseconds < 0 ? 0 : time, 0);
}
#else
static int open(const char *path, int how, int mode) { return ASK(OPEN, path, how, mode, 0); }
static int access(const char *path, int how) { return ASK(ACCESS, path, how, 0, 0); }
static int unlink(const char *path) { return ASK(UNLINK, path, 0, 0, 0); }
static int rmdir(const char *path) { return ASK(RMDIR, path, 0, 0, 0); }
static int mkdir(const char *path, int mode) { return ASK(MKDIR, path, mode, 0, 0); }
static int dup2(int from, int to) { return ASK(DUP2, from, to, 0, 0); }
static int poll(struct pollfd *on, uint count, int milliseconds) { return ASK(POLL, on, count, milliseconds, 0); }
#endif

/** Leaves a signal alone, or has the process end with it. */
static void signal(int number, long how) {
  /* No system has more than this, wherever it looks for what in there. */
  long action[40];
  uint i;
  for (i = 0; i < COUNT(action); i++) action[i] = 0;
#ifdef __mips__
  action[1] = how;
  ASK(SIGACTION, number, action, 0, 16);
#else
  action[0] = how;
  ASK(SIGACTION, number, action, 0, 8);
#endif
}

static char *more(uint size) {
  static char *end;
  char *begin;
  if (!end) end = (char *)((ASK(BRK, 0, 0, 0, 0) + 15) & ~15L);
  begin = end;
  end += (size + 15) & ~15U;
  if ((char *)ASK(BRK, end, 0, 0, 0) < end) _exit(126);
  return begin;
}

static int bridge(int arguments);
static char **environment;

/** The kernel has put the arguments here, and after them the environment. */
__attribute__((used)) static void begin(long *stack) {
  environment = (char **)stack + 1 + stack[0] + 1;
  _exit(bridge(stack[0]));
}

#if defined(__i386__)
__asm__(".globl _start\n_start: mov %esp, %eax\n and $-16, %esp\n sub $12, %esp\n push %eax\n call begin\n");
#elif defined(__x86_64__)
__asm__(".globl _start\n_start: mov %rsp, %rdi\n and $-16, %rsp\n call begin\n");
#elif defined(__arm__)
__asm__(".globl _start\n_start: mov r0, sp\n bic sp, sp, #7\n bl begin\n");
#elif defined(__aarch64__)
__asm__(".globl _start\n_start: mov x0, sp\n bl begin\n");
#elif defined(__riscv)
__asm__(".globl _start\n_start: .option push\n .option norelax\n la gp, __global_pointer$\n .option pop\n mv a0, sp\n andi sp, sp, -16\n call begin\n");
#elif defined(__mips__)
__asm__(".globl __start\n.set noreorder\n__start: move $4, $29\n li $8, -8\n and $29, $29, $8\n addiu $29, $29, -16\n la $25, begin\n jalr $25\n nop\n.set reorder\n");
#endif
