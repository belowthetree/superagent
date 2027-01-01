#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0600
#endif
#ifndef COBJMACROS
#define COBJMACROS
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <objbase.h>
#include <oleauto.h>
#include <uiautomation.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#ifndef ABM_REMOVE
#define ABM_REMOVE 0x00000001
#endif
#ifndef ABM_SETSTATE
#define ABM_SETSTATE 0x0000000a
#endif
#ifndef VK_NONAME
#define VK_NONAME 0xFC
#endif
#ifndef BM_CLICK
#define BM_CLICK 0x00F5
#endif
#ifndef ASFW_ANY
#define ASFW_ANY ((DWORD)-1)
#endif

static const GUID SA_CLSID_CUIAutomation =
  { 0xff48dba4, 0x60ef, 0x4201, { 0xaa, 0x87, 0x54, 0x10, 0x3e, 0xef, 0x59, 0x4e } };
static const GUID SA_IID_IUIAutomation =
  { 0x30cbe57d, 0xd9d0, 0x452a, { 0xab, 0x13, 0x7a, 0xc5, 0xac, 0x48, 0x25, 0xee } };
static const GUID SA_IID_IUIAutomationInvokePattern =
  { 0xfb377fbe, 0x8ea6, 0x46d5, { 0x9c, 0x73, 0x64, 0x99, 0x64, 0x2d, 0x30, 0x59 } };

static volatile LONG g_trayOverflowBusy = 0;
static volatile LONG g_lastOverflowHideTick = 0;

