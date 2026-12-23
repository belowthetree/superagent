#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/*
 * superagent low-level Win32 keyboard hook helper (WH_KEYBOARD_LL).
 * Runs outside Electron's JS thread so the hook callback completes in microseconds
 * and never triggers Windows LowLevelHooksTimeout (~200-300ms).
 *
 * Stdout emits newline-delimited JSON events.
 * Stdin accepts line commands: "pause", "resume", "reset", "quit".
 * argv[1] (optional): parent process PID to watch for crash self-destruct.
 */

enum HookEventType {
  EV_READY = 1,
  EV_ALT_TAB = 2,
  EV_ALT_SHIFT_TAB = 3,
  EV_ALT_RELEASE = 4,
  EV_CANCEL = 5,
  EV_NAV_LEFT = 6,
  EV_NAV_RIGHT = 7,
  EV_NAV_UP = 8,
  EV_NAV_DOWN = 9
};

#define RING_CAP 64

static CRITICAL_SECTION g_cs;
static HANDLE g_evt = NULL;
static HHOOK g_hook = NULL;
static DWORD g_mainThreadId = 0;

static volatile LONG g_enabled = 1;
static volatile LONG g_altTabActive = 0;
static volatile LONG g_stopping = 0;

static int g_ring[RING_CAP];
static int g_head = 0;
static int g_tail = 0;

static void enqueue_event(int ev) {
  EnterCriticalSection(&g_cs);
  int next = (g_head + 1) % RING_CAP;
  if (next != g_tail) {
    g_ring[g_head] = ev;
    g_head = next;
  }
  LeaveCriticalSection(&g_cs);
  if (g_evt) {
    SetEvent(g_evt);
  }
}

static const char* event_to_json(int ev) {
  switch (ev) {
    case EV_READY: return "{\"type\":\"ready\"}\n";
    case EV_ALT_TAB: return "{\"type\":\"alt-tab\",\"shift\":false}\n";
    case EV_ALT_SHIFT_TAB: return "{\"type\":\"alt-tab\",\"shift\":true}\n";
    case EV_ALT_RELEASE: return "{\"type\":\"alt-release\"}\n";
    case EV_CANCEL: return "{\"type\":\"cancel\"}\n";
    case EV_NAV_LEFT: return "{\"type\":\"nav\",\"dir\":\"left\"}\n";
    case EV_NAV_RIGHT: return "{\"type\":\"nav\",\"dir\":\"right\"}\n";
    case EV_NAV_UP: return "{\"type\":\"nav\",\"dir\":\"up\"}\n";
    case EV_NAV_DOWN: return "{\"type\":\"nav\",\"dir\":\"down\"}\n";
    default: return NULL;
  }
}

static DWORD WINAPI writer_thread(LPVOID unused) {
  (void)unused;
  for (;;) {
    WaitForSingleObject(g_evt, 100);
    for (;;) {
      int ev = 0;
      EnterCriticalSection(&g_cs);
      if (g_tail != g_head) {
        ev = g_ring[g_tail];
        g_tail = (g_tail + 1) % RING_CAP;
      }
      LeaveCriticalSection(&g_cs);
      if (ev == 0) break;
      const char* line = event_to_json(ev);
      if (line) {
        fputs(line, stdout);
        fflush(stdout);
      }
    }
    if (InterlockedCompareExchange(&g_stopping, 0, 0) != 0) {
      break;
    }
  }
  return 0;
}

static DWORD WINAPI stdin_thread(LPVOID unused) {
  (void)unused;
  char buf[128];
  while (fgets(buf, sizeof(buf), stdin) != NULL) {
    size_t len = strlen(buf);
    while (len > 0 && (buf[len - 1] == '\r' || buf[len - 1] == '\n' || buf[len - 1] == ' ')) {
      buf[--len] = '\0';
    }
    if (strcmp(buf, "quit") == 0) {
      PostThreadMessageW(g_mainThreadId, WM_QUIT, 0, 0);
      return 0;
    } else if (strcmp(buf, "pause") == 0) {
      InterlockedExchange(&g_enabled, 0);
      InterlockedExchange(&g_altTabActive, 0);
    } else if (strcmp(buf, "resume") == 0) {
      InterlockedExchange(&g_enabled, 1);
    } else if (strcmp(buf, "reset") == 0) {
      InterlockedExchange(&g_altTabActive, 0);
    }
  }
  /* Parent closed stdin pipe -> auto-exit to avoid leaving orphaned hook */
  PostThreadMessageW(g_mainThreadId, WM_QUIT, 0, 0);
  return 0;
}

