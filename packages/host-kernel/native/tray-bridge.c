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
#include <tlhelp32.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#ifndef ASFW_ANY
#define ASFW_ANY ((DWORD)-1)
#endif

static const GUID SA_CLSID_CUIAutomation =
  { 0xff48dba4, 0x60ef, 0x4201, { 0xaa, 0x87, 0x54, 0x10, 0x3e, 0xef, 0x59, 0x4e } };
static const GUID SA_IID_IUIAutomation =
  { 0x30cbe57d, 0xd9d0, 0x452a, { 0xab, 0x13, 0x7a, 0xc5, 0xac, 0x48, 0x25, 0xee } };
static const GUID SA_IID_IUIAutomationInvokePattern =
  { 0xfb377fbe, 0x8ea6, 0x46d5, { 0x9c, 0x73, 0x64, 0x99, 0x64, 0x2d, 0x30, 0x59 } };
static const GUID SA_IID_IUIAutomationElement3 =
  { 0x8471df34, 0xaee0, 0x4a01, { 0xa7, 0xde, 0x7d, 0xb9, 0xaf, 0x12, 0xc2, 0x96 } };

static void enable_dpi_awareness(void) {
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  if (user32) {
    typedef BOOL(WINAPI * SetCtxFn)(HANDLE);
    SetCtxFn set_ctx = (SetCtxFn)(void*)GetProcAddress(user32, "SetProcessDpiAwarenessContext");
    if (set_ctx && set_ctx((HANDLE)(LONG_PTR)-4)) {
      return;
    }
  }
  SetProcessDPIAware();
}

static void write_raw(const char* data, size_t len) {
  HANDLE h = GetStdHandle(STD_OUTPUT_HANDLE);
  if (h == NULL || h == INVALID_HANDLE_VALUE) return;
  size_t off = 0;
  while (off < len) {
    DWORD chunk = (len - off > 65536) ? 65536 : (DWORD)(len - off);
    DWORD written = 0;
    if (!WriteFile(h, data + off, chunk, &written, NULL) || written == 0) break;
    off += written;
  }
}

static void write_cstr(const char* s) {
  write_raw(s, strlen(s));
}

static void write_json_wide(const wchar_t* ws) {
  if (!ws || ws[0] == L'\0') {
    write_cstr("\"\"");
    return;
  }
  int utf8_len = WideCharToMultiByte(CP_UTF8, 0, ws, -1, NULL, 0, NULL, NULL);
  if (utf8_len <= 1) {
    write_cstr("\"\"");
    return;
  }
  char* buf = (char*)malloc((size_t)utf8_len);
  if (!buf) {
    write_cstr("\"\"");
    return;
  }
  WideCharToMultiByte(CP_UTF8, 0, ws, -1, buf, utf8_len, NULL, NULL);
  write_cstr("\"");
  const unsigned char* p = (const unsigned char*)buf;
  for (int i = 0; i < utf8_len - 1; i++) {
    unsigned char c = p[i];
    if (c == '"') {
      write_cstr("\\\"");
    } else if (c == '\\') {
      write_cstr("\\\\");
    } else if (c == '\b') {
      write_cstr("\\b");
    } else if (c == '\f') {
      write_cstr("\\f");
    } else if (c == '\n') {
      write_cstr("\\n");
    } else if (c == '\r') {
      write_cstr("\\r");
    } else if (c == '\t') {
      write_cstr("\\t");
    } else if (c < 0x20) {
      char esc[8];
      int n = snprintf(esc, sizeof(esc), "\\u%04x", (unsigned int)c);
      if (n > 0) write_raw(esc, (size_t)n);
    } else {
      write_raw((const char*)&c, 1);
    }
  }
  write_cstr("\"");
  free(buf);
}