/*
 * superagent 底层 Win32 钩子辅助进程（独立高优先级键鼠钩子线程 + WinEvent 线程）。
 * 运行在 Electron 的 JS 线程之外，且低级键鼠钩子与 WinEvent/任务栏 IPC 线程物理隔离，
 * 因此回调可在纳秒～微秒级内完成，绝不会因 explorer.exe 卡顿触发 LowLevelHooksTimeout。
 *
 * stdout 输出换行分隔的 JSON 事件。
 * stdin 接受按行输入以下命令："pause"、"resume"、"reset"、
 * "wind-pause"、"wind-resume"、"tiling-pause"、"tiling-resume"、
 * "winarrow-pause"、"winarrow-resume"、
 * "overlay-arm <overlayHwnd> [keepHwnd ...]"、"overlay-disarm"、
 * "appbar-track <hwnd>"、"appbar-untrack <hwnd>"、"appbar-clear"、
 * "taskbar-hide <prevState> <autoHideChanged>"、
 * "taskbar-autohide <prevState> <autoHideChanged>"、"taskbar-restore"、
 * "tray-overflow-toggle"、"quit"。
 * argv[1]（可选）：要监控的父进程 PID，用于在父进程崩溃时自动退出。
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
  EV_NAV_DOWN = 9,
  EV_WIN_FOREGROUND = 10,
  EV_WIN_SHOW = 11,
  EV_WIN_HIDE = 12,
  EV_WIN_DESTROY = 13,
  EV_WIN_MINIMIZE = 14,
  EV_WIN_RESTORE = 15,
  EV_WIN_DRAG_START = 16,
  EV_WIN_DRAG_MOVE = 17,
  EV_WIN_DRAG_END = 18,
  EV_CTRL_ALT_TAB = 19,
  EV_CTRL_ALT_SHIFT_TAB = 20,
  EV_NAV_HOME = 21,
  EV_NAV_END = 22,
  EV_CONFIRM = 23,
  EV_CLOSE_SELECTED = 24,
  EV_WIN_D = 25,
  EV_WIN_ARROW_LEFT = 26,
  EV_WIN_ARROW_RIGHT = 27,
  EV_WIN_ARROW_UP = 28,
  EV_WIN_ARROW_DOWN = 29,
  EV_CTRL_WIN_ARROW_LEFT = 30,
  EV_CTRL_WIN_ARROW_RIGHT = 31,
  EV_CTRL_WIN_ARROW_UP = 32,
  EV_CTRL_WIN_ARROW_DOWN = 33,
  EV_WIN_N = 34,
  EV_WIN_M = 35,
  EV_ALT_SPACE = 36,
  EV_WIN_TAP = 37,
  EV_OUTSIDE_CLICK = 38,
  EV_WIN_E = 39,
  EV_WIN_S = 40,
  EV_WIN_W = 41,
  EV_SHIFT_WIN_ARROW_LEFT = 42,
  EV_SHIFT_WIN_ARROW_RIGHT = 43,
  EV_TRAY_CORNER_HOVER = 44,
  EV_WIN_Q = 45
};

struct HookEvent {
  int type;
  unsigned long long hwnd;
  int x;
  int y;
  int shift;
};

#define RING_CAP 256

#define MOD_BIT_LCTRL  0x01
#define MOD_BIT_RCTRL  0x02
#define MOD_BIT_LSHIFT 0x04
#define MOD_BIT_RSHIFT 0x08
#define MOD_BIT_LALT   0x10
#define MOD_BIT_RALT   0x20
#define MOD_BIT_LWIN   0x40
#define MOD_BIT_RWIN   0x80

static CRITICAL_SECTION g_cs;
static HANDLE g_evt = NULL;
static HHOOK g_hook = NULL;
static HHOOK g_mouseHook = NULL;
static HWINEVENTHOOK g_winHooks[4] = { NULL, NULL, NULL, NULL };
static HWINEVENTHOOK g_dragLocHook = NULL;
static DWORD g_weFlags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS;
static DWORD g_mainThreadId = 0;
static DWORD g_inputThreadId = 0;
static HANDLE g_inputReadyEvt = NULL;
static volatile LONG g_inputInitOk = 0;
static DWORD g_parentPid = 0;

static volatile LONG g_modMask = 0;
static volatile LONG g_enabled = 1;
static volatile LONG g_winDEnabled = 1;
static volatile LONG g_winDSwallowed = 0;
static volatile LONG g_winEEnabled = 0;
static volatile LONG g_winESwallowed = 0;
static volatile LONG g_winSEnabled = 0;
static volatile LONG g_winSSwallowed = 0;
static volatile LONG g_winWEnabled = 0;
static volatile LONG g_winWSwallowed = 0;
static volatile LONG g_winQEnabled = 1;
static volatile LONG g_winQSwallowed = 0;
static volatile LONG g_tilingWinEnabled = 0;
static volatile LONG g_winArrowEnabled = 0;
static volatile LONG g_winArrowSwallowed[4] = { 0, 0, 0, 0 };
static volatile LONG g_winNSwallowed = 0;
static volatile LONG g_winMSwallowed = 0;
static volatile LONG g_tilingAltTabSwallowed = 0;
static volatile LONG g_winTapEnabled = 1;
static volatile LONG g_winKeyDown = 0;
static volatile LONG g_winComboUsed = 0;
static volatile LONG g_altSpaceSwallowed = 0;

#define MAX_OVERLAY_KEEP_HWNDS 8
struct OverlayTargetSnap {
  HWND overlayHwnd;
  int keepCount;
  HWND keepHwnds[MAX_OVERLAY_KEEP_HWNDS];
};
static volatile LONG g_overlayArmed = 0;
static volatile LONG g_overlaySeq = 0;
static struct OverlayTargetSnap g_overlaySnap;

static volatile LONG g_altTabActive = 0;
static volatile LONG g_stopping = 0;
#define WM_APP_TASKBAR_HIDE     (WM_APP + 1)
#define WM_APP_TASKBAR_AUTOHIDE (WM_APP + 2)
#define WM_APP_TASKBAR_RESTORE  (WM_APP + 3)

static volatile LONG g_hideTaskbarGuard = 0;
static volatile LONG g_taskbarHiddenByUs = 0;
static volatile LONG g_taskbarDirty = 0;
static volatile LONG g_autoHideModified = 0;
static HANDLE g_guardEvent = NULL;
#define MAX_APPBARS 16
static HWND g_appBarHwnds[MAX_APPBARS];
static int g_appBarCount = 0;
static LPARAM g_origTaskbarState = 0;
static ULONGLONG g_lastTrayHideTs = 0;
static UINT_PTR g_trayTimerId = 0;
static UINT_PTR g_trayCornerTimerId = 0;
static ULONGLONG g_lastTrayCornerEmitTick = 0;
static ULONGLONG g_cornerHoverStartTick = 0;
static int g_cornerNeedsLeave = 0;
static unsigned long long g_draggingHwnd = 0;
static ULONGLONG g_lastDragEmit = 0;

static void show_all_taskbars_sync(int cmdShow) {
  HWND tray = FindWindowW(L"Shell_TrayWnd", NULL);
  if (tray) {
    ShowWindow(tray, cmdShow);
  }
  HWND sec = NULL;
  while ((sec = FindWindowExW(NULL, sec, L"Shell_SecondaryTrayWnd", NULL)) != NULL) {
    ShowWindow(sec, cmdShow);
  }
}

static void show_all_taskbars_async(int cmdShow) {
  HWND tray = FindWindowW(L"Shell_TrayWnd", NULL);
  if (tray) {
    ShowWindowAsync(tray, cmdShow);
  }
  HWND sec = NULL;
  while ((sec = FindWindowExW(NULL, sec, L"Shell_SecondaryTrayWnd", NULL)) != NULL) {
    ShowWindowAsync(sec, cmdShow);
  }
}

static void open_guard_event_if_needed(void) {
  if (g_guardEvent || g_parentPid == 0) return;
  wchar_t name[96];
  swprintf(name, 96, L"Local\\SuperagentTaskbarGuard_%lu", (unsigned long)g_parentPid);
  g_guardEvent = OpenEventW(SYNCHRONIZE, FALSE, name);
}

static int is_taskbar_hide_guarded(void) {
  if (InterlockedCompareExchange(&g_hideTaskbarGuard, 0, 0) == 0) {
    return 0;
  }
  if (g_guardEvent && WaitForSingleObject(g_guardEvent, 0) != WAIT_OBJECT_0) {
    InterlockedExchange(&g_hideTaskbarGuard, 0);
    return 0;
  }
  return 1;
}

static void kill_tray_corner_timer(void) {
  if (g_trayCornerTimerId) {
    KillTimer(NULL, g_trayCornerTimerId);
    g_trayCornerTimerId = 0;
  }
  g_cornerHoverStartTick = 0;
  g_cornerNeedsLeave = 0;
}

static void hide_visible_taskbars_if_guarded(void) {
  if (!is_taskbar_hide_guarded()) {
    return;
  }
  HWND tray = FindWindowW(L"Shell_TrayWnd", NULL);
  if (tray && IsWindowVisible(tray)) {
    ShowWindowAsync(tray, SW_HIDE);
  }
  HWND sec = NULL;
  while ((sec = FindWindowExW(NULL, sec, L"Shell_SecondaryTrayWnd", NULL)) != NULL) {
    if (IsWindowVisible(sec)) {
      ShowWindowAsync(sec, SW_HIDE);
    }
  }
}

static void track_appbar_hwnd(HWND h) {
  if (h == NULL) return;
  EnterCriticalSection(&g_cs);
  for (int i = 0; i < g_appBarCount; i++) {
    if (g_appBarHwnds[i] == h) {
      LeaveCriticalSection(&g_cs);
      return;
    }
  }
  if (g_appBarCount < MAX_APPBARS) {
    g_appBarHwnds[g_appBarCount++] = h;
  }
  LeaveCriticalSection(&g_cs);
}

static void untrack_appbar_hwnd(HWND h) {
  if (h == NULL) return;
  EnterCriticalSection(&g_cs);
  for (int i = 0; i < g_appBarCount; i++) {
    if (g_appBarHwnds[i] == h) {
      for (int j = i; j < g_appBarCount - 1; j++) {
        g_appBarHwnds[j] = g_appBarHwnds[j + 1];
      }
      g_appBarCount--;
      g_appBarHwnds[g_appBarCount] = NULL;
      break;
    }
  }
  LeaveCriticalSection(&g_cs);
}

static void clear_appbar_hwnds(void) {
  EnterCriticalSection(&g_cs);
  g_appBarCount = 0;
  LeaveCriticalSection(&g_cs);
}

static void perform_taskbar_and_appbar_restore(int removeAppBar, int syncShow) {
  if (g_trayTimerId) {
    KillTimer(NULL, g_trayTimerId);
    g_trayTimerId = 0;
  }
  kill_tray_corner_timer();
  LONG wasHidden = InterlockedExchange(&g_hideTaskbarGuard, 0) | InterlockedExchange(&g_taskbarHiddenByUs, 0);

  LPARAM origState = 0;
  HWND appBarHwnds[MAX_APPBARS];
  int appBarCount = 0;
  EnterCriticalSection(&g_cs);
  origState = g_origTaskbarState;
  appBarCount = g_appBarCount;
  for (int i = 0; i < appBarCount; i++) {
    appBarHwnds[i] = g_appBarHwnds[i];
  }
  if (removeAppBar) {
    g_appBarCount = 0;
  }
  LeaveCriticalSection(&g_cs);

  if (removeAppBar && appBarCount > 0) {
    for (int i = 0; i < appBarCount; i++) {
      if (appBarHwnds[i] == NULL) continue;
      APPBARDATA abd;
      memset(&abd, 0, sizeof(abd));
      abd.cbSize = sizeof(APPBARDATA);
      abd.hWnd = appBarHwnds[i];
      SHAppBarMessage(ABM_REMOVE, &abd);
    }
  }

  if (wasHidden != 0) {
    if (syncShow) {
      show_all_taskbars_sync(SW_SHOW);
    } else {
      show_all_taskbars_async(SW_SHOW);
    }
  }

  if (InterlockedExchange(&g_autoHideModified, 0) != 0) {
    HWND tray = FindWindowW(L"Shell_TrayWnd", NULL);
    if (tray) {
      APPBARDATA abd;
      memset(&abd, 0, sizeof(abd));
      abd.cbSize = sizeof(APPBARDATA);
      abd.hWnd = tray;
      abd.lParam = origState;
      SHAppBarMessage(ABM_SETSTATE, &abd);
    }
  }
}

static void restore_taskbar_if_needed(void) {
  int dirty = (InterlockedExchange(&g_taskbarDirty, 0) != 0);
  int hasAppBar = 0;
  EnterCriticalSection(&g_cs);
  hasAppBar = (g_appBarCount > 0);
  LeaveCriticalSection(&g_cs);
  if (!dirty && !hasAppBar) {
    return;
  }
  perform_taskbar_and_appbar_restore(1, 1);
}

static struct HookEvent g_ring[RING_CAP];
static int g_head = 0;
static int g_tail = 0;

static void enqueue_event_ex(int ev, unsigned long long hwnd, int x, int y, int shift) {
  EnterCriticalSection(&g_cs);
  int next = (g_head + 1) % RING_CAP;
  if (next != g_tail) {
    g_ring[g_head].type = ev;
    g_ring[g_head].hwnd = hwnd;
    g_ring[g_head].x = x;
    g_ring[g_head].y = y;
    g_ring[g_head].shift = shift;
    g_head = next;
  }
  LeaveCriticalSection(&g_cs);
  if (g_evt) {
    SetEvent(g_evt);
  }
}

static void enqueue_event(int ev) {
  enqueue_event_ex(ev, 0, 0, 0, 0);
}

static void write_event_json(const struct HookEvent* e) {
  switch (e->type) {
    case EV_READY:
      fputs("{\"type\":\"ready\"}\n", stdout);
      break;
    case EV_ALT_TAB:
      fputs("{\"type\":\"alt-tab\",\"shift\":false}\n", stdout);
      break;
    case EV_ALT_SHIFT_TAB:
      fputs("{\"type\":\"alt-tab\",\"shift\":true}\n", stdout);
      break;
    case EV_CTRL_ALT_TAB:
      fputs("{\"type\":\"ctrl-alt-tab\",\"shift\":false}\n", stdout);
      break;
    case EV_CTRL_ALT_SHIFT_TAB:
      fputs("{\"type\":\"ctrl-alt-tab\",\"shift\":true}\n", stdout);
      break;
    case EV_ALT_RELEASE:
      fputs("{\"type\":\"alt-release\"}\n", stdout);
      break;
    case EV_CONFIRM:
      fputs("{\"type\":\"confirm\"}\n", stdout);
      break;
    case EV_CLOSE_SELECTED:
      fputs("{\"type\":\"close-selected\"}\n", stdout);
      break;
    case EV_CANCEL:
      fputs("{\"type\":\"cancel\"}\n", stdout);
      break;
    case EV_NAV_LEFT:
      fputs("{\"type\":\"nav\",\"dir\":\"left\"}\n", stdout);
      break;
    case EV_NAV_RIGHT:
      fputs("{\"type\":\"nav\",\"dir\":\"right\"}\n", stdout);
      break;
    case EV_NAV_UP:
      fputs("{\"type\":\"nav\",\"dir\":\"up\"}\n", stdout);
      break;
    case EV_NAV_DOWN:
      fputs("{\"type\":\"nav\",\"dir\":\"down\"}\n", stdout);
      break;
    case EV_NAV_HOME:
      fputs("{\"type\":\"nav\",\"dir\":\"home\"}\n", stdout);
      break;
    case EV_NAV_END:
      fputs("{\"type\":\"nav\",\"dir\":\"end\"}\n", stdout);
      break;
    case EV_WIN_D:
      fputs("{\"type\":\"win-d\"}\n", stdout);
      break;
    case EV_WIN_E:
      fputs("{\"type\":\"win-e\"}\n", stdout);
      break;
    case EV_WIN_S:
      fputs("{\"type\":\"win-s\"}\n", stdout);
      break;
    case EV_WIN_W:
      fputs("{\"type\":\"win-w\"}\n", stdout);
      break;
    case EV_WIN_Q:
      fputs("{\"type\":\"win-q\"}\n", stdout);
      break;
    case EV_WIN_ARROW_LEFT:
      fputs("{\"type\":\"win-arrow\",\"dir\":\"l\"}\n", stdout);
      break;
    case EV_WIN_ARROW_RIGHT:
      fputs("{\"type\":\"win-arrow\",\"dir\":\"r\"}\n", stdout);
      break;
    case EV_WIN_ARROW_UP:
      fputs("{\"type\":\"win-arrow\",\"dir\":\"u\"}\n", stdout);
      break;
    case EV_WIN_ARROW_DOWN:
      fputs("{\"type\":\"win-arrow\",\"dir\":\"d\"}\n", stdout);
      break;
    case EV_CTRL_WIN_ARROW_LEFT:
      fputs("{\"type\":\"ctrl-win-arrow\",\"dir\":\"l\"}\n", stdout);
      break;
    case EV_CTRL_WIN_ARROW_RIGHT:
      fputs("{\"type\":\"ctrl-win-arrow\",\"dir\":\"r\"}\n", stdout);
      break;
    case EV_CTRL_WIN_ARROW_UP:
      fputs("{\"type\":\"ctrl-win-arrow\",\"dir\":\"u\"}\n", stdout);
      break;
    case EV_CTRL_WIN_ARROW_DOWN:
      fputs("{\"type\":\"ctrl-win-arrow\",\"dir\":\"d\"}\n", stdout);
      break;
    case EV_SHIFT_WIN_ARROW_LEFT:
      fputs("{\"type\":\"shift-win-arrow\",\"dir\":\"l\"}\n", stdout);
      break;
    case EV_SHIFT_WIN_ARROW_RIGHT:
      fputs("{\"type\":\"shift-win-arrow\",\"dir\":\"r\"}\n", stdout);
      break;
    case EV_TRAY_CORNER_HOVER:
      fputs("{\"type\":\"tray-corner-hover\"}\n", stdout);
      break;
    case EV_WIN_N:
      fputs("{\"type\":\"win-n\"}\n", stdout);
      break;
    case EV_WIN_M:
      fputs("{\"type\":\"win-m\"}\n", stdout);
      break;
    case EV_ALT_SPACE:
      fputs("{\"type\":\"alt-space\"}\n", stdout);
      break;
    case EV_WIN_TAP:
      fputs("{\"type\":\"win-tap\"}\n", stdout);
      break;
    case EV_OUTSIDE_CLICK:
      fputs("{\"type\":\"outside-click\"}\n", stdout);
      break;
    case EV_WIN_FOREGROUND:
      fprintf(stdout, "{\"type\":\"win-foreground\",\"hwnd\":\"%llu\"}\n", e->hwnd);
      break;
    case EV_WIN_SHOW:
      fprintf(stdout, "{\"type\":\"win-show\",\"hwnd\":\"%llu\"}\n", e->hwnd);
      break;
    case EV_WIN_HIDE:
      fprintf(stdout, "{\"type\":\"win-hide\",\"hwnd\":\"%llu\"}\n", e->hwnd);
      break;
    case EV_WIN_DESTROY:
      fprintf(stdout, "{\"type\":\"win-destroy\",\"hwnd\":\"%llu\"}\n", e->hwnd);
      break;
    case EV_WIN_MINIMIZE:
      fprintf(stdout, "{\"type\":\"win-minimize\",\"hwnd\":\"%llu\"}\n", e->hwnd);
      break;
    case EV_WIN_RESTORE:
      fprintf(stdout, "{\"type\":\"win-restore\",\"hwnd\":\"%llu\"}\n", e->hwnd);
      break;
    case EV_WIN_DRAG_START:
      fprintf(stdout, "{\"type\":\"win-drag-start\",\"hwnd\":\"%llu\"}\n", e->hwnd);
      break;
    case EV_WIN_DRAG_MOVE:
      fprintf(stdout, "{\"type\":\"win-drag-move\",\"hwnd\":\"%llu\",\"x\":%d,\"y\":%d,\"shift\":%s}\n",
        e->hwnd, e->x, e->y, e->shift ? "true" : "false");
      break;
    case EV_WIN_DRAG_END:
      fprintf(stdout, "{\"type\":\"win-drag-end\",\"hwnd\":\"%llu\",\"x\":%d,\"y\":%d,\"shift\":%s}\n",
        e->hwnd, e->x, e->y, e->shift ? "true" : "false");
      break;
    default:
      return;
  }
  fflush(stdout);
}

static DWORD WINAPI writer_thread(LPVOID unused) {
  (void)unused;
  for (;;) {
    for (;;) {
      struct HookEvent ev;
      ev.type = 0;
      EnterCriticalSection(&g_cs);
      if (g_tail != g_head) {
        ev = g_ring[g_tail];
        g_tail = (g_tail + 1) % RING_CAP;
      }
      LeaveCriticalSection(&g_cs);
      if (ev.type == 0) break;
      write_event_json(&ev);
    }
    if (InterlockedCompareExchange(&g_stopping, 0, 0) != 0) {
      break;
    }
    WaitForSingleObject(g_evt, INFINITE);
  }
  return 0;
}

static int bstr_equals_w(BSTR b, const wchar_t* s) {
  if (!b || !s) return 0;
  return wcscmp(b, s) == 0;
}

static int is_tray_overflow_chevron(IUIAutomationElement* el, IUIAutomationTreeWalker* walker) {
  if (!el) return 0;
  BSTR aid = NULL;
  HRESULT hr = IUIAutomationElement_get_CurrentAutomationId(el, &aid);
  int isTrayIcon = (SUCCEEDED(hr) && bstr_equals_w(aid, L"SystemTrayIcon"));
  if (aid) SysFreeString(aid);
  if (!isTrayIcon) return 0;

  BSTR cls = NULL;
  hr = IUIAutomationElement_get_CurrentClassName(el, &cls);
  int isNormalBtn = (SUCCEEDED(hr) && bstr_equals_w(cls, L"SystemTray.NormalButton"));
  if (cls) SysFreeString(cls);

  /* 优先级 1：按 Fluent 图标字形（语言无关）匹配 */
  if (isNormalBtn && walker) {
    IUIAutomationElement* child = NULL;
    if (SUCCEEDED(IUIAutomationTreeWalker_GetFirstChildElement(walker, el, &child)) && child) {
      int siblingGuard = 0;
      while (child && siblingGuard < 16) {
        siblingGuard++;
        BSTR cName = NULL;
        int matchedGlyph = 0;
        if (SUCCEEDED(IUIAutomationElement_get_CurrentName(child, &cName)) && cName) {
          UINT len = SysStringLen(cName);
          if (len >= 1 && len <= 4) {
            for (UINT i = 0; i < len; i++) {
              wchar_t ch = cName[i];
              if (ch == 0xE971 || ch == 0xE972 || ch == 0xE70E || ch == 0xE70D) {
                matchedGlyph = 1;
                break;
              }
            }
          }
          SysFreeString(cName);
        }
        if (matchedGlyph) {
          IUIAutomationElement_Release(child);
          return 1;
        }
        IUIAutomationElement* next = NULL;
        if (FAILED(IUIAutomationTreeWalker_GetNextSiblingElement(walker, child, &next))) {
          next = NULL;
        }
        IUIAutomationElement_Release(child);
        child = next;
      }
      if (child) IUIAutomationElement_Release(child);
    }
  }

  /* 优先级 2：本地化名称兜底 */
  BSTR name = NULL;
  int matchedName = 0;
  if (SUCCEEDED(IUIAutomationElement_get_CurrentName(el, &name)) && name) {
    if (wcsstr(name, L"\u663E\u793A\u9690\u85CF\u7684\u56FE\u6807") != NULL ||
        wcsstr(name, L"Show hidden icons") != NULL ||
        wcsstr(name, L"Notification Chevron") != NULL) {
      matchedName = 1;
    }
    SysFreeString(name);
  }
  return matchedName;
}

