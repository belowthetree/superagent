#define COBJMACROS
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <ole2.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

static const GUID kIID_IContextMenu = {
    0x000214e4, 0x0000, 0x0000, { 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46 }
};
static const GUID kIID_IContextMenu2 = {
    0x000214f4, 0x0000, 0x0000, { 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46 }
};
static const GUID kIID_IContextMenu3 = {
    0xbcfce0a0, 0xec17, 0x11d0, { 0x8d, 0x10, 0x00, 0xa0, 0xc9, 0x0f, 0x27, 0x19 }
};
static const GUID kIID_IShellFolder = {
    0x000214e6, 0x0000, 0x0000, { 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46 }
};

static IContextMenu2 *g_cm2 = NULL;
static IContextMenu3 *g_cm3 = NULL;
static HWND g_owner_hwnd = NULL;

static void enable_dpi_awareness(void) {
    HMODULE user32 = GetModuleHandleW(L"user32.dll");
    if (user32) {
        typedef BOOL(WINAPI * SetCtxFn)(HANDLE);
        SetCtxFn set_ctx = (SetCtxFn)(void *)GetProcAddress(user32, "SetProcessDpiAwarenessContext");
        if (set_ctx && set_ctx((HANDLE)-4)) { /* DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 */
            return;
        }
    }
    SetProcessDPIAware();
}

static void write_raw_stdout(const char *data, size_t len) {
    HANDLE h = GetStdHandle(STD_OUTPUT_HANDLE);
    if (h == NULL || h == INVALID_HANDLE_VALUE) return;
    DWORD written = 0;
    WriteFile(h, data, (DWORD)len, &written, NULL);
}

static void write_cstr_stdout(const char *s) {
    write_raw_stdout(s, strlen(s));
}

static void close_stdout(void) {
    HANDLE h = GetStdHandle(STD_OUTPUT_HANDLE);
    if (h != NULL && h != INVALID_HANDLE_VALUE) {
        FlushFileBuffers(h);
        CloseHandle(h);
        SetStdHandle(STD_OUTPUT_HANDLE, INVALID_HANDLE_VALUE);
    }
}

static void write_json_wide_string(const wchar_t *ws) {
    int utf8_len = WideCharToMultiByte(CP_UTF8, 0, ws, -1, NULL, 0, NULL, NULL);
    if (utf8_len <= 0) {
        write_cstr_stdout("\"\"");
        return;
    }
    char *buf = (char *)malloc((size_t)utf8_len);
    if (!buf) {
        write_cstr_stdout("\"\"");
        return;
    }
    WideCharToMultiByte(CP_UTF8, 0, ws, -1, buf, utf8_len, NULL, NULL);

    write_cstr_stdout("\"");
    const unsigned char *p = (const unsigned char *)buf;
    for (int i = 0; i < utf8_len - 1; i++) {
        unsigned char c = p[i];
        if (c == '"') {
            write_cstr_stdout("\\\"");
        } else if (c == '\\') {
            write_cstr_stdout("\\\\");
        } else if (c == '\b') {
            write_cstr_stdout("\\b");
        } else if (c == '\f') {
            write_cstr_stdout("\\f");
        } else if (c == '\n') {
            write_cstr_stdout("\\n");
        } else if (c == '\r') {
            write_cstr_stdout("\\r");
        } else if (c == '\t') {
            write_cstr_stdout("\\t");
        } else if (c < 0x20) {
            char esc[8];
            int n = snprintf(esc, sizeof(esc), "\\u%04x", (unsigned int)c);
            if (n > 0) write_raw_stdout(esc, (size_t)n);
        } else {
            write_raw_stdout((const char *)&c, 1);
        }
    }
    write_cstr_stdout("\"");
    free(buf);
}

static BOOL open_clipboard_retry(void) {
    for (int i = 0; i < 12; i++) {
        if (OpenClipboard(NULL)) return TRUE;
        Sleep(20);
    }
    return FALSE;
}

