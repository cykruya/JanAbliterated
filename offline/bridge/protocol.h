/*
 * What JanAbliterated and ssh-bridge tell each other: calls of functions of Windows, on every system. Each
 * has the name it has in kernel32.dll, its parameters in their order, and does what it does there.
 *
 * In a message, all numbers are little-endian, and nothing is between them. BOOL, DWORD, HANDLE and PVOID have
 * 4 bytes, WORD has 2, and BOOLEAN has 1. All texts are UTF-16LE, and none has a 0 at the end. No pointer
 * means anything to the other side, so what it leads to is there in its place, also within a structure:
 *
 *   struct FlatPtr {
 *     uint32_t DataLength;                 // 0 is nullptr
 *     unsigned char Data[DataLength];
 *   };
 *
 * A structure without pointers is as it is in the memory of Windows on i386.
 *
 * Every message begins with what it is, and how much there is to pass over if nobody knows that:
 *
 *   struct UnknownCommand {
 *     uint16_t MethodCRC;                  // the CRC-32 of the name, its two halves put together with xor
 *     uint32_t ParamLength;                // of what comes after this
 *   };
 *
 * Jan asks one thing after the other, and there is one answer to each, in the same order. It has the
 * same MethodCRC. A pointer to where a function writes is not in the question. What is there then is in the answer:
 *
 *   struct Result {
 *     UnknownCommand Identifier;
 *     DWORD Return;                        // whatever the function returns, and 0 if it returns nothing
 *     DWORD LastError;                     // of Windows, on every system. 0 if it has worked, and 120 if this does not know the method
 *     // and here a FlatPtr for each of those pointers, in their order. It is nullptr if nothing was written there
 *   };
 *
 * All of it is always there, whether it has worked or not. Only of a method this does not know, it cannot know the pointers.
 *
 * A pointer to a function is a number that only means something to Jan. When Windows would call that, there is a message, which
 * has a MethodCRC of its own, always the same one, and in it that number and the parameters. So with a callback, there are three messages:
 *
 *   RegisterWaitForSingleObject            // from Jan
 *   RegisterWaitForSingleObject            // the Result
 *   WaitForSingleObjectCallback            // from ssh-bridge, at any time after the question, and without an answer
 *
 * One ssh-bridge stays and is asked for everything but a shell. For each shell, there is another
 * one over a connection of its own, which it hands over. They are the same program.
 *
 * What a connection has opened or made goes with it: handles are closed, and temporary files and folders deleted.
 */

/*
 * This one is no function of Windows. It is the first message, and from ssh-bridge. Something else may
 * have been printed before it.
 *
 *   struct Hello {
 *     UnknownCommand Identifier;
 *     DWORD dwMagic, dwVersion;
 *     DWORD dwProcessId;
 *     FlatPtr lpMethods;                   // WORD[]: each MethodCRC this knows
 *     FlatPtr lpToken;                     // the one from the command line, if there was one
 *   };
 */
#define HELLO 0x6B40
#define MAGIC 0x42485353 /* SSHB */
#define VERSION 1

/* --------------------------------------------------------- processes --
 *
 * If hStdOutput is that of the connection itself, which GetStdHandle gives, the connection belongs to the new
 * process: what comes after the answer is what that prints, and what it is to read, and there are no more messages.
 * Where that is possible, ssh-bridge becomes the process. Otherwise it waits for its end, and ends with the same exit code.
 *
 *   struct CreateProcessW {
 *     UnknownCommand Identifier;
 *     FlatPtr lpApplicationName, lpCommandLine;
 *     FlatPtr lpProcessAttributes, lpThreadAttributes;
 *     BOOL bInheritHandles;
 *     DWORD dwCreationFlags;
 *     FlatPtr lpEnvironment, lpCurrentDirectory;
 *     FlatPtr lpStartupInfo;
 *   };                                     // Result: FlatPtr lpProcessInformation
 *
 *   struct SECURITY_ATTRIBUTES { DWORD nLength; FlatPtr lpSecurityDescriptor; BOOL bInheritHandle; };
 *   struct STARTUPINFOW {
 *     DWORD cb;
 *     FlatPtr lpReserved, lpDesktop, lpTitle;
 *     DWORD dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
 *     WORD wShowWindow, cbReserved2;
 *     FlatPtr lpReserved2;
 *     HANDLE hStdInput, hStdOutput, hStdError;
 *   };
 *   struct PROCESS_INFORMATION { HANDLE hProcess, hThread; DWORD dwProcessId, dwThreadId; };
 */
#define CREATE_PROCESS 0xE3F2
/* DWORD dwDesiredAccess; BOOL bInheritHandle; DWORD dwProcessId */
#define OPEN_PROCESS 0x4BA7
/* HANDLE hProcess; UINT uExitCode */
#define TERMINATE_PROCESS 0x78DD
/* HANDLE hHandle; DWORD dwMilliseconds. Nothing else is done in the meantime. */
#define WAIT_FOR_SINGLE_OBJECT 0x75C0
/* HANDLE hProcess. Result: FlatPtr lpExitCode */
#define GET_EXIT_CODE_PROCESS 0x34E2
/* HANDLE hObject; PVOID Callback, Context; DWORD dwMilliseconds, dwFlags. Result: FlatPtr phNewWaitObject */
#define REGISTER_WAIT_FOR_SINGLE_OBJECT 0x6325
/* From ssh-bridge: PVOID Callback, lpParameter; BOOLEAN TimerOrWaitFired. The first two are the Callback and the Context from before, so there may be many at the same time. */
#define WAIT_FOR_SINGLE_OBJECT_CALLBACK 0x5F69
/* HANDLE WaitHandle */
#define UNREGISTER_WAIT 0x4F80
/* HANDLE hThread */
#define RESUME_THREAD 0x8D01

