#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif

#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <knownfolders.h>
#include <objbase.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#define DEFAULT_WATCH_MS 4000
#define EXIT_STATUS_BREAKPOINT 0x80000003UL
#define EXIT_STATUS_ILLEGAL_INSTRUCTION 0xC000001DUL

typedef struct {
  wchar_t* data;
  size_t len;
  size_t cap;
} WStrBuf;

static BOOL wbuf_init(WStrBuf* b, size_t initialCap) {
  b->data = (wchar_t*)malloc(initialCap * sizeof(wchar_t));
  if (!b->data) {
    b->len = 0;
    b->cap = 0;
    return FALSE;
  }
  b->data[0] = L'\0';
  b->len = 0;
  b->cap = initialCap;
  return TRUE;
}

static void wbuf_free(WStrBuf* b) {
  free(b->data);
  b->data = NULL;
  b->len = 0;
  b->cap = 0;
}

static BOOL wbuf_reserve(WStrBuf* b, size_t extra) {
  size_t needed = b->len + extra + 1;
  if (needed <= b->cap) return TRUE;
  size_t newCap = b->cap > 0 ? b->cap : 256;
  while (newCap < needed) {
    if (newCap > ((size_t)-1) / 2) return FALSE;
    newCap *= 2;
  }
  wchar_t* next = (wchar_t*)realloc(b->data, newCap * sizeof(wchar_t));
  if (!next) return FALSE;
  b->data = next;
  b->cap = newCap;
  return TRUE;
}

static BOOL wbuf_append_char(WStrBuf* b, wchar_t ch) {
  if (!wbuf_reserve(b, 1)) return FALSE;
  b->data[b->len++] = ch;
  b->data[b->len] = L'\0';
  return TRUE;
}

static BOOL wbuf_append_n(WStrBuf* b, wchar_t ch, size_t count) {
  if (count == 0) return TRUE;
  if (!wbuf_reserve(b, count)) return FALSE;
  for (size_t i = 0; i < count; ++i) {
    b->data[b->len++] = ch;
  }
  b->data[b->len] = L'\0';
  return TRUE;
}

static BOOL wbuf_append_str(WStrBuf* b, const wchar_t* s) {
  size_t n = wcslen(s);
  if (n == 0) return TRUE;
  if (!wbuf_reserve(b, n)) return FALSE;
  memcpy(b->data + b->len, s, n * sizeof(wchar_t));
  b->len += n;
  b->data[b->len] = L'\0';
  return TRUE;
}

/* Exact Microsoft CommandLineToArgvW quoting rules. */
static BOOL append_quoted_arg(WStrBuf* b, const wchar_t* arg) {
  if (b->len > 0 && !wbuf_append_char(b, L' ')) return FALSE;

  BOOL needsQuotes = (arg[0] == L'\0');
  for (const wchar_t* p = arg; *p != L'\0'; ++p) {
    if (*p == L' ' || *p == L'\t' || *p == L'"') {
      needsQuotes = TRUE;
      break;
    }
  }

  if (!needsQuotes) {
    return wbuf_append_str(b, arg);
  }

  if (!wbuf_append_char(b, L'"')) return FALSE;

  for (const wchar_t* p = arg;; ++p) {
    size_t numBackslashes = 0;
    while (*p == L'\\') {
      ++p;
      ++numBackslashes;
    }

    if (*p == L'\0') {
      if (!wbuf_append_n(b, L'\\', numBackslashes * 2)) return FALSE;
      break;
    } else if (*p == L'"') {
      if (!wbuf_append_n(b, L'\\', numBackslashes * 2 + 1)) return FALSE;
      if (!wbuf_append_char(b, L'"')) return FALSE;
    } else {
      if (!wbuf_append_n(b, L'\\', numBackslashes)) return FALSE;
      if (!wbuf_append_char(b, *p)) return FALSE;
    }
  }

  return wbuf_append_char(b, L'"');
}

static wchar_t* get_module_path(void) {
  DWORD cap = 1024;
  while (cap <= 32768) {
    wchar_t* buf = (wchar_t*)malloc(cap * sizeof(wchar_t));
    if (!buf) return NULL;
    DWORD n = GetModuleFileNameW(NULL, buf, cap);
    if (n == 0) {
      free(buf);
      return NULL;
    }
    if (n < cap - 1) {
      return buf;
    }
    free(buf);
    cap *= 2;
  }
  return NULL;
}