static int cmd_clip_set(int argc, LPWSTR *argv) {
    if (argc < 4) {
        write_cstr_stdout("{\"ok\":false,\"error\":\"usage\"}\n");
        return 1;
    }
    DWORD effect = DROPEFFECT_COPY;
    if (_wcsicmp(argv[2], L"cut") == 0) {
        effect = DROPEFFECT_MOVE;
    } else if (_wcsicmp(argv[2], L"copy") != 0) {
        write_cstr_stdout("{\"ok\":false,\"error\":\"invalid_effect\"}\n");
        return 1;
    }

    size_t total_chars = 1; /* trailing extra NUL */
    for (int i = 3; i < argc; i++) {
        total_chars += wcslen(argv[i]) + 1;
    }
    size_t drop_bytes = sizeof(DROPFILES) + total_chars * sizeof(wchar_t);
    HGLOBAL hDrop = GlobalAlloc(GHND | GMEM_SHARE, drop_bytes);
    if (!hDrop) {
        write_cstr_stdout("{\"ok\":false,\"error\":\"alloc\"}\n");
        return 1;
    }
    DROPFILES *df = (DROPFILES *)GlobalLock(hDrop);
    if (!df) {
        GlobalFree(hDrop);
        write_cstr_stdout("{\"ok\":false,\"error\":\"lock\"}\n");
        return 1;
    }
    df->pFiles = sizeof(DROPFILES);
    df->fWide = TRUE;
    wchar_t *dst = (wchar_t *)((BYTE *)df + sizeof(DROPFILES));
    for (int i = 3; i < argc; i++) {
        size_t len = wcslen(argv[i]);
        memcpy(dst, argv[i], (len + 1) * sizeof(wchar_t));
        dst += len + 1;
    }
    *dst = L'\0';
    GlobalUnlock(hDrop);

    HGLOBAL hEffect = GlobalAlloc(GHND | GMEM_SHARE, sizeof(DWORD));
    if (!hEffect) {
        GlobalFree(hDrop);
        write_cstr_stdout("{\"ok\":false,\"error\":\"alloc_effect\"}\n");
        return 1;
    }
    DWORD *pe = (DWORD *)GlobalLock(hEffect);
    if (!pe) {
        GlobalFree(hDrop);
        GlobalFree(hEffect);
        write_cstr_stdout("{\"ok\":false,\"error\":\"lock_effect\"}\n");
        return 1;
    }
    *pe = effect;
    GlobalUnlock(hEffect);

    UINT fmt_effect = RegisterClipboardFormatW(CFSTR_PREFERREDDROPEFFECT);
    if (!open_clipboard_retry()) {
        GlobalFree(hDrop);
        GlobalFree(hEffect);
        write_cstr_stdout("{\"ok\":false,\"error\":\"open_clipboard\"}\n");
        return 1;
    }

    EmptyClipboard();
    BOOL ok = SetClipboardData(CF_HDROP, hDrop) != NULL;
    if (ok) {
        hDrop = NULL; /* owned by clipboard */
    }
    if (ok && fmt_effect != 0) {
        if (SetClipboardData(fmt_effect, hEffect) != NULL) {
            hEffect = NULL; /* owned by clipboard */
        }
    }
    CloseClipboard();

    if (hDrop) GlobalFree(hDrop);
    if (hEffect) GlobalFree(hEffect);

    if (!ok) {
        write_cstr_stdout("{\"ok\":false,\"error\":\"set_clipboard\"}\n");
        return 1;
    }
    write_cstr_stdout("{\"ok\":true}\n");
    return 0;
}