static int invoke_win11_tray_chevron(HWND bridgeHwnd) {
  if (!bridgeHwnd || !IsWindow(bridgeHwnd)) return 0;
  HRESULT hrCo = CoInitializeEx(NULL, COINIT_MULTITHREADED);
  int shouldUninit = SUCCEEDED(hrCo);
  int invoked = 0;

  IUIAutomation* uia = NULL;
  IUIAutomationElement* root = NULL;
  IUIAutomationTreeWalker* walker = NULL;

  struct StackItem {
    IUIAutomationElement* el;
    int depth;
  };
  struct StackItem stack[512];
  int sp = 0;
  int visited = 0;

  if (FAILED(CoCreateInstance(
        &SA_CLSID_CUIAutomation,
        NULL,
        CLSCTX_INPROC_SERVER,
        &SA_IID_IUIAutomation,
        (void**)&uia)) || !uia) {
    goto cleanup;
  }
  if (FAILED(IUIAutomation_ElementFromHandle(uia, (UIA_HWND)bridgeHwnd, &root)) || !root) {
    goto cleanup;
  }
  if (FAILED(IUIAutomation_get_RawViewWalker(uia, &walker)) || !walker) {
    goto cleanup;
  }

  stack[sp].el = root;
  stack[sp].depth = 0;
  sp++;
  root = NULL;

  while (sp > 0 && visited < 512) {
    sp--;
    IUIAutomationElement* cur = stack[sp].el;
    int depth = stack[sp].depth;
    visited++;

    if (is_tray_overflow_chevron(cur, walker)) {
      IUIAutomationInvokePattern* inv = NULL;
      if (SUCCEEDED(IUIAutomationElement_GetCurrentPatternAs(
            cur,
            UIA_InvokePatternId,
            &SA_IID_IUIAutomationInvokePattern,
            (void**)&inv)) && inv) {
        if (SUCCEEDED(IUIAutomationInvokePattern_Invoke(inv))) {
          invoked = 1;
        }
        IUIAutomationInvokePattern_Release(inv);
      }
      IUIAutomationElement_Release(cur);
      break;
    }

    if (depth < 12) {
      IUIAutomationElement* child = NULL;
      if (SUCCEEDED(IUIAutomationTreeWalker_GetFirstChildElement(walker, cur, &child)) && child) {
        while (child) {
          IUIAutomationElement* next = NULL;
          if (FAILED(IUIAutomationTreeWalker_GetNextSiblingElement(walker, child, &next))) {
            next = NULL;
          }
          if (sp < 512) {
            stack[sp].el = child;
            stack[sp].depth = depth + 1;
            sp++;
          } else {
            IUIAutomationElement_Release(child);
          }
          child = next;
        }
      }
    }
    IUIAutomationElement_Release(cur);
  }

cleanup:
  while (sp > 0) {
    sp--;
    if (stack[sp].el) IUIAutomationElement_Release(stack[sp].el);
  }
  if (root) IUIAutomationElement_Release(root);
  if (walker) IUIAutomationTreeWalker_Release(walker);
  if (uia) IUIAutomation_Release(uia);
  if (shouldUninit) CoUninitialize();
  return invoked;
}

static DWORD WINAPI tray_overflow_worker_thread(LPVOID param) {
  (void)param;
  HWND ovXaml = FindWindowW(L"TopLevelWindowForOverflowXamlIsland", NULL);
  if (ovXaml && IsWindowVisible(ovXaml)) {
    HWND trayOpen = FindWindowW(L"Shell_TrayWnd", NULL);
    HWND bridgeOpen = trayOpen
      ? FindWindowExW(trayOpen, NULL, L"Windows.UI.Composition.DesktopWindowContentBridge", NULL)
      : NULL;
    if (!bridgeOpen || !invoke_win11_tray_chevron(bridgeOpen)) {
      ShowWindowAsync(ovXaml, SW_HIDE);
    }
    InterlockedExchange(&g_trayOverflowBusy, 0);
    return 0;
  }

  HWND ovClassic = FindWindowW(L"NotifyIconOverflowWindow", NULL);
  if (ovClassic && IsWindowVisible(ovClassic)) {
    ShowWindowAsync(ovClassic, SW_HIDE);
    InterlockedExchange(&g_trayOverflowBusy, 0);
    return 0;
  }

  LONG lastHide = InterlockedCompareExchange(&g_lastOverflowHideTick, 0, 0);
  if (lastHide != 0 && (DWORD)((DWORD)GetTickCount() - (DWORD)lastHide) < 350) {
    InterlockedExchange(&g_trayOverflowBusy, 0);
    return 0;
  }

  HWND tray = FindWindowW(L"Shell_TrayWnd", NULL);
  if (!tray) {
    InterlockedExchange(&g_trayOverflowBusy, 0);
    return 0;
  }

  HWND bridge = FindWindowExW(tray, NULL, L"Windows.UI.Composition.DesktopWindowContentBridge", NULL);
  if (bridge) {
    if (invoke_win11_tray_chevron(bridge)) {
      for (int i = 0; i < 5; i++) {
        Sleep(50);
        HWND ov = FindWindowW(L"TopLevelWindowForOverflowXamlIsland", NULL);
        if (ov && IsWindowVisible(ov)) {
          AllowSetForegroundWindow(ASFW_ANY);
          SetForegroundWindow(ov);
          break;
        }
      }
    }
  } else {
    HWND trayNotify = FindWindowExW(tray, NULL, L"TrayNotifyWnd", NULL);
    if (trayNotify) {
      HWND btn = FindWindowExW(trayNotify, NULL, L"Button", NULL);
      if (btn) {
        PostMessageW(btn, BM_CLICK, 0, 0);
      }
    }
  }

  InterlockedExchange(&g_trayOverflowBusy, 0);
  return 0;
}