static wchar_t* get_env_dup(const wchar_t* name) {
  DWORD needed = GetEnvironmentVariableW(name, NULL, 0);
  if (needed == 0) return NULL;
  wchar_t* buf = (wchar_t*)malloc((needed + 1) * sizeof(wchar_t));
  if (!buf) return NULL;
  DWORD n = GetEnvironmentVariableW(name, buf, needed + 1);
  if (n == 0 || n >= needed + 1) {
    free(buf);
    return NULL;
  }
  return buf;
}

static BOOL env_is_non_empty(const wchar_t* name) {
  wchar_t tmp[4];
  DWORD n = GetEnvironmentVariableW(name, tmp, 4);
  return n > 0;
}

static BOOL env_equals(const wchar_t* name, const wchar_t* expected) {
  wchar_t* val = get_env_dup(name);
  if (!val) return FALSE;
  BOOL eq = (wcscmp(val, expected) == 0);
  free(val);
  return eq;
}

static void strip_trailing_seps(wchar_t* path) {
  size_t len = wcslen(path);
  while (len > 0 && (path[len - 1] == L'\\' || path[len - 1] == L'/')) {
    /* Preserve drive root like "C:\" */
    if (len == 3 && path[1] == L':' && (path[2] == L'\\' || path[2] == L'/')) {
      break;
    }
    path[--len] = L'\0';
  }
}

static wchar_t* join_path(const wchar_t* dir, const wchar_t* leaf) {
  WStrBuf b;
  if (!wbuf_init(&b, 256)) return NULL;
  if (!wbuf_append_str(&b, dir)) {
    wbuf_free(&b);
    return NULL;
  }
  strip_trailing_seps(b.data);
  b.len = wcslen(b.data);
  if (b.len > 0 && b.data[b.len - 1] != L'\\' && b.data[b.len - 1] != L'/') {
    if (!wbuf_append_char(&b, L'\\')) {
      wbuf_free(&b);
      return NULL;
    }
  }
  if (!wbuf_append_str(&b, leaf)) {
    wbuf_free(&b);
    return NULL;
  }
  return b.data;
}

static wchar_t* resolve_default_user_data_dir(const wchar_t* exeDir) {
  /* 优先读取 APPDATA 环境变量，跳过 SHGetKnownFolderPath / OLE COM 初始化开销 */
  wchar_t* appData = get_env_dup(L"APPDATA");
  if (appData && appData[0] != L'\0') {
    wchar_t* result = join_path(appData, L"superagent");
    free(appData);
    if (result) {
      CreateDirectoryW(result, NULL);
      return result;
    }
  } else {
    free(appData);
  }

  PWSTR roaming = NULL;
  HRESULT hr = SHGetKnownFolderPath(&FOLDERID_RoamingAppData, KF_FLAG_CREATE, NULL, &roaming);
  if (SUCCEEDED(hr) && roaming && roaming[0] != L'\0') {
    wchar_t* result = join_path(roaming, L"superagent");
    CoTaskMemFree(roaming);
    if (result) {
      CreateDirectoryW(result, NULL);
      return result;
    }
  }
  if (roaming) {
    CoTaskMemFree(roaming);
  }

  wchar_t* fallback = join_path(exeDir, L"userdata-runtime");
  if (fallback) {
    CreateDirectoryW(fallback, NULL);
  }
  return fallback;
}

static void append_launcher_log(
    const wchar_t* userDataDir,
    const wchar_t* logDir,
    const wchar_t* logPath,
    const char* utf8Msg) {
  if (!userDataDir || !logDir || !logPath || !utf8Msg) return;

  CreateDirectoryW(userDataDir, NULL);
  CreateDirectoryW(logDir, NULL);

  HANDLE hFile = CreateFileW(
      logPath,
      FILE_APPEND_DATA,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      NULL,
      OPEN_ALWAYS,
      FILE_ATTRIBUTE_NORMAL,
      NULL);
  if (hFile == INVALID_HANDLE_VALUE) return;

  SYSTEMTIME st;
  GetLocalTime(&st);

  char header[96];
  int headerLen = snprintf(
      header,
      sizeof(header),
      "[%04u-%02u-%02u %02u:%02u:%02u.%03u] [win-launcher] ",
      st.wYear,
      st.wMonth,
      st.wDay,
      st.wHour,
      st.wMinute,
      st.wSecond,
      st.wMilliseconds);

  DWORD written = 0;
  if (headerLen > 0) {
    WriteFile(hFile, header, (DWORD)headerLen, &written, NULL);
  }
  size_t msgLen = strlen(utf8Msg);
  if (msgLen > 0) {
    WriteFile(hFile, utf8Msg, (DWORD)msgLen, &written, NULL);
  }
  WriteFile(hFile, "\r\n", 2, &written, NULL);
  CloseHandle(hFile);
}