static int cmd_clip_get(void) {
    if (!IsClipboardFormatAvailable(CF_HDROP)) {
        write_cstr_stdout("{\"effect\":\"none\",\"paths\":[]}\n");
        return 0;
    }
    if (!open_clipboard_retry()) {
        write_cstr_stdout("{\"effect\":\"none\",\"paths\":[]}\n");
        return 0;
    }

    const char *effect_str = "copy";
    UINT fmt_effect = RegisterClipboardFormatW(CFSTR_PREFERREDDROPEFFECT);
    if (fmt_effect != 0 && IsClipboardFormatAvailable(fmt_effect)) {
        HANDLE hEff = GetClipboardData(fmt_effect);
        if (hEff) {
            DWORD *pe = (DWORD *)GlobalLock(hEff);
            if (pe) {
                if ((*pe & DROPEFFECT_MOVE) != 0 && (*pe & DROPEFFECT_COPY) == 0) {
                    effect_str = "cut";
                }
                GlobalUnlock(hEff);
            }
        }
    }

    HANDLE hDrop = GetClipboardData(CF_HDROP);
    if (!hDrop) {
        CloseClipboard();
        write_cstr_stdout("{\"effect\":\"none\",\"paths\":[]}\n");
        return 0;
    }

    HDROP drop = (HDROP)hDrop;
    UINT count = DragQueryFileW(drop, 0xFFFFFFFFu, NULL, 0);
    if (count == 0) {
        CloseClipboard();
        write_cstr_stdout("{\"effect\":\"none\",\"paths\":[]}\n");
        return 0;
    }

    write_cstr_stdout("{\"effect\":\"");
    write_cstr_stdout(effect_str);
    write_cstr_stdout("\",\"paths\":[");

    BOOL first = TRUE;
    for (UINT i = 0; i < count; i++) {
        UINT len = DragQueryFileW(drop, i, NULL, 0);
        if (len == 0) continue;
        wchar_t *buf = (wchar_t *)malloc((len + 1) * sizeof(wchar_t));
        if (!buf) continue;
        if (DragQueryFileW(drop, i, buf, len + 1) > 0) {
            if (!first) write_cstr_stdout(",");
            first = FALSE;
            write_json_wide_string(buf);
        }
        free(buf);
    }

    CloseClipboard();
    write_cstr_stdout("]}\n");
    return 0;
}

static int cmd_clip_clear(void) {
    if (IsClipboardFormatAvailable(CF_HDROP)) {
        if (open_clipboard_retry()) {
            EmptyClipboard();
            CloseClipboard();
        }
    }
    write_cstr_stdout("{\"ok\":true}\n");
    return 0;
}

typedef struct {
    DWORD pid;
    HWND skip_hwnd;
    BOOL found_visible;
} EnumPidState;

static BOOL CALLBACK enum_visible_pid_windows(HWND hwnd, LPARAM lParam) {
    EnumPidState *st = (EnumPidState *)lParam;
    if (hwnd == st->skip_hwnd) return TRUE;
    if (!IsWindowVisible(hwnd)) return TRUE;
    DWORD wpid = 0;
    GetWindowThreadProcessId(hwnd, &wpid);
    if (wpid == st->pid) {
        st->found_visible = TRUE;
        return FALSE;
    }
    return TRUE;
}

static BOOL has_visible_owned_window(HWND skip_hwnd) {
    EnumPidState st;
    st.pid = GetCurrentProcessId();
    st.skip_hwnd = skip_hwnd;
    st.found_visible = FALSE;
    EnumWindows(enum_visible_pid_windows, (LPARAM)&st);
    return st.found_visible;
}