static void tick_tray_corner_monitor(void) {
  if (InterlockedCompareExchange(&g_taskbarHiddenByUs, 0, 0) == 0) {
    kill_tray_corner_timer();
    return;
  }
  if (g_guardEvent && WaitForSingleObject(g_guardEvent, 0) != WAIT_OBJECT_0) {
    return;
  }

  HWND tray = FindWindowW(L"Shell_TrayWnd", NULL);
  HMONITOR hMon = tray
    ? MonitorFromWindow(tray, MONITOR_DEFAULTTOPRIMARY)
    : MonitorFromPoint((POINT){ 0, 0 }, MONITOR_DEFAULTTOPRIMARY);
  MONITORINFO mi;
  memset(&mi, 0, sizeof(mi));
  mi.cbSize = sizeof(mi);
  if (!GetMonitorInfoW(hMon, &mi)) return;

  POINT pt = { 0, 0 };
  if (!GetCursorPos(&pt)) return;
  ULONGLONG now = GetTickCount64();

  int monW = (int)(mi.rcMonitor.right - mi.rcMonitor.left);
  int cornerW = monW / 5;
  if (cornerW < 240) cornerW = 240;
  if (cornerW > 480) cornerW = 480;
  int inHotCorner = (
    pt.x >= mi.rcMonitor.right - cornerW &&
    pt.x <= mi.rcMonitor.right &&
    pt.y >= mi.rcMonitor.bottom - 3 &&
    pt.y <= mi.rcMonitor.bottom
  );
  if (!inHotCorner) {
    g_cornerHoverStartTick = 0;
    g_cornerNeedsLeave = 0;
    return;
  }
  if (g_cornerNeedsLeave || now - g_lastTrayCornerEmitTick < 800) {
    return;
  }
  if ((GetAsyncKeyState(VK_LBUTTON) & 0x8000) ||
      (GetAsyncKeyState(VK_RBUTTON) & 0x8000) ||
      (GetAsyncKeyState(VK_MBUTTON) & 0x8000) ||
      g_draggingHwnd != 0) {
    g_cornerHoverStartTick = 0;
    return;
  }

  HWND fg = GetForegroundWindow();
  if (fg && fg != tray && IsWindowVisible(fg) && !IsIconic(fg)) {
    DWORD fgPid = 0;
    GetWindowThreadProcessId(fg, &fgPid);
    if (g_parentPid == 0 || fgPid != g_parentPid) {
      RECT fgRc;
      if (GetWindowRect(fg, &fgRc) &&
          fgRc.left <= mi.rcMonitor.left + 4 &&
          fgRc.top <= mi.rcMonitor.top + 4 &&
          fgRc.right >= mi.rcMonitor.right - 4 &&
          fgRc.bottom >= mi.rcMonitor.bottom - 4) {
        LONG_PTR fgStyle = GetWindowLongPtrW(fg, GWL_STYLE);
        if (((fgStyle & WS_CAPTION) != WS_CAPTION) && ((fgStyle & WS_THICKFRAME) == 0)) {
          g_cornerHoverStartTick = 0;
          return;
        }
      }
    }
  }

  if (g_cornerHoverStartTick == 0) {
    g_cornerHoverStartTick = now;
    return;
  }
  if (now - g_cornerHoverStartTick >= 120) {
    g_cornerHoverStartTick = 0;
    g_lastTrayCornerEmitTick = now;
    g_cornerNeedsLeave = 1;
    enqueue_event(EV_TRAY_CORNER_HOVER);
  }
}

static DWORD WINAPI stdin_thread(LPVOID unused) {
  (void)unused;
  char buf[1024];
  while (fgets(buf, sizeof(buf), stdin) != NULL) {
    size_t len = strlen(buf);
    while (len > 0 && (buf[len - 1] == '\r' || buf[len - 1] == '\n' || buf[len - 1] == ' ')) {
      buf[--len] = '\0';
    }
    if (strcmp(buf, "quit") == 0) {
      InterlockedExchange(&g_hideTaskbarGuard, 0);
      PostThreadMessageW(g_mainThreadId, WM_QUIT, 0, 0);
      return 0;
    } else if (strcmp(buf, "pause") == 0) {
      InterlockedExchange(&g_enabled, 0);
      InterlockedExchange(&g_altTabActive, 0);
    } else if (strcmp(buf, "resume") == 0) {
      InterlockedExchange(&g_enabled, 1);
    } else if (strcmp(buf, "reset") == 0) {
      InterlockedExchange(&g_altTabActive, 0);
    } else if (strcmp(buf, "wind-pause") == 0) {
      InterlockedExchange(&g_winDEnabled, 0);
      InterlockedExchange(&g_winDSwallowed, 0);
    } else if (strcmp(buf, "wind-resume") == 0) {
      InterlockedExchange(&g_winDEnabled, 1);
    } else if (strcmp(buf, "wine-pause") == 0) {
      InterlockedExchange(&g_winEEnabled, 0);
      InterlockedExchange(&g_winESwallowed, 0);
    } else if (strcmp(buf, "wine-resume") == 0) {
      InterlockedExchange(&g_winEEnabled, 1);
    } else if (strcmp(buf, "wins-pause") == 0) {
      InterlockedExchange(&g_winSEnabled, 0);
      InterlockedExchange(&g_winSSwallowed, 0);
    } else if (strcmp(buf, "wins-resume") == 0) {
      InterlockedExchange(&g_winSEnabled, 1);
    } else if (strcmp(buf, "winw-pause") == 0) {
      InterlockedExchange(&g_winWEnabled, 0);
      InterlockedExchange(&g_winWSwallowed, 0);
    } else if (strcmp(buf, "winw-resume") == 0) {
      InterlockedExchange(&g_winWEnabled, 1);
    } else if (strcmp(buf, "winq-pause") == 0) {
      InterlockedExchange(&g_winQEnabled, 0);
      InterlockedExchange(&g_winQSwallowed, 0);
    } else if (strcmp(buf, "winq-resume") == 0) {
      InterlockedExchange(&g_winQEnabled, 1);
    } else if (strcmp(buf, "wintap-pause") == 0) {
      InterlockedExchange(&g_winTapEnabled, 0);
      InterlockedExchange(&g_winKeyDown, 0);
      InterlockedExchange(&g_winComboUsed, 0);
    } else if (strcmp(buf, "wintap-resume") == 0) {
      InterlockedExchange(&g_winTapEnabled, 1);
    } else if (strcmp(buf, "tiling-pause") == 0) {
      InterlockedExchange(&g_tilingWinEnabled, 0);
      InterlockedExchange(&g_winNSwallowed, 0);
      InterlockedExchange(&g_winMSwallowed, 0);
      InterlockedExchange(&g_tilingAltTabSwallowed, 0);
    } else if (strcmp(buf, "tiling-resume") == 0) {
      InterlockedExchange(&g_altTabActive, 0);
      InterlockedExchange(&g_tilingWinEnabled, 1);
    } else if (strcmp(buf, "winarrow-pause") == 0) {
      InterlockedExchange(&g_winArrowEnabled, 0);
      for (int i = 0; i < 4; i++) {
        InterlockedExchange(&g_winArrowSwallowed[i], 0);
      }
    } else if (strcmp(buf, "winarrow-resume") == 0) {
      InterlockedExchange(&g_winArrowEnabled, 1);
    } else if (strncmp(buf, "appbar-track ", 13) == 0) {
      unsigned long long h = strtoull(buf + 13, NULL, 10);
      if (h != 0) {
        track_appbar_hwnd((HWND)(ULONG_PTR)h);
      }
    } else if (strncmp(buf, "appbar-untrack ", 15) == 0) {
      unsigned long long h = strtoull(buf + 15, NULL, 10);
      if (h != 0) {
        untrack_appbar_hwnd((HWND)(ULONG_PTR)h);
      }
    } else if (strcmp(buf, "appbar-clear") == 0) {
      clear_appbar_hwnds();
    } else if (strncmp(buf, "taskbar-hide ", 13) == 0) {
      unsigned long origState = 0;
      int changed = 1;
      int parsed = sscanf(buf + 13, "%lu %d", &origState, &changed);
      if (parsed >= 1) {
        PostThreadMessageW(g_mainThreadId, WM_APP_TASKBAR_HIDE, (WPARAM)origState, (LPARAM)(changed != 0 ? 1 : 0));
      }
    } else if (strncmp(buf, "taskbar-autohide ", 17) == 0) {
      unsigned long origState = 0;
      int changed = 1;
      int parsed = sscanf(buf + 17, "%lu %d", &origState, &changed);
      if (parsed >= 1) {
        PostThreadMessageW(g_mainThreadId, WM_APP_TASKBAR_AUTOHIDE, (WPARAM)origState, (LPARAM)(changed != 0 ? 1 : 0));
      }
    } else if (strcmp(buf, "taskbar-restore") == 0) {
      InterlockedExchange(&g_hideTaskbarGuard, 0);
      PostThreadMessageW(g_mainThreadId, WM_APP_TASKBAR_RESTORE, 0, 0);
    } else if (strcmp(buf, "tray-overflow-toggle") == 0) {
      if (InterlockedCompareExchange(&g_trayOverflowBusy, 1, 0) == 0) {
        HANDLE hWorker = CreateThread(NULL, 0, tray_overflow_worker_thread, NULL, 0, NULL);
        if (hWorker) {
          CloseHandle(hWorker);
        } else {
          InterlockedExchange(&g_trayOverflowBusy, 0);
        }
      }
    } else if (strncmp(buf, "overlay-arm ", 12) == 0) {
      /* overlay-arm <overlayHwnd> [keepHwnd ...]：位于这些窗口内的点击不算“外部点击” */
      char* cursor = buf + 12;
      HWND overlay = (HWND)(ULONG_PTR)strtoull(cursor, &cursor, 10);
      HWND keep[MAX_OVERLAY_KEEP_HWNDS];
      int count = 0;
      while (count < MAX_OVERLAY_KEEP_HWNDS) {
        char* end = NULL;
        unsigned long long h = strtoull(cursor, &end, 10);
        if (end == cursor) break;
        cursor = end;
        if (h != 0) keep[count++] = (HWND)(ULONG_PTR)h;
      }
      if (overlay != NULL) {
        InterlockedIncrement(&g_overlaySeq);
        MemoryBarrier();
        g_overlaySnap.overlayHwnd = overlay;
        g_overlaySnap.keepCount = count;
        for (int i = 0; i < count; i++) {
          g_overlaySnap.keepHwnds[i] = keep[i];
        }
        MemoryBarrier();
        InterlockedIncrement(&g_overlaySeq);
        InterlockedExchange(&g_overlayArmed, 1);
      }
    } else if (strcmp(buf, "overlay-disarm") == 0) {
      InterlockedExchange(&g_overlayArmed, 0);
      InterlockedIncrement(&g_overlaySeq);
      MemoryBarrier();
      g_overlaySnap.overlayHwnd = NULL;
      g_overlaySnap.keepCount = 0;
      MemoryBarrier();
      InterlockedIncrement(&g_overlaySeq);
    }
  }
  /* 父进程关闭了 stdin 管道 -> 自动退出，避免留下孤立钩子 */
  PostThreadMessageW(g_mainThreadId, WM_QUIT, 0, 0);
  return 0;
}