static void show_error_dialog(BOOL suppressDialog, const wchar_t* message) {
  if (suppressDialog) return;
  MessageBoxW(NULL, message, L"Superagent \u542F\u52A8\u5931\u8D25", MB_OK | MB_ICONERROR);
}

static wchar_t* build_command_line(
    const wchar_t* runtimeExe,
    int argc,
    wchar_t** argv,
    BOOL passthrough,
    BOOL addNoSandbox,
    const wchar_t* addUserDataDir) {
  WStrBuf b;
  if (!wbuf_init(&b, 512)) return NULL;

  if (!append_quoted_arg(&b, runtimeExe)) {
    wbuf_free(&b);
    return NULL;
  }

  if (!passthrough) {
    if (addNoSandbox) {
      if (!append_quoted_arg(&b, L"--no-sandbox")) {
        wbuf_free(&b);
        return NULL;
      }
    }
    if (addUserDataDir && addUserDataDir[0] != L'\0') {
      WStrBuf udFlag;
      if (!wbuf_init(&udFlag, 256)) {
        wbuf_free(&b);
        return NULL;
      }
      if (!wbuf_append_str(&udFlag, L"--user-data-dir=") ||
          !wbuf_append_str(&udFlag, addUserDataDir) ||
          !append_quoted_arg(&b, udFlag.data)) {
        wbuf_free(&udFlag);
        wbuf_free(&b);
        return NULL;
      }
      wbuf_free(&udFlag);
    }
  }

  for (int i = 1; i < argc; ++i) {
    if (!append_quoted_arg(&b, argv[i])) {
      wbuf_free(&b);
      return NULL;
    }
  }

  return b.data;
}

static BOOL is_existing_dir(const wchar_t* path) {
  if (!path || path[0] == L'\0') return FALSE;
  DWORD attrs = GetFileAttributesW(path);
  return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
}

static BOOL is_path_equal_or_inside(const wchar_t* candidate, const wchar_t* dir) {
  if (!candidate || !dir || candidate[0] == L'\0' || dir[0] == L'\0') return FALSE;
  wchar_t* candNorm = _wcsdup(candidate);
  wchar_t* dirNorm = _wcsdup(dir);
  if (!candNorm || !dirNorm) {
    free(candNorm);
    free(dirNorm);
    return FALSE;
  }
  for (wchar_t* p = candNorm; *p != L'\0'; ++p) {
    if (*p == L'/') *p = L'\\';
  }
  for (wchar_t* p = dirNorm; *p != L'\0'; ++p) {
    if (*p == L'/') *p = L'\\';
  }
  strip_trailing_seps(candNorm);
  strip_trailing_seps(dirNorm);
  size_t candLen = wcslen(candNorm);
  size_t dirLen = wcslen(dirNorm);
  BOOL match = FALSE;
  if (dirLen > 0 && candLen >= dirLen && _wcsnicmp(candNorm, dirNorm, dirLen) == 0) {
    if (dirNorm[dirLen - 1] == L'\\') {
      match = TRUE;
    } else {
      match = (candNorm[dirLen] == L'\0' || candNorm[dirLen] == L'\\');
    }
  }
  free(candNorm);
  free(dirNorm);
  return match;
}

static wchar_t* resolve_safe_working_dir(
    const wchar_t* exeDir,
    const wchar_t* defaultUserDataDir) {
  wchar_t* userProfile = get_env_dup(L"USERPROFILE");
  if (userProfile) {
    if (is_existing_dir(userProfile) && !is_path_equal_or_inside(userProfile, exeDir)) {
      return userProfile;
    }
    free(userProfile);
  }
  if (is_existing_dir(defaultUserDataDir) && !is_path_equal_or_inside(defaultUserDataDir, exeDir)) {
    return _wcsdup(defaultUserDataDir);
  }
  wchar_t tmp[MAX_PATH];
  DWORD n = GetTempPathW(MAX_PATH, tmp);
  if (n > 0 && n < MAX_PATH) {
    strip_trailing_seps(tmp);
    if (is_existing_dir(tmp) && !is_path_equal_or_inside(tmp, exeDir)) {
      return _wcsdup(tmp);
    }
  }
  return NULL;
}