static void pump_messages_briefly(void) {
    MSG msg;
    while (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
}

static void wait_for_modeless_dialogs(HWND skip_hwnd, DWORD appear_timeout_ms) {
    DWORD start = GetTickCount();
    BOOL saw_window = FALSE;
    for (;;) {
        pump_messages_briefly();
        BOOL visible = has_visible_owned_window(skip_hwnd);
        if (visible) {
            saw_window = TRUE;
        } else if (saw_window) {
            break;
        } else if (GetTickCount() - start >= appear_timeout_ms) {
            break;
        }
        MsgWaitForMultipleObjects(0, NULL, FALSE, 40, QS_ALLINPUT);
    }
}

static int cmd_properties(const wchar_t *target_path) {
    HRESULT hr = OleInitialize(NULL);
    SHELLEXECUTEINFOW sei;
    ZeroMemory(&sei, sizeof(sei));
    sei.cbSize = sizeof(sei);
    sei.fMask = SEE_MASK_INVOKEIDLIST;
    sei.lpVerb = L"properties";
    sei.lpFile = target_path;
    sei.nShow = SW_SHOW;

    BOOL ok = ShellExecuteExW(&sei);
    if (!ok) {
        if (SUCCEEDED(hr)) OleUninitialize();
        write_cstr_stdout("{\"ok\":false,\"error\":\"shellexec\"}\n");
        return 1;
    }

    write_cstr_stdout("{\"ok\":true}\n");
    wait_for_modeless_dialogs(NULL, 2000);
    if (SUCCEEDED(hr)) OleUninitialize();
    return 0;
}

static LRESULT CALLBACK ctx_wnd_proc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (g_cm3) {
        LRESULT res = 0;
        if (msg == WM_INITMENUPOPUP || msg == WM_DRAWITEM || msg == WM_MEASUREITEM || msg == WM_MENUCHAR) {
            if (SUCCEEDED(IContextMenu3_HandleMenuMsg2(g_cm3, msg, wParam, lParam, &res))) {
                return res;
            }
        }
    } else if (g_cm2) {
        if (msg == WM_INITMENUPOPUP || msg == WM_DRAWITEM || msg == WM_MEASUREITEM) {
            if (SUCCEEDED(IContextMenu2_HandleMenuMsg(g_cm2, msg, wParam, lParam))) {
                return 0;
            }
        }
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

static HWND create_owner_window(int x, int y) {
    WNDCLASSW wc;
    ZeroMemory(&wc, sizeof(wc));
    wc.lpfnWndProc = ctx_wnd_proc;
    wc.hInstance = GetModuleHandleW(NULL);
    wc.lpszClassName = L"SaShellCtxWnd";
    RegisterClassW(&wc);

    HWND hwnd = CreateWindowExW(
        WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
        L"SaShellCtxWnd",
        L"",
        WS_POPUP,
        x,
        y,
        0,
        0,
        NULL,
        NULL,
        wc.hInstance,
        NULL
    );
    return hwnd;
}

static int cmd_context_menu(BOOL is_bg, int x, int y, const wchar_t *target_path) {
    HRESULT ole_hr = OleInitialize(NULL);
    g_owner_hwnd = create_owner_window(x, y);
    if (!g_owner_hwnd) {
        if (SUCCEEDED(ole_hr)) OleUninitialize();
        write_cstr_stdout("{\"ok\":false,\"invoked\":false,\"error\":\"window\"}\n");
        return 1;
    }

    IShellFolder *desktop = NULL;
    IShellFolder *folder = NULL;
    IContextMenu *cm = NULL;
    HMENU hMenu = NULL;
    BOOL invoked = FALSE;
    HRESULT hr = E_FAIL;

    if (is_bg) {
        LPITEMIDLIST pidl_dir = NULL;
        hr = SHParseDisplayName(target_path, NULL, &pidl_dir, 0, NULL);
        if (SUCCEEDED(hr) && pidl_dir) {
            hr = SHGetDesktopFolder(&desktop);
            if (SUCCEEDED(hr) && desktop) {
                if (pidl_dir->mkid.cb == 0) {
                    folder = desktop;
                    desktop = NULL;
                } else {
                    hr = IShellFolder_BindToObject(
                        desktop,
                        pidl_dir,
                        NULL,
                        &kIID_IShellFolder,
                        (void **)&folder
                    );
                }
            }
            CoTaskMemFree(pidl_dir);
        }
        if (SUCCEEDED(hr) && folder) {
            hr = IShellFolder_CreateViewObject(folder, g_owner_hwnd, &kIID_IContextMenu, (void **)&cm);
        }
    } else {
        LPITEMIDLIST pidl_full = NULL;
        hr = SHParseDisplayName(target_path, NULL, &pidl_full, 0, NULL);
        if (SUCCEEDED(hr) && pidl_full) {
            LPCITEMIDLIST pidl_child = NULL;
            hr = SHBindToParent(pidl_full, &kIID_IShellFolder, (void **)&folder, &pidl_child);
            if (SUCCEEDED(hr) && folder && pidl_child) {
                hr = IShellFolder_GetUIObjectOf(
                    folder,
                    g_owner_hwnd,
                    1,
                    &pidl_child,
                    &kIID_IContextMenu,
                    NULL,
                    (void **)&cm
                );
            }
            CoTaskMemFree(pidl_full);
        }
    }

    if (FAILED(hr) || !cm) {
        if (folder) IShellFolder_Release(folder);
        if (desktop) IShellFolder_Release(desktop);
        DestroyWindow(g_owner_hwnd);
        g_owner_hwnd = NULL;
        if (SUCCEEDED(ole_hr)) OleUninitialize();
        write_cstr_stdout("{\"ok\":false,\"invoked\":false,\"error\":\"icontextmenu\"}\n");
        return 1;
    }

    IContextMenu_QueryInterface(cm, &kIID_IContextMenu2, (void **)&g_cm2);
    IContextMenu_QueryInterface(cm, &kIID_IContextMenu3, (void **)&g_cm3);

    hMenu = CreatePopupMenu();
    if (hMenu) {
        hr = IContextMenu_QueryContextMenu(cm, hMenu, 0, 1, 0x7FFF, CMF_NORMAL | CMF_EXPLORE);
        if (SUCCEEDED(hr)) {
            ShowWindow(g_owner_hwnd, SW_SHOW);
            SetForegroundWindow(g_owner_hwnd);
            UINT cmd = TrackPopupMenuEx(
                hMenu,
                TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_LEFTALIGN,
                x,
                y,
                g_owner_hwnd,
                NULL
            );
            PostMessageW(g_owner_hwnd, WM_NULL, 0, 0);
            if (cmd > 0) {
                CMINVOKECOMMANDINFOEX ici;
                ZeroMemory(&ici, sizeof(ici));
                ici.cbSize = sizeof(ici);
                ici.fMask = CMIC_MASK_UNICODE | CMIC_MASK_PTINVOKE | CMIC_MASK_ASYNCOK;
                ici.hwnd = g_owner_hwnd;
                ici.lpVerb = MAKEINTRESOURCEA(cmd - 1);
                ici.lpVerbW = MAKEINTRESOURCEW(cmd - 1);
                ici.nShow = SW_SHOWNORMAL;
                ici.ptInvoke.x = x;
                ici.ptInvoke.y = y;
                HRESULT inv_hr = IContextMenu_InvokeCommand(cm, (LPCMINVOKECOMMANDINFO)&ici);
                if (SUCCEEDED(inv_hr)) {
                    invoked = TRUE;
                }
            }
        }
        DestroyMenu(hMenu);
    }

    if (g_cm3) {
        IContextMenu3_Release(g_cm3);
        g_cm3 = NULL;
    }
    if (g_cm2) {
        IContextMenu2_Release(g_cm2);
        g_cm2 = NULL;
    }
    IContextMenu_Release(cm);
    if (folder) IShellFolder_Release(folder);
    if (desktop) IShellFolder_Release(desktop);

    write_cstr_stdout(invoked ? "{\"ok\":true,\"invoked\":true}\n" : "{\"ok\":true,\"invoked\":false}\n");
    close_stdout();

    if (invoked) {
        wait_for_modeless_dialogs(g_owner_hwnd, 800);
    }

    DestroyWindow(g_owner_hwnd);
    g_owner_hwnd = NULL;
    if (SUCCEEDED(ole_hr)) OleUninitialize();
    return 0;
}

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE hPrev, LPWSTR lpCmdLine, int nShow) {
    (void)hInst;
    (void)hPrev;
    (void)lpCmdLine;
    (void)nShow;

    enable_dpi_awareness();

    int argc = 0;
    LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv || argc < 2) {
        if (argv) LocalFree(argv);
        write_cstr_stdout("{\"ok\":false,\"error\":\"missing_command\"}\n");
        return 1;
    }

    int rc = 1;
    if (_wcsicmp(argv[1], L"clip-set") == 0) {
        rc = cmd_clip_set(argc, argv);
    } else if (_wcsicmp(argv[1], L"clip-get") == 0) {
        rc = cmd_clip_get();
    } else if (_wcsicmp(argv[1], L"clip-clear") == 0) {
        rc = cmd_clip_clear();
    } else if (_wcsicmp(argv[1], L"properties") == 0 && argc >= 3) {
        rc = cmd_properties(argv[2]);
    } else if (_wcsicmp(argv[1], L"menu") == 0 && argc >= 5) {
        int x = _wtoi(argv[2]);
        int y = _wtoi(argv[3]);
        rc = cmd_context_menu(FALSE, x, y, argv[4]);
    } else if (_wcsicmp(argv[1], L"bgmenu") == 0 && argc >= 5) {
        int x = _wtoi(argv[2]);
        int y = _wtoi(argv[3]);
        rc = cmd_context_menu(TRUE, x, y, argv[4]);
    } else {
        write_cstr_stdout("{\"ok\":false,\"error\":\"unknown_command\"}\n");
        rc = 1;
    }

    LocalFree(argv);
    return rc;
}