static DWORD WINAPI parent_watch_thread(LPVOID param) {
  DWORD parentPid = (DWORD)(ULONG_PTR)param;
  HANDLE hParent = OpenProcess(SYNCHRONIZE, FALSE, parentPid);
  if (!hParent) {
    PostThreadMessageW(g_mainThreadId, WM_QUIT, 0, 0);
    return 0;
  }
  WaitForSingleObject(hParent, INFINITE);
  CloseHandle(hParent);
  PostThreadMessageW(g_mainThreadId, WM_QUIT, 0, 0);
  return 0;
}

static void suppress_modifier_tap(void) {
  INPUT inputs[2];
  memset(inputs, 0, sizeof(inputs));
  inputs[0].type = INPUT_KEYBOARD;
  inputs[0].ki.wVk = VK_NONAME;
  inputs[0].ki.dwFlags = 0;
  inputs[1].type = INPUT_KEYBOARD;
  inputs[1].ki.wVk = VK_NONAME;
  inputs[1].ki.dwFlags = KEYEVENTF_KEYUP;
  SendInput(2, inputs, sizeof(INPUT));
}

static BOOL WINAPI console_ctrl_handler(DWORD ctrlType) {
  if (ctrlType == CTRL_C_EVENT || ctrlType == CTRL_BREAK_EVENT) {
    /* 忽略开发控制台的 Ctrl+C，确保 parent_watch_thread 能继续存活以恢复 Windows 状态 */
    return TRUE;
  }
  if (ctrlType == CTRL_CLOSE_EVENT || ctrlType == CTRL_LOGOFF_EVENT || ctrlType == CTRL_SHUTDOWN_EVENT) {
    if (g_mainThreadId) {
      PostThreadMessageW(g_mainThreadId, WM_QUIT, 0, 0);
    }
    return TRUE;
  }
  return FALSE;
}

static LONG modifier_bit_for_vk(DWORD vk) {
  switch (vk) {
    case VK_LCONTROL: return MOD_BIT_LCTRL;
    case VK_RCONTROL: return MOD_BIT_RCTRL;
    case VK_CONTROL:  return (MOD_BIT_LCTRL | MOD_BIT_RCTRL);
    case VK_LSHIFT:   return MOD_BIT_LSHIFT;
    case VK_RSHIFT:   return MOD_BIT_RSHIFT;
    case VK_SHIFT:    return (MOD_BIT_LSHIFT | MOD_BIT_RSHIFT);
    case VK_LMENU:    return MOD_BIT_LALT;
    case VK_RMENU:    return MOD_BIT_RALT;
    case VK_MENU:     return (MOD_BIT_LALT | MOD_BIT_RALT);
    case VK_LWIN:     return MOD_BIT_LWIN;
    case VK_RWIN:     return MOD_BIT_RWIN;
    default:          return 0;
  }
}

static void init_modifier_mask_from_os(void) {
  LONG mask = 0;
  if (GetAsyncKeyState(VK_LCONTROL) & 0x8000) mask |= MOD_BIT_LCTRL;
  if (GetAsyncKeyState(VK_RCONTROL) & 0x8000) mask |= MOD_BIT_RCTRL;
  if (GetAsyncKeyState(VK_LSHIFT) & 0x8000)   mask |= MOD_BIT_LSHIFT;
  if (GetAsyncKeyState(VK_RSHIFT) & 0x8000)   mask |= MOD_BIT_RSHIFT;
  if (GetAsyncKeyState(VK_LMENU) & 0x8000)    mask |= MOD_BIT_LALT;
  if (GetAsyncKeyState(VK_RMENU) & 0x8000)    mask |= MOD_BIT_RALT;
  if (GetAsyncKeyState(VK_LWIN) & 0x8000)     mask |= MOD_BIT_LWIN;
  if (GetAsyncKeyState(VK_RWIN) & 0x8000)     mask |= MOD_BIT_RWIN;
  InterlockedExchange(&g_modMask, mask);
}

static int has_any_swallowed_key(void) {
  if (InterlockedCompareExchange(&g_winDSwallowed, 0, 0) != 0) return 1;
  if (InterlockedCompareExchange(&g_winESwallowed, 0, 0) != 0) return 1;
  if (InterlockedCompareExchange(&g_winSSwallowed, 0, 0) != 0) return 1;
  if (InterlockedCompareExchange(&g_winWSwallowed, 0, 0) != 0) return 1;
  if (InterlockedCompareExchange(&g_winQSwallowed, 0, 0) != 0) return 1;
  if (InterlockedCompareExchange(&g_altSpaceSwallowed, 0, 0) != 0) return 1;
  if (InterlockedCompareExchange(&g_tilingAltTabSwallowed, 0, 0) != 0) return 1;
  if (InterlockedCompareExchange(&g_winNSwallowed, 0, 0) != 0) return 1;
  if (InterlockedCompareExchange(&g_winMSwallowed, 0, 0) != 0) return 1;
  for (int i = 0; i < 4; i++) {
    if (InterlockedCompareExchange(&g_winArrowSwallowed[i], 0, 0) != 0) return 1;
  }
  return 0;
}