static DWORD WINAPI parent_watch_thread(LPVOID param) {
  DWORD parentPid = (DWORD)(ULONG_PTR)param;
  HANDLE hParent = OpenProcess(SYNCHRONIZE, FALSE, parentPid);
  if (!hParent) {
    /* Parent already exited or unreachable -> self-destruct immediately */
    PostThreadMessageW(g_mainThreadId, WM_QUIT, 0, 0);
    return 0;
  }
  WaitForSingleObject(hParent, INFINITE);
  CloseHandle(hParent);
  PostThreadMessageW(g_mainThreadId, WM_QUIT, 0, 0);
  return 0;
}

static LRESULT CALLBACK low_level_keyboard_proc(int nCode, WPARAM wParam, LPARAM lParam) {
  if (nCode == HC_ACTION && InterlockedCompareExchange(&g_enabled, 0, 0) != 0) {
    const KBDLLHOOKSTRUCT* kb = (const KBDLLHOOKSTRUCT*)lParam;
    int isDown = (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN);
    int isUp = (wParam == WM_KEYUP || wParam == WM_SYSKEYUP);
    int ctrlDown = (GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0;
    int shiftDown = (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
    int altDown = ((kb->flags & LLKHF_ALTDOWN) != 0) || ((GetAsyncKeyState(VK_MENU) & 0x8000) != 0);
    LONG active = InterlockedCompareExchange(&g_altTabActive, 0, 0);

    if (kb->vkCode == VK_TAB && altDown && !ctrlDown) {
      if (isDown) {
        InterlockedExchange(&g_altTabActive, 1);
        enqueue_event(shiftDown ? EV_ALT_SHIFT_TAB : EV_ALT_TAB);
        return 1;
      }
      if (isUp && active) {
        return 1;
      }
    }

    if (active) {
      if (isUp && kb->vkCode == VK_TAB) {
        return 1;
      }
      if (isDown && !ctrlDown) {
        if (kb->vkCode == VK_LEFT) { enqueue_event(EV_NAV_LEFT); return 1; }
        if (kb->vkCode == VK_RIGHT) { enqueue_event(EV_NAV_RIGHT); return 1; }
        if (kb->vkCode == VK_UP) { enqueue_event(EV_NAV_UP); return 1; }
        if (kb->vkCode == VK_DOWN) { enqueue_event(EV_NAV_DOWN); return 1; }
        if (kb->vkCode == VK_ESCAPE) {
          InterlockedExchange(&g_altTabActive, 0);
          enqueue_event(EV_CANCEL);
          return 1;
        }
      }
      if (isUp && (kb->vkCode == VK_LMENU || kb->vkCode == VK_RMENU || kb->vkCode == VK_MENU)) {
        InterlockedExchange(&g_altTabActive, 0);
        enqueue_event(EV_ALT_RELEASE);
        /* Pass through so OS clears Alt modifier cleanly */
        return CallNextHookEx(g_hook, nCode, wParam, lParam);
      }
    }
  }
  return CallNextHookEx(g_hook, nCode, wParam, lParam);
}

int main(int argc, char** argv) {
  g_mainThreadId = GetCurrentThreadId();
  InitializeCriticalSection(&g_cs);
  g_evt = CreateEventW(NULL, FALSE, FALSE, NULL);
  if (!g_evt) {
    DeleteCriticalSection(&g_cs);
    return 1;
  }

  HANDLE hWriter = CreateThread(NULL, 0, writer_thread, NULL, 0, NULL);
  HANDLE hStdin = CreateThread(NULL, 0, stdin_thread, NULL, 0, NULL);
  (void)hStdin;

  if (argc >= 2) {
    DWORD parentPid = (DWORD)strtoul(argv[1], NULL, 10);
    if (parentPid > 0) {
      HANDLE hWatch = CreateThread(NULL, 0, parent_watch_thread, (LPVOID)(ULONG_PTR)parentPid, 0, NULL);
      if (hWatch) CloseHandle(hWatch);
    }
  }

  g_hook = SetWindowsHookExW(WH_KEYBOARD_LL, low_level_keyboard_proc, GetModuleHandleW(NULL), 0);
  if (!g_hook) {
    fputs("{\"type\":\"error\",\"message\":\"SetWindowsHookExW failed\"}\n", stdout);
    fflush(stdout);
    InterlockedExchange(&g_stopping, 1);
    SetEvent(g_evt);
    if (hWriter) {
      WaitForSingleObject(hWriter, 500);
      CloseHandle(hWriter);
    }
    CloseHandle(g_evt);
    DeleteCriticalSection(&g_cs);
    return 2;
  }

  enqueue_event(EV_READY);

  MSG msg;
  while (GetMessageW(&msg, NULL, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }

  UnhookWindowsHookEx(g_hook);
  g_hook = NULL;

  InterlockedExchange(&g_stopping, 1);
  SetEvent(g_evt);
  if (hWriter) {
    WaitForSingleObject(hWriter, 500);
    CloseHandle(hWriter);
  }
  CloseHandle(g_evt);
  DeleteCriticalSection(&g_cs);
  return 0;
}