static BOOL launch_runtime(
    const wchar_t* runtimeExe,
    wchar_t* cmdLine,
    const wchar_t* workingDir,
    DWORD waitMs,
    BOOL useReadyHandshake,
    BOOL* stillRunning,
    DWORD* exitCode,
    DWORD* lastErr) {
  STARTUPINFOW si;
  PROCESS_INFORMATION pi;
  ZeroMemory(&si, sizeof(si));
  si.cb = sizeof(si);
  ZeroMemory(&pi, sizeof(pi));

  *stillRunning = FALSE;
  *exitCode = 1;
  *lastErr = 0;

  HANDLE hReadyEvent = NULL;
  if (useReadyHandshake) {
    wchar_t readyEventName[96];
    _snwprintf(
        readyEventName,
        sizeof(readyEventName) / sizeof(readyEventName[0]),
        L"Local\\SuperagentLauncherReady_%lu_%lu",
        (unsigned long)GetCurrentProcessId(),
        (unsigned long)GetTickCount());
    readyEventName[(sizeof(readyEventName) / sizeof(readyEventName[0])) - 1] = L'\0';
    hReadyEvent = CreateEventW(NULL, TRUE, FALSE, readyEventName);
    if (hReadyEvent) {
      SetEnvironmentVariableW(L"SUPERAGENT_LAUNCHER_READY_EVENT", readyEventName);
    }
  }

  BOOL ok = CreateProcessW(
      runtimeExe,
      cmdLine,
      NULL,
      NULL,
      TRUE,
      0,
      NULL,
      workingDir,
      &si,
      &pi);
  if (hReadyEvent) {
    SetEnvironmentVariableW(L"SUPERAGENT_LAUNCHER_READY_EVENT", NULL);
  }
  if (!ok) {
    *lastErr = GetLastError();
    if (hReadyEvent) CloseHandle(hReadyEvent);
    return FALSE;
  }

  CloseHandle(pi.hThread);

  HANDLE waitHandles[2] = { pi.hProcess, hReadyEvent };
  DWORD handleCount = hReadyEvent ? 2 : 1;
  DWORD waitRes = WaitForMultipleObjects(handleCount, waitHandles, FALSE, waitMs);
  if (waitRes == WAIT_TIMEOUT || (hReadyEvent && waitRes == WAIT_OBJECT_0 + 1)) {
    *stillRunning = TRUE;
    *exitCode = 0;
  } else if (waitRes == WAIT_OBJECT_0) {
    *stillRunning = FALSE;
    if (!GetExitCodeProcess(pi.hProcess, exitCode)) {
      *lastErr = GetLastError();
      *exitCode = 1;
    }
  } else {
    *lastErr = GetLastError();
    *stillRunning = FALSE;
    *exitCode = 1;
  }

  if (hReadyEvent) CloseHandle(hReadyEvent);
  CloseHandle(pi.hProcess);
  return TRUE;
}