static LRESULT CALLBACK low_level_keyboard_proc(int nCode, WPARAM wParam, LPARAM lParam) {
  if (nCode == HC_ACTION) {
    const KBDLLHOOKSTRUCT* kb = (const KBDLLHOOKSTRUCT*)lParam;
    if (kb->flags & LLKHF_INJECTED) {
      return CallNextHookEx(g_hook, nCode, wParam, lParam);
    }
    int isDown = (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN);
    int isUp = (wParam == WM_KEYUP || wParam == WM_SYSKEYUP);
    LONG modBit = modifier_bit_for_vk(kb->vkCode);
    if (modBit != 0) {
      if (isDown) {
        InterlockedOr(&g_modMask, modBit);
      } else if (isUp) {
        InterlockedAnd(&g_modMask, ~modBit);
      }
    }

    /*
     * 零系统调用快速路径：无任何修饰键按下、Alt+Tab 未激活且无已吞按键等待抬起时，
     * 普通字符输入直接放行，避免每次击键触发 5 次 NtUserGetAsyncKeyState 内核态切换。
     */
    if (modBit == 0 &&
        (kb->flags & LLKHF_ALTDOWN) == 0 &&
        InterlockedCompareExchange(&g_modMask, 0, 0) == 0 &&
        InterlockedCompareExchange(&g_winKeyDown, 0, 0) == 0 &&
        InterlockedCompareExchange(&g_altTabActive, 0, 0) == 0 &&
        !has_any_swallowed_key()) {
      return CallNextHookEx(g_hook, nCode, wParam, lParam);
    }

    int ctrlDown = (GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0;
    int shiftDown = (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
    int altDown = ((kb->flags & LLKHF_ALTDOWN) != 0) || ((GetAsyncKeyState(VK_MENU) & 0x8000) != 0);
    int winDown = ((GetAsyncKeyState(VK_LWIN) & 0x8000) != 0) || ((GetAsyncKeyState(VK_RWIN) & 0x8000) != 0);

    /* 自愈修饰键位图：防止 UAC 或 Win+L 锁屏吞掉修饰键抬起事件后出现长期误判（保护修饰键按下当帧） */
    if (!ctrlDown && !(isDown && (modBit & (MOD_BIT_LCTRL | MOD_BIT_RCTRL)))) {
      InterlockedAnd(&g_modMask, ~(MOD_BIT_LCTRL | MOD_BIT_RCTRL));
    }
    if (!shiftDown && !(isDown && (modBit & (MOD_BIT_LSHIFT | MOD_BIT_RSHIFT)))) {
      InterlockedAnd(&g_modMask, ~(MOD_BIT_LSHIFT | MOD_BIT_RSHIFT));
    }
    if (!altDown && !(isDown && (modBit & (MOD_BIT_LALT | MOD_BIT_RALT)))) {
      InterlockedAnd(&g_modMask, ~(MOD_BIT_LALT | MOD_BIT_RALT));
    }
    if (!winDown && !(isDown && (modBit & (MOD_BIT_LWIN | MOD_BIT_RWIN)))) {
      InterlockedAnd(&g_modMask, ~(MOD_BIT_LWIN | MOD_BIT_RWIN));
    }

    /* 跟踪独立的 Win 键轻按，同时不吞掉 Win 按下事件，以便原生 Win 组合键继续生效 */
    int isWinKey = (kb->vkCode == VK_LWIN || kb->vkCode == VK_RWIN);
    if (InterlockedCompareExchange(&g_winKeyDown, 0, 0) != 0 && !winDown && !isWinKey) {
      InterlockedExchange(&g_winKeyDown, 0);
      InterlockedExchange(&g_winComboUsed, 0);
    }
    if (isWinKey && isDown) {
      if (InterlockedCompareExchange(&g_winKeyDown, 1, 0) == 0) {
        InterlockedExchange(&g_winComboUsed, (ctrlDown || altDown || shiftDown) ? 1 : 0);
      }
    } else if (!isWinKey && isDown && (InterlockedCompareExchange(&g_winKeyDown, 0, 0) != 0 || winDown)) {
      InterlockedExchange(&g_winComboUsed, 1);
    }

    /* Win+D 接管（独立于 Alt+Tab 的 g_enabled 开关） */
    if (InterlockedCompareExchange(&g_winDEnabled, 0, 0) != 0) {
      if (kb->vkCode == 0x44 /* 'D' */) {
        if (isDown && winDown && !ctrlDown && !altDown && !shiftDown) {
          if (InterlockedCompareExchange(&g_winDSwallowed, 1, 0) == 0) {
            suppress_modifier_tap();
            enqueue_event(EV_WIN_D);
          }
          return 1;
        }
        if (isUp && InterlockedExchange(&g_winDSwallowed, 0) != 0) {
          return 1;
        }
      }
      if (isUp && isWinKey) {
        InterlockedExchange(&g_winDSwallowed, 0);
      }
    }

    /* Win+E 独立文件浏览器牌堆接管（仅在智能优先模式且插件启用时开启） */
    if (InterlockedCompareExchange(&g_winEEnabled, 0, 0) != 0) {
      if (kb->vkCode == 0x45 /* 'E' */) {
        if (isDown && winDown && !ctrlDown && !altDown && !shiftDown) {
          if (InterlockedCompareExchange(&g_winESwallowed, 1, 0) == 0) {
            InterlockedExchange(&g_winComboUsed, 1);
            suppress_modifier_tap();
            enqueue_event(EV_WIN_E);
          }
          return 1;
        }
        if (isUp && InterlockedExchange(&g_winESwallowed, 0) != 0) {
          return 1;
        }
      }
      if (isUp && isWinKey) {
        InterlockedExchange(&g_winESwallowed, 0);
      }
    }

    /* Win+S 快速切换到聊天界面（保留 Win+Shift+S 系统截图） */
    if (InterlockedCompareExchange(&g_winSEnabled, 0, 0) != 0) {
      if (kb->vkCode == 0x53 /* 'S' */) {
        if (isDown && winDown && !ctrlDown && !altDown && !shiftDown) {
          if (InterlockedCompareExchange(&g_winSSwallowed, 1, 0) == 0) {
            InterlockedExchange(&g_winComboUsed, 1);
            suppress_modifier_tap();
            enqueue_event(EV_WIN_S);
          }
          return 1;
        }
        if (isUp && InterlockedExchange(&g_winSSwallowed, 0) != 0) {
          return 1;
        }
      }
      if (isUp && isWinKey) {
        InterlockedExchange(&g_winSSwallowed, 0);
      }
    }

    /* Win+W 挂起窗口聚焦切换（仅在智能优先模式下接管，避免触发系统小组件） */
    if (InterlockedCompareExchange(&g_winWEnabled, 0, 0) != 0) {
      if (kb->vkCode == 0x57 /* 'W' */) {
        if (isDown && winDown && !ctrlDown && !altDown && !shiftDown) {
          if (InterlockedCompareExchange(&g_winWSwallowed, 1, 0) == 0) {
            InterlockedExchange(&g_winComboUsed, 1);
            suppress_modifier_tap();
            enqueue_event(EV_WIN_W);
          }
          return 1;
        }
        if (isUp && InterlockedExchange(&g_winWSwallowed, 0) != 0) {
          return 1;
        }
      }
      if (isUp && isWinKey) {
        InterlockedExchange(&g_winWSwallowed, 0);
      }
    }

    /* Win+Q 切换到下一个窗口并将当前窗口移至堆叠底层（Alt+Tab 切换器显示时跳过） */
    if (InterlockedCompareExchange(&g_winQEnabled, 0, 0) != 0 &&
        InterlockedCompareExchange(&g_altTabActive, 0, 0) == 0) {
      if (kb->vkCode == 0x51 /* 'Q' */) {
        if (isDown && winDown && !ctrlDown && !altDown && !shiftDown) {
          if (InterlockedCompareExchange(&g_winQSwallowed, 1, 0) == 0) {
            InterlockedExchange(&g_winComboUsed, 1);
            suppress_modifier_tap();
            enqueue_event(EV_WIN_Q);
          }
          return 1;
        }
        if (isUp && InterlockedExchange(&g_winQSwallowed, 0) != 0) {
          return 1;
        }
      }
      if (isUp && isWinKey) {
        InterlockedExchange(&g_winQSwallowed, 0);
      }
    }

    /* Alt+Space 聚光灯搜索栏接管（独立于平铺模式与 Alt+Tab 开关）。
     * 当 Alt+Tab 切换器显示时跳过，此时空格键用于确认选中项。 */
    if (InterlockedCompareExchange(&g_altTabActive, 0, 0) == 0) {
      if (kb->vkCode == VK_SPACE) {
        if (isDown && altDown && !winDown && !ctrlDown && !shiftDown) {
          if (InterlockedCompareExchange(&g_altSpaceSwallowed, 1, 0) == 0) {
            suppress_modifier_tap();
            enqueue_event(EV_ALT_SPACE);
          }
          return 1;
        }
        if (isUp && InterlockedExchange(&g_altSpaceSwallowed, 0) != 0) {
          return 1;
        }
      }
      if (isUp && (kb->vkCode == VK_LMENU || kb->vkCode == VK_RMENU || kb->vkCode == VK_MENU)) {
        InterlockedExchange(&g_altSpaceSwallowed, 0);
      }
    }

    /* 共享的 Win+方向键 / Ctrl+Win+方向键 / Shift+Win+左右键 接管（在平铺模式和 agent-deck 模式下均启用） */
    if (InterlockedCompareExchange(&g_winArrowEnabled, 0, 0) != 0) {
      int arrowIdx = -1;
      int focusEv = 0;
      int moveEv = 0;
      int shiftMoveEv = 0;
      if (kb->vkCode == VK_LEFT) { arrowIdx = 0; focusEv = EV_WIN_ARROW_LEFT; moveEv = EV_CTRL_WIN_ARROW_LEFT; shiftMoveEv = EV_SHIFT_WIN_ARROW_LEFT; }
      else if (kb->vkCode == VK_RIGHT) { arrowIdx = 1; focusEv = EV_WIN_ARROW_RIGHT; moveEv = EV_CTRL_WIN_ARROW_RIGHT; shiftMoveEv = EV_SHIFT_WIN_ARROW_RIGHT; }
      else if (kb->vkCode == VK_UP) { arrowIdx = 2; focusEv = EV_WIN_ARROW_UP; moveEv = EV_CTRL_WIN_ARROW_UP; }
      else if (kb->vkCode == VK_DOWN) { arrowIdx = 3; focusEv = EV_WIN_ARROW_DOWN; moveEv = EV_CTRL_WIN_ARROW_DOWN; }

      if (arrowIdx >= 0) {
        if (isDown && winDown && !altDown && !shiftDown) {
          if (InterlockedCompareExchange(&g_winArrowSwallowed[arrowIdx], 1, 0) == 0) {
            suppress_modifier_tap();
            enqueue_event(ctrlDown ? moveEv : focusEv);
          }
          return 1;
        }
        if (isDown && winDown && shiftDown && !ctrlDown && !altDown && shiftMoveEv != 0) {
          if (InterlockedCompareExchange(&g_winArrowSwallowed[arrowIdx], 1, 0) == 0) {
            suppress_modifier_tap();
            enqueue_event(shiftMoveEv);
          }
          return 1;
        }
        if (isUp && InterlockedExchange(&g_winArrowSwallowed[arrowIdx], 0) != 0) {
          return 1;
        }
      }
      if (isUp && isWinKey) {
        for (int i = 0; i < 4; i++) {
          InterlockedExchange(&g_winArrowSwallowed[i], 0);
        }
      }
    }

    /* 平铺模式专属 Win+N / Win+M 快捷键 + 完全屏蔽 Alt+Tab */
    if (InterlockedCompareExchange(&g_tilingWinEnabled, 0, 0) != 0) {
      if (kb->vkCode == VK_TAB) {
        if (isDown && altDown && !winDown) {
          if (InterlockedCompareExchange(&g_tilingAltTabSwallowed, 1, 0) == 0) {
            suppress_modifier_tap();
          }
          return 1;
        }
        if (isUp && InterlockedExchange(&g_tilingAltTabSwallowed, 0) != 0) {
          return 1;
        }
      }
      if (isUp && (kb->vkCode == VK_LMENU || kb->vkCode == VK_RMENU || kb->vkCode == VK_MENU)) {
        InterlockedExchange(&g_tilingAltTabSwallowed, 0);
      }
      if (kb->vkCode == 0x4E /* 'N' */) {
        if (isDown && winDown && !ctrlDown && !altDown && !shiftDown) {
          if (InterlockedCompareExchange(&g_winNSwallowed, 1, 0) == 0) {
            suppress_modifier_tap();
            enqueue_event(EV_WIN_N);
          }
          return 1;
        }
        if (isUp && InterlockedExchange(&g_winNSwallowed, 0) != 0) {
          return 1;
        }
      }
      if (kb->vkCode == 0x4D /* 'M' */) {
        if (isDown && winDown && !ctrlDown && !altDown && !shiftDown) {
          if (InterlockedCompareExchange(&g_winMSwallowed, 1, 0) == 0) {
            suppress_modifier_tap();
            enqueue_event(EV_WIN_M);
          }
          return 1;
        }
        if (isUp && InterlockedExchange(&g_winMSwallowed, 0) != 0) {
          return 1;
        }
      }
      if (isUp && isWinKey) {
        InterlockedExchange(&g_winNSwallowed, 0);
        InterlockedExchange(&g_winMSwallowed, 0);
      }
    }

    /* 独立轻按 Win 键 -> 切换 macOS Launchpad 与窗口 Dock */
    if (isUp && isWinKey) {
      InterlockedExchange(&g_winDSwallowed, 0);
      InterlockedExchange(&g_winESwallowed, 0);
      InterlockedExchange(&g_winSSwallowed, 0);
      InterlockedExchange(&g_winWSwallowed, 0);
      InterlockedExchange(&g_winQSwallowed, 0);
      for (int i = 0; i < 4; i++) {
        InterlockedExchange(&g_winArrowSwallowed[i], 0);
      }
      InterlockedExchange(&g_winNSwallowed, 0);
      InterlockedExchange(&g_winMSwallowed, 0);
      LONG wasDown = InterlockedExchange(&g_winKeyDown, 0);
      LONG comboUsed = InterlockedExchange(&g_winComboUsed, 0);
      int mouseDown = ((GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0) || ((GetAsyncKeyState(VK_RBUTTON) & 0x8000) != 0);
      if (wasDown != 0 && comboUsed == 0 && !mouseDown && !ctrlDown && !altDown && !shiftDown &&
          InterlockedCompareExchange(&g_winTapEnabled, 0, 0) != 0) {
        suppress_modifier_tap();
        enqueue_event(EV_WIN_TAP);
      }
    }

    if (InterlockedCompareExchange(&g_enabled, 0, 0) == 0) {
      return CallNextHookEx(g_hook, nCode, wParam, lParam);
    }

    LONG active = InterlockedCompareExchange(&g_altTabActive, 0, 0);

    /* 自动防卡键保护：防止 Alt 抬起事件被 UAC 或锁屏吞掉 */
    if (active && !isUp && !altDown) {
      InterlockedExchange(&g_altTabActive, 0);
      enqueue_event(EV_ALT_RELEASE);
      return CallNextHookEx(g_hook, nCode, wParam, lParam);
    }

    /* Ctrl+Alt+Tab：Windows 粘滞窗口切换器 */
    if (kb->vkCode == VK_TAB && altDown && ctrlDown && !winDown) {
      if (isDown) {
        suppress_modifier_tap();
        enqueue_event(shiftDown ? EV_CTRL_ALT_SHIFT_TAB : EV_CTRL_ALT_TAB);
        return 1;
      }
      if (isUp) {
        return 1;
      }
    }

    /* Alt+Tab：经典的按住浏览切换器 */
    if (kb->vkCode == VK_TAB && altDown && !ctrlDown && !winDown) {
      if (isDown) {
        if (!active) {
          suppress_modifier_tap();
        }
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
        if (kb->vkCode == VK_HOME) { enqueue_event(EV_NAV_HOME); return 1; }
        if (kb->vkCode == VK_END) { enqueue_event(EV_NAV_END); return 1; }
        if (kb->vkCode == VK_RETURN || kb->vkCode == VK_SPACE) {
          InterlockedExchange(&g_altTabActive, 0);
          enqueue_event(EV_CONFIRM);
          return 1;
        }
        if (kb->vkCode == VK_DELETE || kb->vkCode == 0x57 /* W */ || kb->vkCode == 0x51 /* Q */) {
          enqueue_event(EV_CLOSE_SELECTED);
          return 1;
        }
        if (kb->vkCode == VK_ESCAPE) {
          InterlockedExchange(&g_altTabActive, 0);
          enqueue_event(EV_CANCEL);
          return 1;
        }
      }
      if (isUp && (kb->vkCode == VK_LMENU || kb->vkCode == VK_RMENU || kb->vkCode == VK_MENU)) {
        InterlockedExchange(&g_altTabActive, 0);
        enqueue_event(EV_ALT_RELEASE);
        return CallNextHookEx(g_hook, nCode, wParam, lParam);
      }
    }
  }
  return CallNextHookEx(g_hook, nCode, wParam, lParam);
}

/*
 * 在通过 `overlay-arm <overlayHwnd> [keepHwnd ...]` 布防期间，通过无锁 SeqLock 快照
 * 上报落在 overlay 及保留窗口之外的鼠标点击事件，彻底避免在鼠标钩子中争用 g_cs。
 */
static LRESULT CALLBACK low_level_mouse_proc(int nCode, WPARAM wParam, LPARAM lParam) {
  if (nCode == HC_ACTION &&
      (wParam == WM_LBUTTONDOWN || wParam == WM_RBUTTONDOWN || wParam == WM_MBUTTONDOWN) &&
      InterlockedCompareExchange(&g_overlayArmed, 0, 0) != 0) {
    struct OverlayTargetSnap snap;
    memset(&snap, 0, sizeof(snap));
    int snapOk = 0;
    for (int tries = 0; tries < 8; tries++) {
      if (tries > 0) {
        YieldProcessor();
      }
      LONG s1 = InterlockedCompareExchange(&g_overlaySeq, 0, 0);
      if ((s1 & 1) != 0) continue;
      snap = g_overlaySnap;
      MemoryBarrier();
      LONG s2 = InterlockedCompareExchange(&g_overlaySeq, 0, 0);
      if ((s1 & 1) == 0 && s1 == s2) {
        snapOk = 1;
        break;
      }
    }
    if (snapOk && InterlockedCompareExchange(&g_overlayArmed, 0, 0) != 0 && snap.overlayHwnd != NULL) {
      const MSLLHOOKSTRUCT* ms = (const MSLLHOOKSTRUCT*)lParam;
      RECT rc;
      int inside = 0;
      if (GetWindowRect(snap.overlayHwnd, &rc) && PtInRect(&rc, ms->pt)) {
        inside = 1;
      }
      for (int i = 0; !inside && i < snap.keepCount; i++) {
        HWND h = snap.keepHwnds[i];
        if (h && GetWindowRect(h, &rc) && PtInRect(&rc, ms->pt)) {
          inside = 1;
        }
      }
      if (!inside) {
        enqueue_event(EV_OUTSIDE_CLICK);
      }
    }
  }
  return CallNextHookEx(g_mouseHook, nCode, wParam, lParam);
}

static DWORD WINAPI input_hook_thread(LPVOID unused) {
  (void)unused;
  SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
  g_inputThreadId = GetCurrentThreadId();

  /* 预先创建消息队列，避免退出时 PostThreadMessageW 丢失 */
  MSG msg;
  PeekMessageW(&msg, NULL, WM_USER, WM_USER, PM_NOREMOVE);

  init_modifier_mask_from_os();

  g_hook = SetWindowsHookExW(WH_KEYBOARD_LL, low_level_keyboard_proc, GetModuleHandleW(NULL), 0);
  if (!g_hook) {
    InterlockedExchange(&g_inputInitOk, 0);
    if (g_inputReadyEvt) SetEvent(g_inputReadyEvt);
    return 2;
  }

  /* 尽力而为：缺少该钩子时，宿主只是无法感知面板外部的点击。 */
  g_mouseHook = SetWindowsHookExW(WH_MOUSE_LL, low_level_mouse_proc, GetModuleHandleW(NULL), 0);

  InterlockedExchange(&g_inputInitOk, 1);
  if (g_inputReadyEvt) SetEvent(g_inputReadyEvt);

  while (GetMessageW(&msg, NULL, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }

  if (g_hook) {
    UnhookWindowsHookEx(g_hook);
    g_hook = NULL;
  }
  if (g_mouseHook) {
    UnhookWindowsHookEx(g_mouseHook);
    g_mouseHook = NULL;
  }
  return 0;
}

static void unhook_drag_location_if_needed(void) {
  if (g_dragLocHook) {
    UnhookWinEvent(g_dragLocHook);
    g_dragLocHook = NULL;
  }
}

static int is_ignorable_popup_window(HWND hwnd) {
  LONG_PTR style = GetWindowLongPtrW(hwnd, GWL_STYLE);
  if ((style & WS_CHILD) != 0) return 1;

  LONG_PTR exStyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
  if (((exStyle & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)) != 0) &&
      ((exStyle & WS_EX_APPWINDOW) == 0)) {
    return 1;
  }

  wchar_t cls[64];
  int clen = GetClassNameW(hwnd, cls, 64);
  if (clen > 0) {
    if (wcscmp(cls, L"#32768") == 0 ||
        wcscmp(cls, L"tooltips_class32") == 0 ||
        wcscmp(cls, L"IME") == 0 ||
        wcscmp(cls, L"MSCTFIME UI") == 0 ||
        wcscmp(cls, L"SysShadow") == 0 ||
        wcscmp(cls, L"NarratorHelperWindow") == 0 ||
        wcscmp(cls, L"TopLevelWindowForOverflowXamlIsland") == 0 ||
        wcscmp(cls, L"NotifyIconOverflowWindow") == 0 ||
        wcscmp(cls, L"XamlExplorerHostIslandWindow") == 0) {
      return 1;
    }
  }
  return 0;
}

static void CALLBACK win_event_proc(
  HWINEVENTHOOK hWinEventHook,
  DWORD event,
  HWND hwnd,
  LONG idObject,
  LONG idChild,
  DWORD dwEventThread,
  DWORD dwmsEventTime
) {
  (void)hWinEventHook;
  (void)dwEventThread;
  (void)dwmsEventTime;

  if (!hwnd) return;
  unsigned long long h = (unsigned long long)(ULONG_PTR)hwnd;

  if (event == EVENT_SYSTEM_FOREGROUND) {
    enqueue_event_ex(EV_WIN_FOREGROUND, h, 0, 0, 0);
    return;
  }

  if (event == EVENT_SYSTEM_MOVESIZESTART) {
    unhook_drag_location_if_needed();
    g_draggingHwnd = h;
    g_lastDragEmit = 0;
    DWORD dragPid = 0;
    DWORD dragTid = GetWindowThreadProcessId(hwnd, &dragPid);
    if (dragPid != 0 && dragTid != 0) {
      g_dragLocHook = SetWinEventHook(
        EVENT_OBJECT_LOCATIONCHANGE,
        EVENT_OBJECT_LOCATIONCHANGE,
        NULL,
        win_event_proc,
        dragPid,
        dragTid,
        g_weFlags
      );
    }
    enqueue_event_ex(EV_WIN_DRAG_START, h, 0, 0, 0);
    return;
  }

  if (event == EVENT_SYSTEM_MOVESIZEEND) {
    unhook_drag_location_if_needed();
    POINT pt = { 0, 0 };
    GetCursorPos(&pt);
    int shiftDown = (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
    g_draggingHwnd = 0;
    enqueue_event_ex(EV_WIN_DRAG_END, h, (int)pt.x, (int)pt.y, shiftDown);
    return;
  }

  if (event == EVENT_SYSTEM_MINIMIZESTART) {
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (g_parentPid != 0 && pid == g_parentPid) return;
    enqueue_event_ex(EV_WIN_MINIMIZE, h, 0, 0, 0);
    return;
  }

  if (event == EVENT_SYSTEM_MINIMIZEEND) {
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (g_parentPid != 0 && pid == g_parentPid) return;
    enqueue_event_ex(EV_WIN_RESTORE, h, 0, 0, 0);
    return;
  }

  if (idObject != OBJID_WINDOW || idChild != CHILDID_SELF) return;

  if (event == EVENT_OBJECT_LOCATIONCHANGE) {
    if (g_draggingHwnd != 0 && h == g_draggingHwnd) {
      ULONGLONG now = GetTickCount64();
      if (now - g_lastDragEmit >= 35) {
        g_lastDragEmit = now;
        POINT pt = { 0, 0 };
        GetCursorPos(&pt);
        int shiftDown = (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
        enqueue_event_ex(EV_WIN_DRAG_MOVE, h, (int)pt.x, (int)pt.y, shiftDown);
      }
    }
    return;
  }

  if (event == EVENT_OBJECT_DESTROY) {
    if (g_draggingHwnd != 0 && h == g_draggingHwnd) {
      unhook_drag_location_if_needed();
      g_draggingHwnd = 0;
    }
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (g_parentPid != 0 && pid == g_parentPid) return;
    if (IsWindow(hwnd) && is_ignorable_popup_window(hwnd)) return;
    enqueue_event_ex(EV_WIN_DESTROY, h, 0, 0, 0);
    return;
  }

  if (GetAncestor(hwnd, GA_ROOT) != hwnd) return;

  if (event == EVENT_OBJECT_SHOW) {
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (g_parentPid != 0 && pid == g_parentPid) return;
    if (is_taskbar_hide_guarded()) {
      wchar_t cls[64];
      int clen = GetClassNameW(hwnd, cls, 64);
      if (clen > 0 && (wcscmp(cls, L"Shell_TrayWnd") == 0 || wcscmp(cls, L"Shell_SecondaryTrayWnd") == 0)) {
        ULONGLONG now = GetTickCount64();
        if (now - g_lastTrayHideTs >= 250) {
          g_lastTrayHideTs = now;
          ShowWindowAsync(hwnd, SW_HIDE);
        }
        return;
      }
    }
    if (is_ignorable_popup_window(hwnd)) return;
    enqueue_event_ex(EV_WIN_SHOW, h, 0, 0, 0);
  } else if (event == EVENT_OBJECT_HIDE) {
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (g_parentPid != 0 && pid == g_parentPid) return;
    {
      wchar_t cls[64];
      int clen = GetClassNameW(hwnd, cls, 64);
      if (clen > 0 &&
          (wcscmp(cls, L"TopLevelWindowForOverflowXamlIsland") == 0 ||
           wcscmp(cls, L"NotifyIconOverflowWindow") == 0)) {
        InterlockedExchange(&g_lastOverflowHideTick, (LONG)GetTickCount());
        return;
      }
    }
    if (is_ignorable_popup_window(hwnd)) return;
    enqueue_event_ex(EV_WIN_HIDE, h, 0, 0, 0);
  }
}

static void enable_per_monitor_dpi_awareness(void) {
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  if (!user32) return;
  typedef BOOL(WINAPI * SetDpiAwarenessContextFn)(HANDLE);
  SetDpiAwarenessContextFn setContext =
    (SetDpiAwarenessContextFn)(void*)GetProcAddress(user32, "SetProcessDpiAwarenessContext");
  /* DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 */
  if (setContext && setContext((HANDLE)(LONG_PTR)-4)) return;
  typedef BOOL(WINAPI * SetDpiAwareFn)(void);
  SetDpiAwareFn setAware = (SetDpiAwareFn)(void*)GetProcAddress(user32, "SetProcessDPIAware");
  if (setAware) setAware();
}

int main(int argc, char** argv) {
  enable_per_monitor_dpi_awareness();
  g_mainThreadId = GetCurrentThreadId();

  /* 预初始化主线程消息队列，防止父进程已死时 parent_watch_thread 早发 WM_QUIT 丢失 */
  MSG initMsg;
  PeekMessageW(&initMsg, NULL, WM_USER, WM_USER, PM_NOREMOVE);

  InitializeCriticalSection(&g_cs);
  SetConsoleCtrlHandler(console_ctrl_handler, TRUE);
  g_evt = CreateEventW(NULL, FALSE, FALSE, NULL);
  g_inputReadyEvt = CreateEventW(NULL, TRUE, FALSE, NULL);
  if (!g_evt || !g_inputReadyEvt) {
    if (g_evt) CloseHandle(g_evt);
    if (g_inputReadyEvt) CloseHandle(g_inputReadyEvt);
    DeleteCriticalSection(&g_cs);
    return 1;
  }

  HANDLE hWriter = CreateThread(NULL, 0, writer_thread, NULL, 0, NULL);
  HANDLE hInput = CreateThread(NULL, 0, input_hook_thread, NULL, 0, NULL);
  if (hInput) {
    WaitForSingleObject(g_inputReadyEvt, 3000);
  }

  if (!hInput || InterlockedCompareExchange(&g_inputInitOk, 0, 0) == 0) {
    fputs("{\"type\":\"error\",\"message\":\"SetWindowsHookExW failed\"}\n", stdout);
    fflush(stdout);
    if (hInput) {
      if (g_inputThreadId) PostThreadMessageW(g_inputThreadId, WM_QUIT, 0, 0);
      WaitForSingleObject(hInput, 500);
      CloseHandle(hInput);
    }
    InterlockedExchange(&g_stopping, 1);
    SetEvent(g_evt);
    if (hWriter) {
      WaitForSingleObject(hWriter, 500);
      CloseHandle(hWriter);
    }
    if (g_guardEvent) {
      CloseHandle(g_guardEvent);
      g_guardEvent = NULL;
    }
    CloseHandle(g_inputReadyEvt);
    CloseHandle(g_evt);
    DeleteCriticalSection(&g_cs);
    return 2;
  }

  HANDLE hStdin = CreateThread(NULL, 0, stdin_thread, NULL, 0, NULL);
  if (hStdin) CloseHandle(hStdin);

  if (argc >= 2) {
    DWORD parentPid = (DWORD)strtoul(argv[1], NULL, 10);
    if (parentPid > 0) {
      g_parentPid = parentPid;
      HANDLE hWatch = CreateThread(NULL, 0, parent_watch_thread, (LPVOID)(ULONG_PTR)parentPid, 0, NULL);
      if (hWatch) CloseHandle(hWatch);
    }
  }

  /*
   * 仅订阅 DESTROY..HIDE (0x8001..0x8003)，不再全系统常驻订阅 0x8004..0x800B；
   * EVENT_OBJECT_LOCATIONCHANGE 仅在 MOVESIZESTART..MOVESIZEEND 期间按拖拽窗口 pid/tid 动态挂载。
   */
  g_winHooks[0] = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, NULL, win_event_proc, 0, 0, g_weFlags);
  g_winHooks[1] = SetWinEventHook(EVENT_SYSTEM_MOVESIZESTART, EVENT_SYSTEM_MOVESIZEEND, NULL, win_event_proc, 0, 0, g_weFlags);
  g_winHooks[2] = SetWinEventHook(EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND, NULL, win_event_proc, 0, 0, g_weFlags);
  g_winHooks[3] = SetWinEventHook(EVENT_OBJECT_DESTROY, EVENT_OBJECT_HIDE, NULL, win_event_proc, 0, 0, g_weFlags);

  enqueue_event(EV_READY);

  MSG msg;
  while (GetMessageW(&msg, NULL, 0, 0) > 0) {
    if (msg.message == WM_APP_TASKBAR_HIDE) {
      open_guard_event_if_needed();
      if (g_guardEvent && WaitForSingleObject(g_guardEvent, 0) != WAIT_OBJECT_0) {
        continue;
      }
      EnterCriticalSection(&g_cs);
      g_origTaskbarState = (LPARAM)msg.wParam;
      LeaveCriticalSection(&g_cs);
      if (msg.lParam != 0) {
        InterlockedExchange(&g_autoHideModified, 1);
      }
      InterlockedExchange(&g_taskbarHiddenByUs, 1);
      InterlockedExchange(&g_taskbarDirty, 1);
      InterlockedExchange(&g_hideTaskbarGuard, 1);
      show_all_taskbars_async(SW_HIDE);
      if (!g_trayTimerId) {
        /* EVENT_OBJECT_SHOW 已实时拦截任务栏重现，此处仅保留 4s 低频兜底 */
        g_trayTimerId = SetTimer(NULL, 0, 4000, NULL);
      }
      if (!g_trayCornerTimerId) {
        g_trayCornerTimerId = SetTimer(NULL, 0, 120, NULL);
      }
      continue;
    }
    if (msg.message == WM_APP_TASKBAR_AUTOHIDE) {
      if (g_trayTimerId) {
        KillTimer(NULL, g_trayTimerId);
        g_trayTimerId = 0;
      }
      kill_tray_corner_timer();
      EnterCriticalSection(&g_cs);
      g_origTaskbarState = (LPARAM)msg.wParam;
      LeaveCriticalSection(&g_cs);
      LONG wasHidden = InterlockedExchange(&g_hideTaskbarGuard, 0) | InterlockedExchange(&g_taskbarHiddenByUs, 0);
      if (msg.lParam != 0) {
        InterlockedExchange(&g_autoHideModified, 1);
        InterlockedExchange(&g_taskbarDirty, 1);
      } else {
        InterlockedExchange(&g_autoHideModified, 0);
        InterlockedExchange(&g_taskbarDirty, 0);
      }
      if (wasHidden != 0) {
        show_all_taskbars_async(SW_SHOW);
      }
      continue;
    }
    if (msg.message == WM_APP_TASKBAR_RESTORE) {
      InterlockedExchange(&g_taskbarDirty, 0);
      perform_taskbar_and_appbar_restore(0, 0);
      continue;
    }
    if (msg.message == WM_TIMER && msg.hwnd == NULL && msg.wParam == g_trayTimerId) {
      hide_visible_taskbars_if_guarded();
      continue;
    }
    if (msg.message == WM_TIMER && msg.hwnd == NULL && msg.wParam == g_trayCornerTimerId) {
      tick_tray_corner_monitor();
      continue;
    }
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }

  /* 优先摘除低级键鼠钩子线程，避免退出期同步 SHAppBarMessage 阻塞系统键鼠 */
  if (g_inputThreadId) {
    PostThreadMessageW(g_inputThreadId, WM_QUIT, 0, 0);
  }
  if (hInput) {
    WaitForSingleObject(hInput, 500);
    CloseHandle(hInput);
  }

  if (g_trayTimerId) {
    KillTimer(NULL, g_trayTimerId);
    g_trayTimerId = 0;
  }
  kill_tray_corner_timer();

  unhook_drag_location_if_needed();
  for (int i = 0; i < 4; i++) {
    if (g_winHooks[i]) {
      UnhookWinEvent(g_winHooks[i]);
      g_winHooks[i] = NULL;
    }
  }

  restore_taskbar_if_needed();

  InterlockedExchange(&g_stopping, 1);
  SetEvent(g_evt);
  if (hWriter) {
    WaitForSingleObject(hWriter, 500);
    CloseHandle(hWriter);
  }
  if (g_guardEvent) {
    CloseHandle(g_guardEvent);
    g_guardEvent = NULL;
  }
  CloseHandle(g_inputReadyEvt);
  CloseHandle(g_evt);
  DeleteCriticalSection(&g_cs);
  return 0;
}