static void write_json_base64(const unsigned char* data, DWORD len) {
  static const char tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  write_cstr("\"");
  char out[4096];
  size_t pos = 0;
  DWORD i = 0;
  while (i < len) {
    DWORD a = data[i++];
    DWORD b = (i < len) ? data[i++] : 0;
    DWORD c = (i < len) ? data[i++] : 0;
    DWORD rem = len - (i - (i > len ? 0 : 0));
    (void)rem;
    DWORD triple = (a << 16) | (b << 8) | c;
    if (pos + 4 >= sizeof(out)) {
      write_raw(out, pos);
      pos = 0;
    }
    out[pos++] = tbl[(triple >> 18) & 0x3F];
    out[pos++] = tbl[(triple >> 12) & 0x3F];
    out[pos++] = tbl[(triple >> 6) & 0x3F];
    out[pos++] = tbl[triple & 0x3F];
  }
  /* Fix trailing padding accurately */
  DWORD mod = len % 3;
  if (mod == 1 && pos >= 2) {
    out[pos - 1] = '=';
    out[pos - 2] = '=';
  } else if (mod == 2 && pos >= 1) {
    out[pos - 1] = '=';
  }
  if (pos > 0) write_raw(out, pos);
  write_cstr("\"");
}

static int bstr_equals_w(BSTR b, const wchar_t* s) {
  if (!b || !s) return 0;
  return wcscmp(b, s) == 0;
}

static void trim_wide_copy(const wchar_t* src, wchar_t* dst, size_t dstCap) {
  if (!dst || dstCap == 0) return;
  dst[0] = L'\0';
  if (!src) return;
  while (*src == L' ' || *src == L'\t' || *src == L'\r' || *src == L'\n') src++;
  size_t len = wcslen(src);
  while (len > 0 && (src[len - 1] == L' ' || src[len - 1] == L'\t' || src[len - 1] == L'\r' || src[len - 1] == L'\n')) {
    len--;
  }
  if (len >= dstCap) len = dstCap - 1;
  wmemcpy(dst, src, len);
  dst[len] = L'\0';
}

static int wide_names_match(const wchar_t* a, const wchar_t* b) {
  wchar_t ta[1024];
  wchar_t tb[1024];
  trim_wide_copy(a, ta, 1024);
  trim_wide_copy(b, tb, 1024);
  if (ta[0] == L'\0' || tb[0] == L'\0') return 0;
  return wcscmp(ta, tb) == 0;
}

static int is_glyph_chevron(const wchar_t* s) {
  if (!s) return 0;
  size_t len = wcslen(s);
  if (len < 1 || len > 4) return 0;
  for (size_t i = 0; i < len; i++) {
    wchar_t ch = s[i];
    if (ch == 0xE971 || ch == 0xE972 || ch == 0xE70E || ch == 0xE70D) return 1;
  }
  return 0;
}