/* ------------------------------------------------- and all they start --
 *
 * What a process starts is in the same job. If that has JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, all of it ends
 * with the connection.
 */

/* FlatPtr lpJobAttributes, lpName */
#define CREATE_JOB_OBJECT 0xDF9C
/* HANDLE hJob; DWORD JobObjectInformationClass; FlatPtr lpJobObjectInformation; DWORD cbJobObjectInformationLength. For the class 9, it is JOBOBJECT_EXTENDED_LIMIT_INFORMATION, of 112 bytes. LimitFlags is after the first 16. */
#define SET_INFORMATION_JOB_OBJECT 0xFC61
/* HANDLE hJob, hProcess */
#define ASSIGN_PROCESS_TO_JOB_OBJECT 0xA663
/* HANDLE hJob; UINT uExitCode */
#define TERMINATE_JOB_OBJECT 0xE907

/* ---------------------------------------------------------- consoles --
 *
 * There is one for each shell, and ssh-bridge goes to it for as long as it takes.
 */

/* DWORD dwProcessId */
#define ATTACH_CONSOLE 0x357A
/* Nothing */
#define FREE_CONSOLE 0xBA84
/* DWORD dwCtrlEvent, dwProcessGroupId */
#define GENERATE_CONSOLE_CTRL_EVENT 0xD33A
/*
 * HANDLE hConsoleInput; FlatPtr lpBuffer; DWORD nLength. Result: FlatPtr lpNumberOfEventsWritten. The handle is that of CONIN$, and lpBuffer INPUT_RECORD[], of 20 bytes each:
 *
 *   struct INPUT_RECORD { WORD EventType, wNothing; BOOL bKeyDown; WORD wRepeatCount, wVirtualKeyCode, wVirtualScanCode; WCHAR UnicodeChar; DWORD dwControlKeyState; };
 */
#define WRITE_CONSOLE_INPUT 0x125D

/* ------------------------------------------------- handles and files -- */

/* DWORD nStdHandle. Those of the connection. */
#define GET_STD_HANDLE 0x92E5
/* HANDLE hObject; DWORD dwMask, dwFlags */
#define SET_HANDLE_INFORMATION 0xFF8E
/* FlatPtr lpFileName; DWORD dwDesiredAccess, dwShareMode; FlatPtr lpSecurityAttributes; DWORD dwCreationDisposition, dwFlagsAndAttributes; HANDLE hTemplateFile. What has FILE_ATTRIBUTE_TEMPORARY goes with the connection. NUL is the file with nothing in it, on every system. */
#define CREATE_FILE 0x1CCD
/* HANDLE hFile; FlatPtr lpBuffer; DWORD nNumberOfBytesToWrite; FlatPtr lpOverlapped. Result: FlatPtr lpNumberOfBytesWritten */
#define WRITE_FILE 0xE9FB
/* HANDLE hObject */
#define CLOSE_HANDLE 0x81A7
/* FlatPtr lpFileName */
#define DELETE_FILE 0x3338
/* DWORD nBufferLength. Result: FlatPtr lpBuffer, with whatever is between a folder and a name there at its end */
#define GET_TEMP_PATH 0x98E4
/* FlatPtr lpPathName, lpSecurityAttributes. It goes with the connection, if there is nothing left in it. */
#define CREATE_DIRECTORY 0xBBAE
/* FlatPtr lpPathName */
#define REMOVE_DIRECTORY 0x0613
/* FlatPtr lpszLongPath; DWORD cchBuffer. Result: FlatPtr lpszShortPath */
#define GET_SHORT_PATH_NAME 0xC8D9
/* FlatPtr lpName; DWORD nSize. Result: FlatPtr lpBuffer. If that has no room for all of it, it is nothing, and Return how much it would take. */
#define GET_ENVIRONMENT_VARIABLE 0xAA60

/* Of the errors of Windows, those that other systems have as well. */
#define FILE_NOT_FOUND 2
#define PATH_NOT_FOUND 3
#define ACCESS_DENIED 5
#define INVALID_HANDLE 6
#define GEN_FAILURE 31
#define INVALID_PARAMETER 87
#define DISK_FULL 112
#define CALL_NOT_IMPLEMENTED 120
#define ALREADY_EXISTS 183
#define ENVVAR_NOT_FOUND 203
#define NOT_A_DIRECTORY 267

/* What all of them have to know of what comes with the calls. */
#define NO_HANDLE 0xffffffffU /* INVALID_HANDLE_VALUE, and WAIT_FAILED */
#define KILL_ON_CLOSE 0x2000 /* JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE */
#define TEMPORARY 0x100 /* FILE_ATTRIBUTE_TEMPORARY */
