/*
 * What JanAbliterated and ssh-bridge tell each other. All of it is calls of Windows, on every system.
 *
 * In a message, all numbers are little-endian, and nothing is between them. BOOL, DWORD and HANDLE have
 * 4 bytes, and WORD has 2. All texts are UTF-16LE. No pointer means anything to the other side, so
 * what it leads to is there in its place, also within a structure:
 *
 *   struct FlatPtr {
 *     uint32_t DataLength;                 // 0 is nullptr
 *     unsigned char Data[DataLength];
 *   };
 *
 * Every message begins with what it is, and how much there is to pass over if nobody knows that:
 *
 *   struct UnknownCommand {
 *     uint16_t MethodCRC;                  // the CRC-32 of the name, its two halves put together with xor
 *     uint32_t ParamLength;                // of what comes after this
 *   };
 *
 * Jan asks one thing after the other, and there is one answer to each, in the same order. It has
 * the same MethodCRC. Whatever a function writes to where a pointer leads is not in the question, but in the answer:
 *
 *   struct Result {
 *     UnknownCommand Identifier;
 *     BOOL Return;                         // or what else the function gives
 *     DWORD LastError;                     // of Windows, on every system. 120 if this does not know the method
 *     // and here a FlatPtr for each of those pointers, in their order
 *   };
 *
 * One ssh-bridge stays and is asked for everything but a shell. For each shell, there is another
 * one over a connection of its own, which it hands over. They are the same program.
 */

/*
 * The first message is from ssh-bridge. Something else may have been printed before it.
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

/*
 * CreateProcessW. The standard handles are those of Windows itself for this connection: STD_INPUT_HANDLE,
 * STD_OUTPUT_HANDLE and STD_ERROR_HANDLE. With them, the connection belongs to the new process: what comes
 * after the answer is what that prints, and what it is to read, and there are no more messages.
 * Where that is possible, ssh-bridge becomes the process. Otherwise it waits for its end, says
 * ProcessExited on stderr, as not every SSH server passes an exit code on as it is, and ends with the same one.
 *
 * PIPE between two of the character 1 in lpCommandLine becomes the number of the handle hStdInput, and the
 * process has nothing on its standard input then.
 *
 *   struct StartProcess {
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
#define START_PROCESS 0xFE02
/* From ssh-bridge, whenever one that it has started ends: struct { UnknownCommand Identifier; DWORD dwProcessId, dwExitCode; } */
#define PROCESS_EXITED 0x9CF5

/* At the console of that process: struct { UnknownCommand Identifier; DWORD dwProcessId, dwCtrlEvent; } */
#define GENERATE_CONSOLE_CTRL_EVENT 0xD33A
/* The same: struct { UnknownCommand Identifier; DWORD dwProcessId; FlatPtr lpBuffer; } The buffer is INPUT_RECORD[], of 20 bytes each. */
#define WRITE_CONSOLE_INPUT 0xD92D

/* With all it has started, if bTree, and with so long a wait until it is gone: struct { UnknownCommand Identifier; DWORD dwProcessId, uExitCode; BOOL bTree; DWORD dwMilliseconds; } */
#define TERMINATE_PROCESS 0x78DD
/* Whether that is to happen when the connection ends: struct { UnknownCommand Identifier; DWORD dwProcessId; BOOL bWatch; } */
#define WATCH_PROCESS 0x6189

/* As in Windows, and only there: lpFileName, dwDesiredAccess, dwShareMode, lpSecurityAttributes, dwCreationDisposition, dwFlagsAndAttributes, hTemplateFile. Return is the HANDLE. */
#define CREATE_FILE 0x3249
/* struct { UnknownCommand Identifier; HANDLE hObject; } */
#define CLOSE_HANDLE 0x81A7

/* Where the files of the next two are, which go together with ssh-bridge. Result: FlatPtr lpBuffer */
#define GET_TEMP_FOLDER 0x252C
/* struct { UnknownCommand Identifier; FlatPtr lpFileName, lpBuffer; } */
#define SAVE_FILE 0xB92F
/* struct { UnknownCommand Identifier; FlatPtr lpFileName; } */
#define DELETE_FILE 0xA97D

/* struct { UnknownCommand Identifier; FlatPtr lpName; } Result: FlatPtr lpBuffer */
#define GET_ENVIRONMENT_VARIABLE 0x584C
/* In ASCII, if there is such a name: struct { UnknownCommand Identifier; FlatPtr lpszLongPath; } Result: FlatPtr lpszShortPath */
#define GET_SHORT_PATH_NAME 0x6D60

/* Of the errors of Windows, those that other systems have as well. */
#define FILE_NOT_FOUND 2
#define ACCESS_DENIED 5
#define INVALID_HANDLE 6
#define GEN_FAILURE 31
#define INVALID_PARAMETER 87
#define DISK_FULL 112
#define CALL_NOT_IMPLEMENTED 120
#define ENVVAR_NOT_FOUND 203
#define TIMED_OUT 258
#define NOT_A_DIRECTORY 267