static int read_first_child_glyph(
  IUIAutomationElement* el,
  IUIAutomationTreeWalker* walker,
  int depth,
  wchar_t* outBuf,
  size_t outCap
) {
  if (!el || !walker || !outBuf || outCap == 0 || depth > 2) return 0;
  IUIAutomationElement* child = NULL;
  if (FAILED(IUIAutomationTreeWalker_GetFirstChildElement(walker, el, &child)) || !child) {
    return 0;
  }
  int guard = 0;
  while (child && guard < 16) {
    guard++;
    BSTR cName = NULL;
    if (SUCCEEDED(IUIAutomationElement_get_CurrentName(child, &cName)) && cName) {
      UINT len = SysStringLen(cName);
      if (len >= 1 && len <= 4) {
        wcsncpy(outBuf, cName, outCap - 1);
        outBuf[outCap - 1] = L'\0';
        SysFreeString(cName);
        IUIAutomationElement_Release(child);
        return 1;
      }
      SysFreeString(cName);
    }
    if (depth < 2 && read_first_child_glyph(child, walker, depth + 1, outBuf, outCap)) {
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
  return 0;
}

static int has_child_aid(IUIAutomationElement* el, IUIAutomationTreeWalker* walker, const wchar_t* targetAid) {
  if (!el || !walker || !targetAid) return 0;
  IUIAutomationElement* child = NULL;
  if (FAILED(IUIAutomationTreeWalker_GetFirstChildElement(walker, el, &child)) || !child) {
    return 0;
  }
  int guard = 0;
  while (child && guard < 16) {
    guard++;
    BSTR aid = NULL;
    int hit = 0;
    if (SUCCEEDED(IUIAutomationElement_get_CurrentAutomationId(child, &aid)) && aid) {
      hit = bstr_equals_w(aid, targetAid);
      SysFreeString(aid);
    }
    if (hit) {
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
  return 0;
}

static int should_skip_system_tray_item(
  IUIAutomationElement* el,
  IUIAutomationTreeWalker* walker,
  const wchar_t* cls,
  const wchar_t* name,
  const wchar_t* glyph
) {
  if (cls && wcscmp(cls, L"SystemTray.ShowDesktopButton") == 0) return 1;
  if (name) {
    if (wcscmp(name, L"\u663E\u793A\u684C\u9762") == 0 ||
        _wcsicmp(name, L"Show desktop") == 0) {
      return 1;
    }
    if (wcsstr(name, L"\u663E\u793A\u9690\u85CF\u7684\u56FE\u6807") != NULL ||
        wcsstr(name, L"Show hidden icons") != NULL ||
        wcsstr(name, L"Notification Chevron") != NULL) {
      return 1;
    }
  }
  if (cls && wcscmp(cls, L"SystemTray.NormalButton") == 0 && is_glyph_chevron(glyph)) {
    return 1;
  }
  if (cls && wcscmp(cls, L"SystemTray.OmniButton") == 0) {
    if (has_child_aid(el, walker, L"TimeInnerTextBlock")) return 1;
    if (name && (wcsncmp(name, L"\u65F6\u949F", 2) == 0 || _wcsnicmp(name, L"Clock", 5) == 0)) {
      return 1;
    }
  }
  return 0;
}

typedef struct StackItem {
  IUIAutomationElement* el;
  int depth;
} StackItem;

static void push_children_ltr(
  IUIAutomationTreeWalker* walker,
  IUIAutomationElement* cur,
  int depth,
  StackItem* stack,
  int* sp,
  int stackCap
) {
  if (depth >= 12) return;
  IUIAutomationElement* children[64];
  int count = 0;
  IUIAutomationElement* child = NULL;
  if (SUCCEEDED(IUIAutomationTreeWalker_GetFirstChildElement(walker, cur, &child)) && child) {
    while (child) {
      IUIAutomationElement* next = NULL;
      if (FAILED(IUIAutomationTreeWalker_GetNextSiblingElement(walker, child, &next))) {
        next = NULL;
      }
      if (count < 64) {
        children[count++] = child;
      } else {
        IUIAutomationElement_Release(child);
      }
      child = next;
    }
  }
  for (int i = count - 1; i >= 0; i--) {
    if (*sp < stackCap) {
      stack[*sp].el = children[i];
      stack[*sp].depth = depth + 1;
      (*sp)++;
    } else {
      IUIAutomationElement_Release(children[i]);
    }
  }
}

static void emit_bridge_items(
  IUIAutomation* uia,
  IUIAutomationTreeWalker* walker,
  HWND bridgeHwnd,
  const char* appSource,
  int includeSystem,
  int* firstFlag
) {
  if (!bridgeHwnd || !IsWindow(bridgeHwnd)) return;
  IUIAutomationElement* root = NULL;
  if (FAILED(IUIAutomation_ElementFromHandle(uia, (UIA_HWND)bridgeHwnd, &root)) || !root) {
    return;
  }

  StackItem stack[512];
  int sp = 0;
  int visited = 0;
  int appIdx = 0;
  int sysIdx = 0;
  stack[sp].el = root;
  stack[sp].depth = 0;
  sp++;

  while (sp > 0 && visited < 512) {
    sp--;
    IUIAutomationElement* cur = stack[sp].el;
    int depth = stack[sp].depth;
    visited++;

    BSTR aid = NULL;
    int isApp = 0;
    int isSys = 0;
    if (SUCCEEDED(IUIAutomationElement_get_CurrentAutomationId(cur, &aid)) && aid) {
      isApp = bstr_equals_w(aid, L"NotifyItemIcon");
      isSys = includeSystem && bstr_equals_w(aid, L"SystemTrayIcon");
      SysFreeString(aid);
    }

    if (isApp || isSys) {
      BSTR nameBstr = NULL;
      BSTR clsBstr = NULL;
      wchar_t nameBuf[1024];
      wchar_t clsBuf[128];
      wchar_t glyphBuf[16];
      nameBuf[0] = L'\0';
      clsBuf[0] = L'\0';
      glyphBuf[0] = L'\0';
      if (SUCCEEDED(IUIAutomationElement_get_CurrentName(cur, &nameBstr)) && nameBstr) {
        wcsncpy(nameBuf, nameBstr, 1023);
        nameBuf[1023] = L'\0';
        SysFreeString(nameBstr);
      }
      if (SUCCEEDED(IUIAutomationElement_get_CurrentClassName(cur, &clsBstr)) && clsBstr) {
        wcsncpy(clsBuf, clsBstr, 127);
        clsBuf[127] = L'\0';
        SysFreeString(clsBstr);
      }
      read_first_child_glyph(cur, walker, 0, glyphBuf, 16);

      if (isSys && should_skip_system_tray_item(cur, walker, clsBuf, nameBuf, glyphBuf)) {
        IUIAutomationElement_Release(cur);
        continue;
      }

      if (!*firstFlag) write_cstr(",");
      *firstFlag = 0;
      if (isApp) {
        char head[128];
        int n = snprintf(head, sizeof(head), "{\"source\":\"%s\",\"index\":%d,\"kind\":\"app\",\"className\":", appSource, appIdx++);
        if (n > 0) write_raw(head, (size_t)n);
      } else {
        char head[128];
        int n = snprintf(head, sizeof(head), "{\"source\":\"system\",\"index\":%d,\"kind\":\"system\",\"className\":", sysIdx++);
        if (n > 0) write_raw(head, (size_t)n);
      }
      write_json_wide(clsBuf);
      write_cstr(",\"name\":");
      write_json_wide(nameBuf);
      if (glyphBuf[0] != L'\0') {
        write_cstr(",\"glyph\":");
        write_json_wide(glyphBuf);
      }
      write_cstr("}");
      IUIAutomationElement_Release(cur);
      continue;
    }

    push_children_ltr(walker, cur, depth, stack, &sp, 512);
    IUIAutomationElement_Release(cur);
  }

  while (sp > 0) {
    sp--;
    if (stack[sp].el) IUIAutomationElement_Release(stack[sp].el);
  }
}

static void emit_registry_entries(void) {
  HKEY hRoot = NULL;
  if (RegOpenKeyExW(HKEY_CURRENT_USER, L"Control Panel\\NotifyIconSettings", 0, KEY_READ, &hRoot) != ERROR_SUCCESS) {
    return;
  }
  int first = 1;
  for (DWORD idx = 0; idx < 512; idx++) {
    wchar_t subName[128];
    DWORD subLen = 128;
    if (RegEnumKeyExW(hRoot, idx, subName, &subLen, NULL, NULL, NULL, NULL) != ERROR_SUCCESS) {
      break;
    }
    HKEY hSub = NULL;
    if (RegOpenKeyExW(hRoot, subName, 0, KEY_READ, &hSub) != ERROR_SUCCESS) {
      continue;
    }

    wchar_t exePath[1024];
    wchar_t tooltip[1024];
    wchar_t guidBuf[128];
    exePath[0] = L'\0';
    tooltip[0] = L'\0';
    guidBuf[0] = L'\0';
    DWORD cbExe = sizeof(exePath) - sizeof(wchar_t);
    DWORD typeExe = 0;
    if (RegQueryValueExW(hSub, L"ExecutablePath", NULL, &typeExe, (LPBYTE)exePath, &cbExe) != ERROR_SUCCESS ||
        (typeExe != REG_SZ && typeExe != REG_EXPAND_SZ)) {
      exePath[0] = L'\0';
    } else {
      exePath[1023] = L'\0';
    }

    DWORD cbTip = sizeof(tooltip) - sizeof(wchar_t);
    DWORD typeTip = 0;
    if (RegQueryValueExW(hSub, L"InitialTooltip", NULL, &typeTip, (LPBYTE)tooltip, &cbTip) != ERROR_SUCCESS ||
        typeTip != REG_SZ) {
      tooltip[0] = L'\0';
    } else {
      tooltip[1023] = L'\0';
    }

    DWORD cbGuid = sizeof(guidBuf) - sizeof(wchar_t);
    DWORD typeGuid = 0;
    if (RegQueryValueExW(hSub, L"IconGuid", NULL, &typeGuid, (LPBYTE)guidBuf, &cbGuid) != ERROR_SUCCESS ||
        typeGuid != REG_SZ) {
      guidBuf[0] = L'\0';
    } else {
      guidBuf[127] = L'\0';
    }

    int isPromoted = -1;
    DWORD promVal = 0;
    DWORD cbProm = sizeof(promVal);
    DWORD typeProm = 0;
    if (RegQueryValueExW(hSub, L"IsPromoted", NULL, &typeProm, (LPBYTE)&promVal, &cbProm) == ERROR_SUCCESS &&
        typeProm == REG_DWORD) {
      isPromoted = (promVal != 0) ? 1 : 0;
    }

    DWORD cbSnap = 0;
    DWORD typeSnap = 0;
    unsigned char* snapBuf = NULL;
    if (RegQueryValueExW(hSub, L"IconSnapshot", NULL, &typeSnap, NULL, &cbSnap) == ERROR_SUCCESS &&
        typeSnap == REG_BINARY && cbSnap >= 32 && cbSnap <= 131072) {
      snapBuf = (unsigned char*)malloc(cbSnap);
      if (snapBuf) {
        if (RegQueryValueExW(hSub, L"IconSnapshot", NULL, &typeSnap, snapBuf, &cbSnap) != ERROR_SUCCESS ||
            cbSnap < 32 ||
            snapBuf[0] != 0x89 || snapBuf[1] != 0x50 || snapBuf[2] != 0x4E || snapBuf[3] != 0x47) {
          free(snapBuf);
          snapBuf = NULL;
          cbSnap = 0;
        }
      }
    }

    RegCloseKey(hSub);

    if (!first) write_cstr(",");
    first = 0;
    write_cstr("{\"key\":");
    write_json_wide(subName);
    write_cstr(",\"executablePath\":");
    write_json_wide(exePath);
    write_cstr(",\"initialTooltip\":");
    write_json_wide(tooltip);
    write_cstr(",\"iconGuid\":");
    write_json_wide(guidBuf);
    char promStr[40];
    int pn = snprintf(promStr, sizeof(promStr), ",\"isPromoted\":%d", isPromoted);
    if (pn > 0) write_raw(promStr, (size_t)pn);
    if (snapBuf && cbSnap > 0) {
      write_cstr(",\"iconPngBase64\":");
      write_json_base64(snapBuf, cbSnap);
    }
    write_cstr("}");
    if (snapBuf) free(snapBuf);
  }
  RegCloseKey(hRoot);
}

static void emit_running_procs(void) {
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return;
  PROCESSENTRY32W pe;
  memset(&pe, 0, sizeof(pe));
  pe.dwSize = sizeof(pe);
  wchar_t seen[512][128];
  int seenCount = 0;
  int first = 1;
  if (Process32FirstW(snap, &pe)) {
    do {
      wchar_t lower[128];
      wcsncpy(lower, pe.szExeFile, 127);
      lower[127] = L'\0';
      _wcslwr(lower);
      if (lower[0] == L'\0') continue;
      int dup = 0;
      for (int i = 0; i < seenCount; i++) {
        if (wcscmp(seen[i], lower) == 0) {
          dup = 1;
          break;
        }
      }
      if (dup) continue;
      if (seenCount < 512) {
        wcsncpy(seen[seenCount], lower, 127);
        seen[seenCount][127] = L'\0';
        seenCount++;
      }
      if (!first) write_cstr(",");
      first = 0;
      write_json_wide(lower);
    } while (Process32NextW(snap, &pe));
  }
  CloseHandle(snap);
}

static int find_tray_element(
  IUIAutomation* uia,
  IUIAutomationTreeWalker* walker,
  const wchar_t* source,
  int targetIndex,
  const wchar_t* expectedName,
  IUIAutomationElement** outEl,
  HWND* outOuterHwnd
) {
  *outEl = NULL;
  *outOuterHwnd = NULL;
  int isOverflow = (_wcsicmp(source, L"overflow") == 0);
  int isSystem = (_wcsicmp(source, L"system") == 0);
  HWND outerHwnd = FindWindowW(
    isOverflow ? L"TopLevelWindowForOverflowXamlIsland" : L"Shell_TrayWnd",
    NULL
  );
  if (!outerHwnd) return 0;
  HWND bridgeHwnd = FindWindowExW(
    outerHwnd,
    NULL,
    L"Windows.UI.Composition.DesktopWindowContentBridge",
    NULL
  );
  if (!bridgeHwnd) return 0;
  *outOuterHwnd = outerHwnd;

  IUIAutomationElement* root = NULL;
  if (FAILED(IUIAutomation_ElementFromHandle(uia, (UIA_HWND)bridgeHwnd, &root)) || !root) {
    return 0;
  }

  StackItem stack[512];
  int sp = 0;
  int visited = 0;
  int curIdx = 0;
  IUIAutomationElement* atIndex = NULL;
  int atIndexMatchesName = 0;
  IUIAutomationElement* byName = NULL;
  stack[sp].el = root;
  stack[sp].depth = 0;
  sp++;

  while (sp > 0 && visited < 512) {
    sp--;
    IUIAutomationElement* cur = stack[sp].el;
    int depth = stack[sp].depth;
    visited++;

    BSTR aid = NULL;
    int hitType = 0;
    if (SUCCEEDED(IUIAutomationElement_get_CurrentAutomationId(cur, &aid)) && aid) {
      if (isSystem) {
        hitType = bstr_equals_w(aid, L"SystemTrayIcon");
      } else {
        hitType = bstr_equals_w(aid, L"NotifyItemIcon");
      }
      SysFreeString(aid);
    }

    if (hitType) {
      wchar_t nameBuf[1024];
      wchar_t clsBuf[128];
      wchar_t glyphBuf[16];
      nameBuf[0] = L'\0';
      clsBuf[0] = L'\0';
      glyphBuf[0] = L'\0';
      BSTR nameBstr = NULL;
      if (SUCCEEDED(IUIAutomationElement_get_CurrentName(cur, &nameBstr)) && nameBstr) {
        wcsncpy(nameBuf, nameBstr, 1023);
        nameBuf[1023] = L'\0';
        SysFreeString(nameBstr);
      }
      if (isSystem) {
        BSTR clsBstr = NULL;
        if (SUCCEEDED(IUIAutomationElement_get_CurrentClassName(cur, &clsBstr)) && clsBstr) {
          wcsncpy(clsBuf, clsBstr, 127);
          clsBuf[127] = L'\0';
          SysFreeString(clsBstr);
        }
        read_first_child_glyph(cur, walker, 0, glyphBuf, 16);
        if (should_skip_system_tray_item(cur, walker, clsBuf, nameBuf, glyphBuf)) {
          IUIAutomationElement_Release(cur);
          continue;
        }
      }

      int nameMatches = (expectedName && expectedName[0] != L'\0') ? wide_names_match(nameBuf, expectedName) : 0;
      if (curIdx == targetIndex) {
        IUIAutomationElement_AddRef(cur);
        atIndex = cur;
        atIndexMatchesName = nameMatches;
      }
      if (!byName && nameMatches) {
        IUIAutomationElement_AddRef(cur);
        byName = cur;
      }
      curIdx++;
      IUIAutomationElement_Release(cur);
      if (atIndex && (expectedName == NULL || expectedName[0] == L'\0' || atIndexMatchesName)) {
        break;
      }
      continue;
    }

    push_children_ltr(walker, cur, depth, stack, &sp, 512);
    IUIAutomationElement_Release(cur);
  }

  while (sp > 0) {
    sp--;
    if (stack[sp].el) IUIAutomationElement_Release(stack[sp].el);
  }

  if (atIndex && (!expectedName || expectedName[0] == L'\0' || atIndexMatchesName)) {
    if (byName) IUIAutomationElement_Release(byName);
    *outEl = atIndex;
    return 1;
  }
  if (byName) {
    if (atIndex) IUIAutomationElement_Release(atIndex);
    *outEl = byName;
    return 1;
  }
  if (atIndex) {
    *outEl = atIndex;
    return 1;
  }
  return 0;
}

static int cmd_list(void) {
  HRESULT hrCo = CoInitializeEx(NULL, COINIT_MULTITHREADED);
  int shouldUninit = SUCCEEDED(hrCo);
  IUIAutomation* uia = NULL;
  IUIAutomationTreeWalker* walker = NULL;

  if (FAILED(CoCreateInstance(
        &SA_CLSID_CUIAutomation,
        NULL,
        CLSCTX_INPROC_SERVER,
        &SA_IID_IUIAutomation,
        (void**)&uia)) || !uia) {
    write_cstr("{\"ok\":false,\"error\":\"uia_init_failed\"}\n");
    if (shouldUninit) CoUninitialize();
    return 1;
  }
  if (FAILED(IUIAutomation_get_RawViewWalker(uia, &walker)) || !walker) {
    IUIAutomation_Release(uia);
    write_cstr("{\"ok\":false,\"error\":\"walker_failed\"}\n");
    if (shouldUninit) CoUninitialize();
    return 1;
  }

  write_cstr("{\"ok\":true,\"items\":[");
  int first = 1;
  HWND tray = FindWindowW(L"Shell_TrayWnd", NULL);
  if (tray) {
    HWND bridge = FindWindowExW(tray, NULL, L"Windows.UI.Composition.DesktopWindowContentBridge", NULL);
    if (bridge) emit_bridge_items(uia, walker, bridge, "pinned", 1, &first);
  }
  HWND ov = FindWindowW(L"TopLevelWindowForOverflowXamlIsland", NULL);
  if (ov) {
    HWND ovBridge = FindWindowExW(ov, NULL, L"Windows.UI.Composition.DesktopWindowContentBridge", NULL);
    if (ovBridge) emit_bridge_items(uia, walker, ovBridge, "overflow", 0, &first);
  }
  write_cstr("],\"registry\":[");
  emit_registry_entries();
  write_cstr("],\"runningProcs\":[");
  emit_running_procs();
  write_cstr("]}\n");

  IUIAutomationTreeWalker_Release(walker);
  IUIAutomation_Release(uia);
  if (shouldUninit) CoUninitialize();
  return 0;
}

static int cmd_action(int isContextMenu, const wchar_t* source, int index, const wchar_t* expectedName) {
  HRESULT hrCo = CoInitializeEx(NULL, COINIT_MULTITHREADED);
  int shouldUninit = SUCCEEDED(hrCo);
  IUIAutomation* uia = NULL;
  IUIAutomationTreeWalker* walker = NULL;
  IUIAutomationElement* target = NULL;
  HWND outerHwnd = NULL;
  int exitCode = 1;

  if (FAILED(CoCreateInstance(
        &SA_CLSID_CUIAutomation,
        NULL,
        CLSCTX_INPROC_SERVER,
        &SA_IID_IUIAutomation,
        (void**)&uia)) || !uia) {
    write_cstr("{\"ok\":false,\"error\":\"uia_init_failed\"}\n");
    goto cleanup;
  }
  if (FAILED(IUIAutomation_get_RawViewWalker(uia, &walker)) || !walker) {
    write_cstr("{\"ok\":false,\"error\":\"walker_failed\"}\n");
    goto cleanup;
  }
  if (!find_tray_element(uia, walker, source, index, expectedName, &target, &outerHwnd) || !target) {
    write_cstr("{\"ok\":false,\"error\":\"not_found\"}\n");
    goto cleanup;
  }

  AllowSetForegroundWindow(ASFW_ANY);

  if (isContextMenu) {
    IUIAutomationElement3* el3 = NULL;
    HRESULT hrQi = IUIAutomationElement_QueryInterface(target, &SA_IID_IUIAutomationElement3, (void**)&el3);
    if (FAILED(hrQi) || !el3) {
      write_cstr("{\"ok\":false,\"error\":\"no_element3\"}\n");
      goto cleanup;
    }
    HRESULT hr = IUIAutomationElement3_ShowContextMenu(el3);
    if (FAILED(hr) && outerHwnd && !IsWindowVisible(outerHwnd)) {
      ShowWindowAsync(outerHwnd, SW_SHOWNOACTIVATE);
      Sleep(40);
      hr = IUIAutomationElement3_ShowContextMenu(el3);
      Sleep(20);
      ShowWindowAsync(outerHwnd, SW_HIDE);
    }
    IUIAutomationElement3_Release(el3);
    if (SUCCEEDED(hr)) {
      write_cstr("{\"ok\":true}\n");
      exitCode = 0;
    } else {
      char msg[96];
      int n = snprintf(msg, sizeof(msg), "{\"ok\":false,\"error\":\"show_context_menu_failed\",\"hr\":%ld}\n", (long)hr);
      if (n > 0) write_raw(msg, (size_t)n);
    }
  } else {
    IUIAutomationInvokePattern* inv = NULL;
    HRESULT hrQi = IUIAutomationElement_GetCurrentPatternAs(
      target,
      UIA_InvokePatternId,
      &SA_IID_IUIAutomationInvokePattern,
      (void**)&inv
    );
    if (FAILED(hrQi) || !inv) {
      write_cstr("{\"ok\":false,\"error\":\"no_invoke_pattern\"}\n");
      goto cleanup;
    }
    HRESULT hr = IUIAutomationInvokePattern_Invoke(inv);
    IUIAutomationInvokePattern_Release(inv);
    if (SUCCEEDED(hr)) {
      write_cstr("{\"ok\":true}\n");
      exitCode = 0;
    } else {
      char msg[96];
      int n = snprintf(msg, sizeof(msg), "{\"ok\":false,\"error\":\"invoke_failed\",\"hr\":%ld}\n", (long)hr);
      if (n > 0) write_raw(msg, (size_t)n);
    }
  }

cleanup:
  if (target) IUIAutomationElement_Release(target);
  if (walker) IUIAutomationTreeWalker_Release(walker);
  if (uia) IUIAutomation_Release(uia);
  if (shouldUninit) CoUninitialize();
  return exitCode;
}

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE hPrev, LPWSTR lpCmdLine, int nCmdShow) {
  (void)hInst;
  (void)hPrev;
  (void)lpCmdLine;
  (void)nCmdShow;
  enable_dpi_awareness();

  int argc = 0;
  LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (!argv || argc < 2) {
    write_cstr("{\"ok\":false,\"error\":\"usage\"}\n");
    if (argv) LocalFree(argv);
    return 1;
  }

  int rc = 1;
  if (_wcsicmp(argv[1], L"list") == 0) {
    rc = cmd_list();
  } else if ((_wcsicmp(argv[1], L"invoke") == 0 || _wcsicmp(argv[1], L"context-menu") == 0) && argc >= 4) {
    int isCtx = (_wcsicmp(argv[1], L"context-menu") == 0);
    int index = _wtoi(argv[3]);
    const wchar_t* expected = (argc >= 5) ? argv[4] : L"";
    rc = cmd_action(isCtx, argv[2], index, expected);
  } else {
    write_cstr("{\"ok\":false,\"error\":\"invalid_command\"}\n");
  }

  LocalFree(argv);
  return rc;
}