int WINAPI wWinMain(HINSTANCE hInstance, HINSTANCE hPrevInstance, PWSTR lpCmdLine, int nCmdShow) {
  (void)hInstance;
  (void)hPrevInstance;
  (void)lpCmdLine;
  (void)nCmdShow;

  wchar_t* exePath = get_module_path();
  if (!exePath) {
    show_error_dialog(FALSE, L"\u65E0\u6CD5\u83B7\u53D6\u5F53\u524D\u53EF\u6267\u884C\u6587\u4EF6\u8DEF\u5F84\u3002");
    return 1;
  }

  wchar_t* exeDir = _wcsdup(exePath);
  free(exePath);
  if (!exeDir) {
    show_error_dialog(FALSE, L"\u5185\u5B58\u4E0D\u8DB3\uFF0C\u65E0\u6CD5\u542F\u52A8 Superagent\u3002");
    return 1;
  }
  wchar_t* lastSep = wcsrchr(exeDir, L'\\');
  wchar_t* lastSlash = wcsrchr(exeDir, L'/');
  if (lastSlash && (!lastSep || lastSlash > lastSep)) {
    lastSep = lastSlash;
  }
  if (lastSep) {
    if (lastSep == exeDir + 2 && exeDir[1] == L':') {
      lastSep[1] = L'\0';
    } else {
      *lastSep = L'\0';
    }
  }

  wchar_t* runtimeExe = join_path(exeDir, L"superagent-runtime.exe");
  wchar_t* defaultUserDataDir = resolve_default_user_data_dir(exeDir);
  wchar_t* logDir = defaultUserDataDir ? join_path(defaultUserDataDir, L"logs") : NULL;
  wchar_t* logPath = logDir ? join_path(logDir, L"startup.log") : NULL;

  BOOL runAsNode = env_is_non_empty(L"ELECTRON_RUN_AS_NODE");
  BOOL waitForever =
      env_equals(L"SUPERAGENT_SMOKE_TEST", L"1") ||
      env_equals(L"SUPERAGENT_LIVENESS_TEST", L"1") ||
      env_equals(L"SUPERAGENT_LAUNCHER_WAIT", L"1");
  BOOL suppressDialog = waitForever;

  if (!runtimeExe || GetFileAttributesW(runtimeExe) == INVALID_FILE_ATTRIBUTES) {
    append_launcher_log(
        defaultUserDataDir,
        logDir,
        logPath,
        "missing runtime executable superagent-runtime.exe");
    WStrBuf msg;
    if (wbuf_init(&msg, 512)) {
      wbuf_append_str(&msg, L"\u672A\u627E\u5230\u8FD0\u884C\u65F6\u6587\u4EF6 superagent-runtime.exe\u3002\n\u8BF7\u786E\u8BA4\u5DF2\u5B8C\u6574\u89E3\u538B\u538B\u7F29\u5305\u3002");
      if (logPath) {
        wbuf_append_str(&msg, L"\n\n\u65E5\u5FD7\u8DEF\u5F84\uFF1A\n");
        wbuf_append_str(&msg, logPath);
      }
      show_error_dialog(suppressDialog, msg.data);
      wbuf_free(&msg);
    }
    free(exeDir);
    free(runtimeExe);
    free(defaultUserDataDir);
    free(logDir);
    free(logPath);
    return 1;
  }

  int argc = 0;
  wchar_t** argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (!argv) {
    append_launcher_log(defaultUserDataDir, logDir, logPath, "CommandLineToArgvW failed");
    show_error_dialog(suppressDialog, L"\u89E3\u6790\u542F\u52A8\u53C2\u6570\u5931\u8D25\u3002");
    free(exeDir);
    free(runtimeExe);
    free(defaultUserDataDir);
    free(logDir);
    free(logPath);
    return 1;
  }

  if (runAsNode) {
    free(exeDir);
    wchar_t* cmdLine = build_command_line(runtimeExe, argc, argv, TRUE, FALSE, NULL);
    LocalFree(argv);
    if (!cmdLine) {
      append_launcher_log(defaultUserDataDir, logDir, logPath, "failed to build passthrough command line");
      free(runtimeExe);
      free(defaultUserDataDir);
      free(logDir);
      free(logPath);
      return 1;
    }
    BOOL stillRunning = FALSE;
    DWORD exitCode = 1;
    DWORD lastErr = 0;
    BOOL started = launch_runtime(runtimeExe, cmdLine, NULL, INFINITE, FALSE, &stillRunning, &exitCode, &lastErr);
    free(cmdLine);
    if (!started) {
      char errBuf[128];
      snprintf(errBuf, sizeof(errBuf), "CreateProcessW failed in ELECTRON_RUN_AS_NODE mode (error=%lu)", (unsigned long)lastErr);
      append_launcher_log(defaultUserDataDir, logDir, logPath, errBuf);
    }
    free(runtimeExe);
    free(defaultUserDataDir);
    free(logDir);
    free(logPath);
    return started ? (int)exitCode : 1;
  }

  wchar_t* safeWorkDir = resolve_safe_working_dir(exeDir, defaultUserDataDir);
  free(exeDir);
  if (safeWorkDir) {
    SetCurrentDirectoryW(safeWorkDir);
  }

  BOOL hasUserDataDir = FALSE;
  BOOL hasNoSandbox = FALSE;
  for (int i = 1; i < argc; ++i) {
    if (_wcsicmp(argv[i], L"--user-data-dir") == 0 ||
        _wcsnicmp(argv[i], L"--user-data-dir=", 16) == 0) {
      hasUserDataDir = TRUE;
    }
    if (_wcsicmp(argv[i], L"--no-sandbox") == 0) {
      hasNoSandbox = TRUE;
    }
  }

  const wchar_t* userDataArg = hasUserDataDir ? NULL : defaultUserDataDir;
  DWORD watchMs = waitForever ? INFINITE : DEFAULT_WATCH_MS;
  BOOL useReadyHandshake = !waitForever;

  wchar_t* cmdLine = build_command_line(runtimeExe, argc, argv, FALSE, FALSE, userDataArg);
  if (!cmdLine) {
    LocalFree(argv);
    append_launcher_log(defaultUserDataDir, logDir, logPath, "failed to build runtime command line");
    show_error_dialog(suppressDialog, L"\u6784\u9020\u542F\u52A8\u547D\u4EE4\u5931\u8D25\u3002");
    free(safeWorkDir);
    free(runtimeExe);
    free(defaultUserDataDir);
    free(logDir);
    free(logPath);
    return 1;
  }

  BOOL stillRunning = FALSE;
  DWORD exitCode = 1;
  DWORD lastErr = 0;
  BOOL started = launch_runtime(runtimeExe, cmdLine, safeWorkDir, watchMs, useReadyHandshake, &stillRunning, &exitCode, &lastErr);
  free(cmdLine);

  if (!started) {
    LocalFree(argv);
    char errBuf[128];
    snprintf(errBuf, sizeof(errBuf), "CreateProcessW failed (error=%lu)", (unsigned long)lastErr);
    append_launcher_log(defaultUserDataDir, logDir, logPath, errBuf);
    wchar_t msg[768];
    _snwprintf(
        msg,
        sizeof(msg) / sizeof(msg[0]),
        L"\u65E0\u6CD5\u542F\u52A8 superagent-runtime.exe\uFF08\u9519\u8BEF\u7801 %lu\uFF09\u3002\n\n\u65E5\u5FD7\u8DEF\u5F84\uFF1A\n%s",
        (unsigned long)lastErr,
        logPath ? logPath : L"");
    msg[(sizeof(msg) / sizeof(msg[0])) - 1] = L'\0';
    show_error_dialog(suppressDialog, msg);
    free(safeWorkDir);
    free(runtimeExe);
    free(defaultUserDataDir);
    free(logDir);
    free(logPath);
    return 1;
  }

  if (stillRunning || exitCode == 0) {
    LocalFree(argv);
    free(safeWorkDir);
    free(runtimeExe);
    free(defaultUserDataDir);
    free(logDir);
    free(logPath);
    return 0;
  }

  if (!hasNoSandbox &&
      (exitCode == EXIT_STATUS_BREAKPOINT || exitCode == EXIT_STATUS_ILLEGAL_INSTRUCTION)) {
    char retryLog[200];
    snprintf(
        retryLog,
        sizeof(retryLog),
        "runtime exited early with 0x%08lX (Windows sandbox/mitigation init failure); retrying with --no-sandbox",
        (unsigned long)exitCode);
    append_launcher_log(defaultUserDataDir, logDir, logPath, retryLog);

    wchar_t* retryCmd = build_command_line(runtimeExe, argc, argv, FALSE, TRUE, userDataArg);
    if (retryCmd) {
      started = launch_runtime(runtimeExe, retryCmd, safeWorkDir, watchMs, useReadyHandshake, &stillRunning, &exitCode, &lastErr);
      free(retryCmd);
      if (!started) {
        char errBuf[128];
        snprintf(errBuf, sizeof(errBuf), "CreateProcessW failed on --no-sandbox retry (error=%lu)", (unsigned long)lastErr);
        append_launcher_log(defaultUserDataDir, logDir, logPath, errBuf);
        exitCode = 1;
      } else if (stillRunning || exitCode == 0) {
        LocalFree(argv);
        free(safeWorkDir);
        free(runtimeExe);
        free(defaultUserDataDir);
        free(logDir);
        free(logPath);
        return 0;
      }
    }
  }

  LocalFree(argv);

  char fatalLog[160];
  snprintf(fatalLog, sizeof(fatalLog), "runtime exited prematurely with 0x%08lX", (unsigned long)exitCode);
  append_launcher_log(defaultUserDataDir, logDir, logPath, fatalLog);

  wchar_t msg[768];
  _snwprintf(
      msg,
      sizeof(msg) / sizeof(msg[0]),
      L"Superagent \u542F\u52A8\u5F02\u5E38\u9000\u51FA\uFF08\u9000\u51FA\u7801 0x%08lX\uFF09\u3002\n\n\u8BF7\u67E5\u770B\u542F\u52A8\u65E5\u5FD7\uFF1A\n%s",
      (unsigned long)exitCode,
      logPath ? logPath : L"");
  msg[(sizeof(msg) / sizeof(msg[0])) - 1] = L'\0';
  show_error_dialog(suppressDialog, msg);

  free(safeWorkDir);
  free(runtimeExe);
  free(defaultUserDataDir);
  free(logDir);
  free(logPath);
  return (int)exitCode;
}
