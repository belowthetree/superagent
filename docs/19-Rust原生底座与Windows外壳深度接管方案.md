# 19. Rust 原生底座与 Windows 外壳深度接管方案

> 返回总览：[`设计方案.md`](./设计方案.md) ｜ 上游依赖：[`01-微内核与配置架构.md`](./01-微内核与配置架构.md)、[`04-窗口管理与OS底层接管.md`](./04-窗口管理与OS底层接管.md)、[`06-多显示器屏幕支持.md`](./06-多显示器屏幕支持.md)、[`10-边缘贴边挂载与下拉插件.md`](./10-边缘贴边挂载与下拉插件.md)、[`15-路由通知中心与顶部下拉通知窗.md`](./15-路由通知中心与顶部下拉通知窗.md)
>
> **状态**：Phase A 与 Phase B 已实施完成并通过自动化验证（待实机联调与 Phase C 实施）

---

## 一、背景、目标与已确认架构决策

### 1.1 核心动机

当前 `superagent` 的 Windows 11 底层接管能力碎裂分布在 Node.js FFI 与 4 个独立 C 辅助进程中：

- [`os-bridge.ts`](../packages/host-kernel/src/services/os-bridge.ts)（**5606 行**）同时承载窗口枚举、AppBar、任务栏控制、应用扫描、图标提取、文件搜索、剪贴板、DWM 缩略图与子进程管道调度，职责过载；
- [`os-win32-ffi.ts`](../packages/host-kernel/src/services/os-win32-ffi.ts)（**771 行**）通过 `koffi` 在 Electron 主进程内绑定 60+ Win32 API，同步/异步混用且受制于 Electron ABI 与主进程生命周期；
- 4 个分散 C 工具（[`key-hook.c`](../packages/host-kernel/native/key-hook.c) 1867 行、[`tray-bridge.c`](../packages/host-kernel/native/tray-bridge.c) 851 行、[`shell-context.c`](../packages/host-kernel/native/shell-context.c) 565 行、[`win-launcher.c`](../packages/host-kernel/native/win-launcher.c) 647 行）手写 COM / UIA / `COBJMACROS` 样板极重且缺乏单元测覆盖；
- 在实际桌面替换体验上仍存在四类明显短板：
  1. **系统托盘**依赖短命子进程 `sa-tray-bridge.exe` 遍历 Win11 XAML Island UIA 树 + [`system-tray-matcher.ts`](../packages/host-kernel/src/services/system-tray-matcher.ts)（490 行）启发式匹配注册表图标，存在冷启动延迟、无实时进度/角标/闪烁、右键菜单弹出坐标依赖隐藏任务栏等问题；
  2. **任务栏隐藏**目前直接执行 `ShowWindow(SW_HIDE)`，长期隐藏会导致部分输入法与键盘布局切换异常，且现有守卫绑定在 `sa-key-hook.exe` 的 `parent_watch_thread` 上，存在被任务管理器「结束进程树」一并终止的风险；
  3. **应用扫描与文件搜索**仅扫开始菜单 `.lnk` + 9 个硬编码系统工具，遗漏 MSIX/UWP 与 Steam；文件搜索仅对 4 个目录做 3 层递归 `readdir`（上限 2500 条）；
  4. **系统外壳面板能力**（Windows 原生通知、SMTC 媒体、单应用音量、Wi-Fi/蓝牙电量/亮度/热拔插驱动器弹出、剪贴板历史）尚未下沉为统一的宿主原生服务。

本方案将跨进程 Windows OS 原生能力收编进**单一 Rust 原生守护进程（`sa-native-core.exe`）**，并将必须同进程执行的 5 组 Win32 强约束 API 极简收敛到**`< 400` 行 Node-API（N-API v8）同进程垫片 `sa-inproc-shim.node`**（实际约 250–350 行 Rust），保留 **Electron 界面层**与**双端 Cordis 插件微内核**不变，以渐进式、可灰度回退的方式完成替换与能力补全。

### 1.2 核心架构决策表

| 决策项 | 已确认方案 | 核心依据 |
| :--- | :--- | :--- |
| **底座形态** | **独立 Rust 守护进程（`sa-native-core.exe` + 脱树 `--watch` 守卫）+ 极薄同进程原生垫片（`sa-inproc-shim.node`，5 组 API / `< 400` 行）+ 短命隔离 `--shell-context` 子进程** | ① **故障隔离**：Electron 崩溃或 `shell.rebootHost` 热重启期间，低级键鼠钩子、任务栏透明保活、AppBar、托盘代理不断档；② **尊重 Win32 同进程红线**：`DwmRegisterThumbnail`（必须由目标窗所属进程调用）、`WM_WINDOWPOSCHANGING` 原地指针改写、自身窗 `DwmSetWindowAttribute`、早期 `SetEvent` 与 `GetWindowRect`（`getPhysicalWindowRect`）保留在 N-API v8 稳定 ABI 垫片内（不随 Electron 小版本重编）；③ **扩展隔离**：`IContextMenu2/3` 与属性窗以短命子进程运行，防第三方 DLL 污染常驻守护进程 |
| **通信与同步模型** | **Windows Named Pipe（`FILE_FLAG_OVERLAPPED` + 优先级分帧）+ 本地只读同步镜像 + 有序异步写入队列** | 本地 Named Pipe 往返延迟 0.05–0.2ms；高频只读接口（`listOpenWindowsFast`、`getForegroundHwnd`、`scanTopmostBand` 等）读内存镜像维持 O(1) 同步返回，写路径按 `layoutEpoch` 异步有序执行，避免对上层状态机造成全量同步转异步断层 |
| **唯一重启权（Single Restart Owner）** | **仅 `NativeCoreTransport` 持有重启权；`--watch` 守卫只还原不重启** | `--watch` 无法获取 Electron 侧新生成的随机 `nonce`/`token`，强行重启会导致鉴权失败产生孤儿进程或在 Electron 已崩溃时继续隐藏任务栏锁死桌面 |
| **Cordis 与 UI 边界** | **Host/Client `@deepseek-ai/cordis`、配置叠加、Tier 1/2 沙箱、窗口布局策略（BSP/Deck/Grid/Monocle）、LLM/Agent/Router/MCP/RemoteBridge 与 React 19 UI 全部保留在 Electron + Node 层** | `superagent` 的核心差异化能力（Cordis fiber 热重启、`esbuild` 内存 JIT 造挂件、`utilityProcess` `.deskp` v2 沙箱、AI SDK / ACP / MCP 生态）强依赖 JS/TS 动态运行时；Rust 严格定位为**无 UI、无业务策略、无插件运行时的 OS HAL** |
| **许可证与净室开发红线** | **严禁复制或链接 `E:\Project\smooth` 的 GPL-3.0 源码，并引入 `cargo-deny` 许可证门禁** | 参考项目 `smooth` 的 `core` / `platform` / `shell` crate 为 `GPL-3.0-only`（仅 `motion` / `shapes` / `compose` 三个图形/弹簧 crate 为 `MIT OR Apache-2.0`），与本仓 [`LICENSE`](../LICENSE)（`MITNC-1.0`）**不兼容**。全部 Rust 代码基于微软公开 Win32/COM/WinRT API 文档及 Apache-2.0 ManagedShell 公开协议规范**净室重写**，`native/deny.toml` 在 CI 自动拦截任何 GPL/LGPL/AGPL/MPL 传递依赖 |
| **测试与跨平台约束** | **`NativeCoreTransport` 抽象三后端**（Win32 管道 / Vitest Mock / macOS & Linux Fallback） | 严格保留 Vitest `node` 环境与 `HostRuntimeDeps.disableWin32Mutations` 安全边界，确保单测绝不触碰宿主机真实窗口、任务栏与 AppBar |

### 1.3 明确非目标

- 不将 React UI、Cordis 微内核、窗口布局策略（Dwindle BSP / Agent Deck）或 LLM/Agent/Router 重写至 Rust。
- **不承诺**将 Electron 常驻内存降至 `smooth` 的 20MB / 120ms 量级（只要界面层仍由多 `BrowserWindow` 承载，内存基线仍在数百 MB 级；远期轻窗混合渲染仅作 §7.1 评估预留，不纳入 Phase A–C）。
- 不向任何第三方进程注入 DLL，不修改系统文件，不要求管理员权限运行。
- 不破坏 macOS / Linux 回退运行能力与现有 `os.*` / `clipboard.*` RPC 契约向后兼容性。

---

## 二、现状诊断与能力差距矩阵

| Windows 外壳维度 | 当前实现与精确位置 | 核心痛点 | 目标方案（Rust 底座净室实现） |
| :--- | :--- | :--- | :--- |
| **主进程同进程 Win32 强约束** | `bootstrap.ts:929`（`WM_WINDOWPOSCHANGING`）、`os-bridge.ts:350-500,792,1804,2991,3490,3501,3517`、`parked-window-manager.ts:267-285` | `koffi` 绑定了 60+ API，其中 `DwmRegisterThumbnail`、原地改写 `WINDOWPOS*`（含三段 Z 序遍历）、自身窗 `DwmSetWindowAttribute`、启动 `SetEvent` 与 `GetWindowRect` **不可跨进程或同进程更精准** | 收敛为极薄 N-API v8 垫片 `sa-inproc-shim.node`（5 组 API，`< 400` 行，实际约 250–350 行 Rust）；Phase A 暂留现有 `koffi` 局部调用，Phase B 验收垫片后移除 `koffi` |
| **任务栏隐藏与防丢守护** | `os-bridge.ts:1956-2358`（记账文件 **`.taskbar-takeover.json`**）、`key-hook.c:204-355`、`bootstrap.ts:5144-5178` | 纯 `SW_HIDE` 易影响部分输入法/键盘布局；守卫同进程树易被强杀；缺 `follow_room` 与 `settle()`；现有探针仅查 `IsWindowVisible()` | 沿用 `userdata/.taskbar-takeover.json`（升级 `schemaVersion: 2`）；`WS_EX_LAYERED` + **`WS_EX_TRANSPARENT`** + `LWA_ALPHA=0` + `SW_SHOWNA` 保活；二次派生脱树 `--watch` 只还原不重启；同步升级视觉有效可见性探针 |
| **系统托盘（通知区域）** | `tray-bridge.c` + `system-tray-matcher.ts` + `bootstrap.ts:4864`（`createTray()`） | UIA 遍历子进程冷启动延迟高；注册表启发式匹配图标；无 `ITaskbarList3` 进度/角标/闪烁；Win11 24H2 系统自带图标在 XAML Island 中不走 `WM_COPYDATA` | 自建顶置 `Shell_TrayWnd` + `TaskbandHWND` 代理（过滤 `electronPid` 防自环）；严格枚举 `explorer.exe` + 零共享锁防 `SHAppBarMessage` 自回环死锁；Phase C 采用第三方代理 + 系统区轻量兼容双源过渡 |
| **键鼠钩子与 OSD 接管** | `key-hook.c`（44 种 `EV_*` 事件） | 缺游戏/反作弊拦截 `SendInput` 时的 `deaf` 降级；管理员前景无法截获系统开始菜单；未接管 Band 18 音量/亮度 OSD | `hook-input` 高优线程运行零堆分配纯状态机 `KeyMachine`（全单测）；支持 `deaf` 降级、管理员前景 `SC_TASKLIST` 切接管、可选 `GetWindowBand` 透明接管音量/亮度 OSD |
| **窗口枚举与混合 DPI/DWM** | `os-bridge.ts` + `external-edge-drawer-controller.ts` | `EnumWindows` 遗漏高 Z-band 全屏 `ApplicationFrameWindow`；跨 DPI 移窗未扣 `DWMWA_EXTENDED_FRAME_BOUNDS` 与二次缩放偏移；未区分浏览器多 Profile | 补扫全屏 UWP 帧窗口；读 `IPropertyStore` 识别浏览器 Profile；跨屏移窗扣不可见边框并连发两次 `SetWindowPos`；高频只读走本地内存快照镜像维持 O(1) 同步 |
| **应用扫描与图标提取** | `os-bridge.ts:4975-5100` | 仅枚举开始菜单 `.lnk` + 9 个硬编码系统工具；依赖 `SHGetFileInfoW`/缓存易膨胀 | `IShellItem2` 枚举 `FOLDERID_AppsFolder`（含 MSIX/UWP、桌面快捷方式、Steam、卸载项）；`IExtractIconW` + `SHDefExtractIconW` + MSIX `unplated` 深浅色无底板图，规避 `IShellItemImageFactory` 48MB 缓存泄漏 |
| **全盘文件搜索** | `os-bridge.ts:5512-5606` | 仅对 4 目录做 3 层递归 `readdir`（上限 2500 条），无法覆盖全盘且首次刷新慢 | 三级链路：**Everything IPC (`QUERY2W`)** → **WinRT `StorageFolder` 索引查询**（`OnlyUseIndexer`）→ 受限目录遍历回退 |
| **原生右键菜单与剪贴板** | `shell-context.c` + `packages/builtin-plugins/src/plugin-file-explorer/host.ts:256` | `shell-context.c` 独立 C 进程维护成本高；第三方右键 DLL 若并入常驻 daemon 会拖垮全外壳 | 以同一 Rust 二进制提供**短命隔离子命令** `sa-native-core.exe --shell-context ...`，由 `FileExplorerService` 按需派生，退出即自动回收第三方 DLL |
| **系统通知与快速设置** | `notification-center.ts`（仅 Agent 路由通知） | 尚未接管 Windows 原生 Toast、SMTC 媒体、CoreAudio、蓝牙/Wi-Fi/亮度/U 盘弹出、剪贴板历史；`wpndatabase.db` 活体直连易遇 WAL/SHM 锁冲突 | `winrt-system` 按需惰性线程组：对 `wpndatabase.db` 执行 **`db + -wal + -shm` 三联快照拷贝**后以**运行期惰性加载的系统内置 `winsqlite3.dll`** 只读查询 + 本地掩码清除；剪贴板遵守密码管理器标准排除格式 |

---

## 三、目标总体架构、进程拓扑与 Rust 内部线程模型

### 3.1 总体进程与通信拓扑

```mermaid
flowchart TB
  subgraph Renderer["Electron Renderer (React 19 + Client Cordis)"]
    UI["9 类 BrowserWindow 视图\ndesktop / topbar / overlay / agent-home / explorer 等"]
    SANDBOX["Tier 1 iframe 与 Tier 2 WebContentsView 沙箱挂件"]
  end

  subgraph Main["Electron Main (Node.js + Host Cordis 微内核)"]
    PLUGINS["业务插件与策略层\nWM (BSP / Deck) · Switcher · Explorer · LLM / Agent / Router · RemoteBridge"]
    OSB["OSBridgeService (薄适配层 · 同步镜像 + 异步写队列)\n暴露既有 os.* / clipboard.* 与新增系统 RPC"]
    SHIM["sa-inproc-shim.node (N-API v8 · 5 组 API / 少于 400 行)\nWINDOWPOS 改写 / DwmThumbnail / DwmSetWindowAttribute / SetEvent / GetWindowRect"]
    TRANS["NativeCoreTransport (唯一重启权)\nWin32 NamedPipe / Mock / Fallback"]
    PLUGINS --> OSB
    OSB --> TRANS
    OSB --> SHIM
  end

  subgraph Native["sa-native-core.exe (Rust 常驻守护进程 · 7 线程隔离)"]
    PIPE["pipe-ipc (tokio current_thread + Overlapped)\n优先级分帧 / DACL / Token 握手 / 监听 electronPid"]
    HOOK["hook-input (高优 std::thread)\nWH_KEYBOARD_LL + WH_MOUSE_LL + KeyMachine"]
    WM["winevent-wm (std::thread)\nSetWinEventHook / 窗口枚举 / DeferWindowPos / 顶置带快照"]
    EXP["explorer-queue (独占串行 std::thread)\n隐形 AppBar 窗 / 任务栏透明保活 / follow_room / settle"]
    TRAY["tray-proxy (std::thread · 零共享锁)\nShell_TrayWnd + TaskbandHWND 代理消息泵"]
    IO["shell-io (线程池)\nAppsFolder / IExtractIconW / Everything / Windows 索引"]
    WINRT["winrt-system (按需惰性启停)\nwpndatabase 三联快照 / SMTC / CoreAudio / 蓝牙 / Wi-Fi / 剪贴板"]
    PIPE <--> HOOK
    PIPE <--> WM
    PIPE <--> EXP
    PIPE <--> TRAY
    PIPE <--> IO
    PIPE <--> WINRT
  end

  CTX["短命隔离子进程\nsa-native-core.exe --shell-context"]
  GUARD["脱树守卫进程 (只还原不重启)\nsa-native-core.exe --watch"]
  EXPLORER["explorer.exe / Win32 / DWM / WinRT"]

  UI <-->|"cordis:rpc / event"| PLUGINS
  SANDBOX <-->|"sandbox:rpc (权限拦截)"| PLUGINS
  TRANS <-->|"Named Pipe (stdin 传参 + 优先级分帧)"| PIPE
  PLUGINS -->|"FileExplorerService 按需派生"| CTX
  Native -. "中间跳板二次派生 (--guard)" .-> GUARD
  GUARD -. "进程结束/崩溃/树强杀兜底还原" .-> EXPLORER
  CTX <--> EXPLORER
  EXP <--> EXPLORER
  TRAY <--> EXPLORER
  WM <--> EXPLORER
  IO <--> EXPLORER
  WINRT <--> EXPLORER
```

### 3.2 三层职责硬边界

| 层级 | 承载内容 | 明确禁止放入该层的内容 |
| :--- | :--- | :--- |
| **Rust 原生守护进程 (`sa-native-core.exe`)** | 纯跨进程 Win32/COM/WinRT HAL：键鼠与 WinEvent 钩子、任务栏透明保活与脱树还原、隐形窗 AppBar 托管、WorkerW 桌面挂载、代理托盘、窗口枚举/批量移动/顶置带扫描、AppsFolder/图标、Everything/索引搜索、三联快照 `wpndatabase.db`、SMTC/音频/蓝牙/Wi-Fi/亮度/DPAPI 剪贴板/OCR | 业务配置叠加、插件生命周期、Cordis 服务编排、窗口布局策略决策、LLM/Agent/远程协议、UI 渲染、**第三方 `IContextMenu` Shell 扩展加载**、针对 Electron 自身窗口的 `DwmRegisterThumbnail` / `WINDOWPOS*` 改写 |
| **极薄同进程垫片 (`sa-inproc-shim.node`)** | 仅 5 组必须/宜同进程的同步 Win32 调用：① `clampWindowPosToBottom`（含 `findDesktopFloorHwnd` / `isHwndAtSafeDesktopBottom` / `resolveSafeDesktopBottomInsertAfter` 三段 Z 序遍历与原地 `WINDOWPOS*` 改写）；② `DwmRegisterThumbnail*`（目标为 Electron `#parked-window`）；③ 自身窗口 `DwmSetWindowAttribute`（`applyWin11RoundedCardChrome`、`disableDwmTransitions`）；④ `signalLauncherReady`（`CreateEventW/SetEvent`）；⑤ `getPhysicalWindowRect`（`GetWindowRect`，混合 DPI 下比 `screen.dipToScreenRect` 更精准）。主进程 CJS Bundle 须经 `createRequire(__filename)` + `resolveUnpackedPath` 动态加载，缺失时安全降级返回 `null`/`false` 并告警 | 任何轮询线程、全局钩子、托盘代理、文件/网络 I/O 或业务状态 |
| **短命隔离子进程 (`--shell-context`)** | 文件浏览器 `IContextMenu2/3` 右键菜单、属性对话框、系统文件剪贴板 `CF_HDROP`，用完退出自动回收全部第三方扩展 DLL | 常驻驻留、管道长连接、任务栏/钩子状态 |
| **Host Cordis (`packages/host-kernel` + `builtin-plugins/host`)** | `@deepseek-ai/cordis` 服务装配与热重启、配置叠加与原子写盘、Tier 1/2 沙箱与权限审批、`WindowLayoutManager` / `WindowSwitcherController` / `ExternalEdgeDrawerController`、本地同步状态镜像、`NativeCoreTransport` 唯一重启权、`NotificationCenterService` 融合、`RemoteBridgeService` 白名单 ACL | 新的 `koffi` 同步 Win32 绑定（Phase B 后彻底移除）、直接解析系统内部二进制结构 |
| **Client Shell (`packages/client-shell` + `builtin-plugins/client`)** | React 19 UI、9 类窗口角色按需懒加载、扁平化 `--desk-*` 主题消费、`window.deskHost` RPC 调用、托盘图标矩形上报（供 `Shell_NotifyIconGetRect` 使用） | 直接访问系统路径/原生句柄/未脱敏平台 API |

### 3.3 `sa-native-core.exe` 内部 7 线程与异步运行时选型

- **异步运行时约束**：Node 侧 `net.connect` 对 Named Pipe 使用 overlapped I/O，Rust 侧 `pipe-ipc` **必须启用 `FILE_FLAG_OVERLAPPED`** 才能实现真正全双工不互锁。因此**仅在 `sa-daemon` 引入最小化 `tokio`**（`default-features = false, features = ["rt", "net", "io-util", "sync", "time"]`），以单线程 `current_thread` runtime 专司 `pipe-ipc`；其余 6 个 Win32/COM/WinRT 线程一律保持原生 `std::thread` + `GetMessageW`（避免全套 Tokio 膨胀体积与跨线程 Send/STA 冲突）。

1. **`pipe-ipc`（`tokio` `current_thread`）**：管理 Named Pipe 服务端（Overlapped I/O）、三级优先级发送调度队列、心跳、`electronPid` 进程句柄监听（Electron 退出则立即触发自还原并退出）与 `session.sync` 快照推送。
2. **`hook-input`（高优先级 `std::thread`）**：运行 `WH_KEYBOARD_LL`、`WH_MOUSE_LL` 与纯状态机 `KeyMachine`（无堆分配热路径），通过有界通道投递事件至 `pipe-ipc` High 优先级队列；**严禁文件 I/O、注册表查询或跨进程同步 `SendMessage`**。
3. **`winevent-wm`（`std::thread`）**：监听 `SetWinEventHook`（`OUTOFCONTEXT | SKIPOWNPROCESS`），维护窗口列表、前台句柄、全屏覆盖与顶置带（`scanTopmostBand`）增量变更并推送至宿主同步镜像；执行批量 `BeginDeferWindowPos/DeferWindowPos/EndDeferWindowPos`、外部窗 Z 序定位与 WorkerW 桌面挂载。
4. **`explorer-queue`（独占串行 `std::thread`）**：承接所有对 Explorer 同步等待的调用（`SHAppBarMessage`、`ABM_SETSTATE`、任务栏透明化/还原、`follow_room`、`settle`），并托管**每屏独立隐藏 AppBar 回调顶层窗**（非 `HWND_MESSAGE`，须通过 `MsgWaitForMultipleObjects` + `PeekMessageW` 消息泵同时消费队列与窗口消息，见 §6.2）。Explorer 假死时仅阻塞该队列。
5. **`tray-proxy`（`std::thread`，零共享锁）**：独立消息泵承载置顶自建 `Shell_TrayWnd` 与 `TaskbandHWND` 代理窗口；**与 `explorer-queue` 严禁共享任何 `Mutex`/`RwLock` 或同步通道**，仅读取无锁 `AtomicBool`/`AtomicIsize` 缓存，彻底规避 `SHAppBarMessage` 自回环死锁。
6. **`shell-io`（工作线程池）**：负责 `FOLDERID_AppsFolder`、`IExtractIconW`/`SHDefExtractIconW`、MSIX 无底板图标、Everything IPC 与 WinRT `StorageFolder` 索引查询，以及带超时的逻辑驱动器与磁盘空间探测（`listLogicalDrives`）。**不含 `IContextMenu2/3`（已剥离为短命 `--shell-context` 子进程）。**
7. **`winrt-system`（按需惰性启停线程组）**：仅当宿主存在活跃订阅时启动对应子线程（`wpndatabase.db` 三联快照监听、SMTC、CoreAudio、蓝牙电池/Wi-Fi/VPN/驱动器弹出、DDC 亮度、剪贴板监听与 OCR），**无订阅时线程退出、零轮询、零唤醒**。

---

## 四、Rust Workspace 目录布局与构建集成

Rust Workspace 置于仓库根目录 `native/`，刻意避开 [`pnpm-workspace.yaml`](../pnpm-workspace.yaml) 中的 `packages/*` glob，防止 Node/pnpm 工具链误扫描。

```text
superagent/
├── native/                              # 新增 Rust Workspace（独立于 pnpm packages/*）
│   ├── Cargo.toml                       # 统一依赖版本与 profile（锁定 windows crate 版本）
│   ├── Cargo.lock
│   ├── deny.toml                        # cargo-deny 许可证门禁（严拒 GPL/LGPL/AGPL/MPL）
│   └── crates/
│       ├── sa-core/                     # 零 Win32 依赖纯逻辑（100% 跨平台 cargo test）
│       │   └── src/
│       │       ├── key_machine.rs       # 键盘/修饰键/Win 单击/Alt+Tab/deaf 状态机
│       │       ├── layout_room.rs       # 工作区变化 follow_room 最大化窗口补位算法
│       │       ├── tray_state.rs        # NOTIFYICONDATA 解析、pin_key、闪烁交替检测
│       │       ├── notify_xml.rs        # wpndatabase.db Toast XML 解析与激活参数提取
│       │       ├── clipboard_filter.rs  # 密码管理器排除标记判定与密钥正则二道防线
│       │       └── search_score.rs      # Everything 查询转义/黑名单过滤/UTF-16 校验
│       ├── sa-protocol/                 # 跨进程二进制帧编解码与强类型契约
│       │   └── src/
│       │       ├── frame.rs             # 分帧编解码 + 优先级标签 + BinaryBlob 分片元数据
│       │       ├── messages.rs          # Req / Res / Event / BinaryBlob 枚举（ts-rs 导出）
│       │       └── auth.rs              # stdin 引导配置 + 32B 随机 token 常量时间握手
│       ├── sa-win32/                    # 净室 Win32 / COM / WinRT 封装
│       │   └── src/
│       │       ├── taskbar.rs           # 透明穿透保活、.taskbar-takeover.json v2、隐形窗 AppBar
│       │       ├── guard.rs             # 脱树 --watch 守卫（只还原不重启，10 分钟重试）
│       │       ├── tray.rs              # Shell_TrayWnd / TaskbandHWND 代理与 SHAllocShared
│       │       ├── keys.rs              # WH_KEYBOARD_LL / WH_MOUSE_LL / deaf / SC_TASKLIST
│       │       ├── indicator.rs         # GetWindowBand(18) 音量/亮度 OSD 透明化接管
│       │       ├── wins.rs              # 全屏 UWP 补扫、Profile 读取、跨 DPI 双次 SetWindowPos、顶置带
│       │       ├── workerw.rs           # WorkerW 桌面挂载/卸载与 Z 序维护
│       │       ├── apps.rs              # FOLDERID_AppsFolder / 桌面 / Steam / 卸载项关联
│       │       ├── icons.rs             # IExtractIconW / SHDefExtractIconW / MSIX unplated
│       │       ├── files.rs             # Everything QUERY2W + WinRT StorageFolder 索引查询
│       │       ├── drives.rs            # 逻辑盘枚举与网络盘超时保护
│       │       ├── shell_context.rs     # --shell-context 短命进程：IContextMenu2/3 / 属性 / CF_HDROP
│       │       ├── notify.rs            # wpndatabase 三联快照 + 惰性加载 winsqlite3.dll + 激活回调
│       │       ├── audio_media.rs       # CoreAudio 单应用混音 + SMTC 媒体控制
│       │       ├── quick_settings.rs    # Wi-Fi / 蓝牙电量 / 电源 / DDC 亮度 / U 盘弹出
│       │       └── clipboard.rs         # 排除格式校验 + DPAPI 加密历史 + Windows.Media.Ocr
│       ├── sa-inproc-shim/              # 极薄 Node-API v8 同进程垫片（5 组 API / < 400 行 Rust）
│       │   └── src/lib.rs               # WINDOWPOS(+Z 序) / DwmThumbnail* / DwmSetWindowAttribute / SetEvent / GetWindowRect
│       └── sa-daemon/                   # 单一可执行产物：out/native/sa-native-core.exe
│           └── src/
│               ├── main.rs              # CLI: --serve / --shell-context / --guard / --watch / --restore / --version
│               ├── server.rs            # Overlapped Named Pipe、DACL、stdin 配置读取与三级调度
│               └── runtime.rs           # 7 线程生命周期、electronPid 监视与崩溃兜底还原
├── packages/host-kernel/native/
│   └── win-launcher.c                   # Phase A–C 保持不变（继续产出 sa-win-launcher.exe）
├── out/native/                          # 沿用既有产物目录，兼容 asar-path.ts 与 package-release.mjs
│   ├── sa-native-core.exe               # 统一 Rust 守护进程 + --shell-context / --watch 入口
│   ├── sa-inproc-shim.node              # Phase B 产出的极薄 N-API v8 同进程垫片
│   └── sa-win-launcher.exe              # 现有启动包装器
└── scripts/
    └── build-native-core.mjs            # Rust 构建脚本（显式隔离 MSYS2 / 锁定 MSVC linker）
```

### 关键工程约束

1. **锁定 `windows` crate 版本**（如 `=0.62.x`），禁止随意跨大版本升级；`sa-inproc-shim` 基于 N-API v8 稳定 ABI，升级 Electron 无需重编。
2. **分离 Release Profile（保护进程内 Electron 主进程）**：Rust/Cargo 的 `panic` 策略仅支持在顶层 `[profile.<name>]` 设置，不支持按 crate 覆写；若直接在 `[profile.release]` 设 `panic = "abort"`，被 Electron 加载的 `sa-inproc-shim.node`（`cdylib`）也会继承 abort，任意意外 panic 将直接无回收强杀整个 Electron 主进程。因此强制分离两个 profile：
   - `[profile.release]` **保留 `panic = "unwind"`**（专供 `sa-inproc-shim` 构建，所有 N-API 导出入口须包一层 `std::panic::catch_unwind` 转为 JS 异常）；
   - 新增 `[profile.release-daemon]`（`inherits = "release"`、`lto = "fat"`、`codegen-units = 1`、`opt-level = "z"`、`strip = true`、`panic = "abort"`）专供 `sa-daemon`（`cargo build --profile release-daemon -p sa-daemon`）构建，并注册 `SetUnhandledExceptionFilter` 在异常终止前尽力归还任务栏（最终由 `--watch` 守卫兜底）。
3. **打包路径兼容与 CJS 动态加载**：产物继续输出至 `out/native/`，完整复用现有 [`asar-path.ts`](../packages/host-kernel/src/services/asar-path.ts) 与 [`package-release.mjs`](../scripts/package-release.mjs) 解包机制。主进程 CJS Bundle（`out/main/bootstrap.js`）须通过 `createRequire(__filename)` + `resolveUnpackedPath` 动态加载 `out/native/sa-inproc-shim.node`，避免 `electron-vite` 静态打包错误；若垫片缺失或加载失败（如测试、非 Windows 或跳过编译），安全降级为无副作用回退（返回 `null`/`false` 并记录一次告警，不崩溃主进程）。
4. **类型单源同步**：`sa-protocol` 通过 `ts-rs` 导出 `packages/shared/src/native-protocol.ts`（仅允许 Main/Node 侧引用，**严禁**导入 `packages/shared/src/client.ts`）。
5. **零额外 SQLite 依赖与零启动硬依赖**：通知数据库读取通过 **`LoadLibraryExW(w!("winsqlite3.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32)` + `GetProcAddress` 运行期惰性加载**系统内置 `winsqlite3.dll`，既不引入 `rusqlite` / `libsqlite3-sys` 静态 C 库体积膨胀，也不在 PE 导入表中产生启动期硬依赖（极端精简版 Windows 缺失该 DLL 时不影响 `sa-native-core.exe` 启动，仅降级为路由通知-only）。

---

## 五、跨进程通信协议、同步镜像与 Cordis 宿主适配层

### 5.1 管道防抢占、两级互斥锁与参数保密

- **严禁通过命令行参数暴露管道名与鉴权 token**：Electron Main 派生 `sa-native-core.exe --serve` 后，通过一次性 **`stdin`** 写入单行 JSON `{ protocolVersion, pipeName, token, electronPid, userdataDir }` 并立即关闭 `stdin`；守护进程仅在读取完 stdin 引导配置后创建管道。
- **管道创建与防抢占**：
  - 管道路径：`\\.\pipe\superagent-native-<hostId>-<nonce>`（`<hostId>` 取 `userData` 路径哈希，`<nonce>` 为 16 字节随机 hex）；
  - 服务端创建强制使用 `FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED` + **仅允许当前用户 SID 读写** 的 Security Descriptor DACL + `PIPE_REJECT_REMOTE_CLIENTS`；若 `CreateNamedPipeW` 返回 `ERROR_ACCESS_DENIED` 或首例检查失败（疑似抢占），立即报错退出；
  - 首个连接必须在 `3000ms` 内完成 `hello { protocolVersion, token, pid }` 常量时间校验（同时核对对端 PID 等于 `electronPid`），否则立即断开。
- **两级互斥锁（防多开互踩外壳状态）**：
  1. **实例/管道锁**：`Local\SuperagentNativeCore-<hostId>`，允许不同 `userData` 目录的调试/测试实例并存；
  2. **外壳接管单例锁**：Windows 登录会话级 `Local\SuperagentShellTakeoverSession`。若第二实例未能取得外壳接管锁，**自动降级为只读不接管模式**（不修改任务栏、不启动 `tray-proxy`、不写 `.taskbar-takeover.json`），防止后启动者读取到首实例修改后的 `ABS_AUTOHIDE` 导致永久丢失原始状态。

### 5.2 优先级分帧与消除队头阻塞（HOL Blocking）

所有消息统一采用小端序定长头：

```text
+-------------------+------------------+------------------+------------------+---------------------+
| payload_len (u32) | frame_type (u8)  | priority (u8)    | req_id (u32)     | payload (bytes)     |
+-------------------+------------------+------------------+------------------+---------------------+
```

| `frame_type` | 值 | 用途 | 大小上限与分片语义 |
| :--- | :---: | :--- | :--- |
| `Req` | `1` | Host → Daemon 请求 | **`<= 1 MiB`**（UTF-8 JSON） |
| `ResOk` | `2` | Daemon → Host 成功响应 | **`<= 1 MiB`**（UTF-8 JSON；关联大资产时携带 `blobId` 或临时路径） |
| `ResErr` | `3` | Daemon → Host 错误 `{ code, message, retryable }` | `<= 64 KiB` |
| `Event` | `4` | Daemon → Host 异步推送（`req_id = 0`） | **`<= 1 MiB`** |
| `BinaryChunk` | `5` | 图标 BGRA/PNG、托盘图标、封面直传 | **每片 `<= 64 KiB`**，头内含 `{ reqId, blobId, seq, isFinal, totalBytes, mime }`；`0..N` 片流式收齐后回调 `onBinaryBlob` |
| `Ping` / `Pong` | `6` / `7` | 双向活性探测（2s 间隔，3 次超时判定异常） | 8 字节时间戳 |

- **三级发送优先级调度（彻底消除大资产阻塞按键）**：
  - **P0 High（可抢占插队）**：`hook-input` 键鼠事件、`panic.restore`、`lifecycle.shutdown`、`Ping/Pong`；
  - **P1 Normal**：常规 `Req` / `ResOk` / `ResErr`、WinEvent 窗口与顶置带镜像更新；
  - **P2 Low**：`BinaryChunk`（按 64 KiB 切片在帧边界让出发送权给 P0/P1）。
- **大图片/截图通道（`> 2 MiB`）**：严禁直接塞入主 Named Pipe；统一写入受当前用户 ACL 保护的临时缓存文件（或共享内存节区）并经 `ResOk` 仅传递引用路径 + 令牌（复用 `sa-preview://` 思路），消费后自动回收。

### 5.3 热重启续接（兼容 `shell.rebootHost`）

1. `NativeCoreTransport` 实例挂在 `HostRuntimeDeps` 级（位于 Cordis 上下文之外），`shell.rebootHost` 期间 **`sa-native-core.exe` 持续存活，键鼠钩子、代理托盘、AppBar 与任务栏透明穿透态零闪烁、零中断**。
2. 新建的 `OSBridgeService` 重新附着到同一条管道并发送 `session.sync`，一次性拉取全量状态快照：`{ snapshotEpoch, taskbarState, registeredAppBars, trayIcons, trayBadges, trayProgress, windowsSnapshot, foregroundHwnd, topmostBandSnapshot, workAreas, hookConfig, heldOverlayArms }`。
3. 所有 `ctx.gateway.expose()` 与总线订阅依然严格随 Cordis fiber 自动注销重注册。

### 5.4 同步状态镜像、异步写入队列与退出同步握手

为解决现有 40+ 同步内部调用（[`window-layout-manager.ts`](../packages/host-kernel/src/services/window-layout-manager.ts)、[`window-switcher.ts`](../packages/host-kernel/src/services/window-switcher.ts)、[`external-edge-drawer-controller.ts`](../packages/host-kernel/src/services/external-edge-drawer-controller.ts) 每 400ms 扫描、[`bootstrap.ts`](../packages/host-kernel/src/bootstrap.ts) 退出清理）向异步管道迁移的断层，采用三段式模型：

1. **本地只读镜像（Sync Read Snapshot）**：
   - `OSBridgeService` 维护由 `winevent-wm` / `explorer-queue` / `tray-proxy` 事件实时增量更新的进程内只读镜像（带单调 `snapshotEpoch`），包括：`windowsSnapshot`、`foregroundHwnd`、`workAreasByMonitor`、`fullscreenByDisplay`、`topmostBandSnapshot`、`taskbarSnapshot`；
   - 启动/热重启完成 `session.sync` 预热后，所有高频只读接口维持 **O(1) 同步读**，避免在 `Alt+Tab` 秒放竞态或 400ms 轮询中引入额外异步往返；
   - 自身 `BrowserWindow` 的 `getPhysicalWindowRect` 直接经 `sa-inproc-shim`（`GetWindowRect`，混合 DPI 下比 `screen.dipToScreenRect` 更精准）同步读取；垫片未就绪时回退 `screen.dipToScreenRect`。
2. **有序异步写入队列与 `layoutEpoch` 防回弹**：
   - 高频布局/Z 序写操作（`applyWindowRectsBatch`、`applyWindowStackBatch`、`placeExternalWindowAfter`、`nudgeOverlappingWindowsBelow`、`setWindowNoActivate`）通过有序 FIFO 异步队列发往 `sa-native-core`，每批附带单调递增 `layoutEpoch`；Rust 侧对同类写操作若发现队头已存在更新的 `layoutEpoch` 则直接合并/丢弃陈旧批次，消除并发拖拽或连续切模式引起的窗口回弹；
   - 低频或强一致性操作（`applyTaskbarMode`、`registerTopAppBar`、`scanApplications`、`getAppIcons`、`searchFiles`、`listLogicalDrives`、`invokeTrayItem`、`attachToDesktop`/`detachFromDesktop`）显式走 `async` 请求-响应。
3. **退出与逃生握手（改造 `bootstrap.ts:5262-5276`）**：
   - **正常退出**：`before-quit` 首次触发时调用 `event.preventDefault()`，执行带 **`1500ms` 硬超时** 的 `performFullShutdownCleanupAsync()`（等待 `transport.shutdown()` 发送 `lifecycle.shutdown` 并收到 daemon 归还确认），完成后置 `shutdownCompleted = true` 再调 `app.exit(0)`；
   - **硬件逃生舱**：`Ctrl+Alt+Shift+Esc` 发送 P0 抢占帧 `panic.restore`（超时 `500ms`），同步解除钩子与通知恢复；
   - **信号终止 / 强杀（`SIGINT` / `SIGTERM` / `SIGBREAK` / `taskkill /F /T`）**：绝不依赖异步管道送达，由 `sa-native-core.exe` 监听 `electronPid` 立即自还原，以及脱树 `--watch` 守卫作为最终双保险。

### 5.5 全量 `OSBridgeService` 契约与权限迁移矩阵

现有渲染器与插件依赖的全部 `os.*` / `clipboard.*` RPC 及 `os:*` 事件保持 **100% 名称与语义不变**：

| 接口 / 方法 / 事件 | 现状位置 | 目标载体 | 调用形态 | 沙箱 / 远程 ACL 策略 |
| :--- | :--- | :--- | :--- | :--- |
| `os.scanApps` / `os.getAppIcons` / `os.searchFiles` | `os-bridge.ts` | `sa-native-core` `shell-io` | `async` + `BinaryChunk` | 维持既有 `METHOD_PERMISSION_MAP`；远程默认禁止 |
| `listLogicalDrives`（含 `statfsWithTimeout`） | `os-bridge.ts:5360` | `sa-native-core` `shell-io` (`drives.rs`) | `async`（网络盘带独立超时） | 供 `FileExplorerService` 内部调用 |
| `listOpenWindowsFast` / `getForegroundHwnd` / `isWindowMaximized` | `os-bridge.ts:4124,4321,4642` | **本地同步镜像**（源：`winevent-wm`） | **O(1) 同步** | 仅宿主内部 |
| `scanTopmostBand` / `isDisplayCoveredByFullscreenWindow` / `getSystemWorkAreaPx` | `os-bridge.ts:3841,3730` | **本地同步镜像**（源：`winevent-wm` / `explorer-queue`） | **O(1) 同步** | 仅宿主内部 |
| `getPhysicalWindowRect` | `os-bridge.ts:1804` | **`sa-inproc-shim.node`（`GetWindowRect`，第 5 组）**，缺失时回退 `screen.dipToScreenRect` | **同步** | 仅宿主内部 |
| `applyWindowRectsBatch` / `applyWindowStackBatch` / `placeExternalWindowAfter` / `nudgeOverlappingWindowsBelow` / `setWindowNoActivate` | `os-bridge.ts:3172,3288,3949,2817,3004` | `sa-native-core` `winevent-wm` | FIFO 异步队列（`layoutEpoch`） | 仅宿主内部（`os.moveWindow` 等受既有权限约束） |
| `os.listWindows` / `os.listWindowsEnriched` / `os.focusWindow` / `os.closeWindow` / `os.moveWindow` | `os-bridge.ts` | `winevent-wm`（读可走镜像，写异步） | 同上 / `async` | `desktop.control` 远程默认关闭 |
| `clampWindowPosToBottom` / `applyWin11RoundedCardChrome` / `disableDwmTransitions` / `registerDwmThumbnail*` / `signalLauncherReady` | `os-bridge.ts:2991,3501,3490,3517,792` | **`sa-inproc-shim.node`（同进程）** | **同步** | 仅宿主内部 |
| `os.attachDesktop` / `os.detachDesktop` / `os.getDesktopAttachStatus` | `os-bridge.ts:1395,1516` | `sa-native-core` `workerw.rs` | `async` / 镜像读 | 仅宿主内部 |
| `os.getTaskbarStatus` / `isPrimaryTaskbarEffectivelyVisible` / `getTaskbarVisibilityDetail` / `os.setTaskbarMode` / `os.toggleTaskbarMode` | `os-bridge.ts` + `bootstrap.ts` | `explorer-queue` + 本地镜像 | 读同步 / 写 `async` | 仅宿主内部 |
| `registerTopAppBar` / `unregisterAllTopAppBars` / `WM_USER_APPBAR` 回调 | `os-bridge.ts` + `bootstrap.ts:1065` | `explorer-queue` 隐形窗托管并转 Event | 写 `async` / Event 回调 | 仅宿主内部 |
| `os.listTrayItems` / `os.invokeTrayItem` / `os.openTrayItemContextMenu` / `os.toggleTrayOverflow` | `tray-bridge.c` + `system-tray-matcher.ts` | Phase C 切至 `tray-proxy`（系统区过渡期保留轻兼容） | `async`（菜单/图标态镜像加速） | 仅宿主内部 |
| `os.getAltTabHookStatus` / `os.setAltTabHookEnabled` / `os.setWinDTakeoverEnabled` / `os.getShowDesktopState` | `key-hook.c` + `os-bridge.ts` | `hook-input` / `winevent-wm` | 读镜像 / 写 `async` | 仅宿主内部 |
| `explorer.setFileClipboard` / `explorer.getFileClipboard` / `explorer.showProperties` / 原生右键菜单 | [`plugin-file-explorer/host.ts`](../packages/builtin-plugins/src/plugin-file-explorer/host.ts) | **短命隔离 `--shell-context` 子进程** | `async`（按需派生即退） | 仅文件浏览器宿主 |
| `os.launchApp` / `os.openExternal` / `os.openPath` / `clipboard.readText` / `clipboard.writeText` | `os-bridge.ts` | 保持接口不变，按需下沉 `shell-io` / `clipboard` | 维持现有 | 维持既有策略 |
| `os:taskbar-status` / `os:show-desktop-changed` / `os:alt-tab-status` | `gateway.broadcast` | 原样广播（由 Rust `Event` 触发） | Event | 随订阅过滤 |
| *（Phase D 新增）* `sysNotify.*` | 无 | 融合进 `NotificationCenterService`（`source: 'router' \| 'windows'`） | `async` + Event | 默认不透传给 `RemoteBridgeService` |
| *（Phase D 新增）* `media.*` / `audio.*` / `quickSettings.*` / `clipboardHistory.*` | 无 | 按需订阅 `winrt-system` | `async` + Event | 须同步更新 **4 处权限声明**（见 §8.2），默认关闭 |

### 5.6 测试与跨平台 `NativeCoreTransport` 抽象

```ts
export interface NativeCoreTransport {
  readonly backend: 'rust-pipe' | 'mock' | 'fallback'
  connect(): Promise<void>
  request<TRes = unknown>(method: string, params?: unknown, opts?: { timeoutMs?: number; priority?: 'high' | 'normal' }): Promise<TRes>
  fire(method: string, params?: unknown, opts?: { layoutEpoch?: number }): void // 有序 FIFO 写队列
  onEvent(handler: (event: string, payload: unknown) => void): () => void
  onBinaryBlob(handler: (meta: { reqId: number; blobId: string; totalBytes: number; mime: string }, data: Buffer) => void): () => void
  isConnected(): boolean
  detach(): Promise<void>   // shell.rebootHost 时仅解绑监听，保持 daemon 存活
  shutdown(): Promise<void> // 正常退出时发 lifecycle.shutdown 并限时等待确认
}
```

- **Windows 运行时**：`NamedPipeTransport`（**唯一重启权归属者**，支持 `SUPERAGENT_NATIVE_BACKEND=rust|legacy` 灰度开关）。
- **Vitest / `disableWin32Mutations`**：`MockNativeTransport`，默认拦截一切 OS 变更并可注入合成镜像事件。
- **macOS / Linux**：`FallbackNativeTransport`，保留 Electron `shell` / `clipboard` / `/Applications` 扫描回退行为。

---

## 六、七大 Windows 外壳深度接管专项规格（净室工程细节）

### 6.1 任务栏透明穿透保活、脱树还原与工作区贴合

1. **统一状态账本 `userdata/.taskbar-takeover.json`（保留现有前导点）**：
   - 修改任务栏前，先以临时文件 + `rename` 原子写入 `userdata/.taskbar-takeover.json`，字段为 `{ schemaVersion: 2, prevAutoHideState, autoHideChangedByUs, taskbarHiddenByUs, modifiedWindows, pid, ts }`；
   - 读取器**向下兼容现有无 `schemaVersion` 的 v1 账本**，确保 `rust|legacy` 灰度切换期间绝不出现双账本分裂；文件存在即代表恢复责任归属 `superagent`。
2. **透明且鼠标穿透的保活隐藏流程**：
   - 通过 `enum_explorer_taskbars()`（枚举 `Shell_TrayWnd`/`Shell_SecondaryTrayWnd` 且严格校验 `pid != currentPid && exe == explorer.exe`，**严禁 `FindWindowW`**）定位真实任务栏；
   - 先发 `ShowWindowAsync(SW_HIDE)` 瞬隐；
   - 写入窗口属性 `Superagent.TaskbarClear` 位掩码（`bit0 = 1` 哨兵、`bit1 = origLayered`、`bit2 = origTransparent`），**同时记录原始 `WS_EX_LAYERED` 与 `WS_EX_TRANSPARENT` 位**；
   - 同时叠加 `WS_EX_LAYERED | WS_EX_TRANSPARENT`、补发 `SetWindowPos(..., SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED)`（确保 Win11 Explorer XAML Island 区域彻底穿透不吞点击与悬停），并设 `SetLayeredWindowAttributes(hwnd, 0, 0, LWA_ALPHA)`；
   - 重新 `ShowWindowAsync(SW_SHOWNA)` 保持任务栏逻辑存在，避免影响键盘布局切换与部分 IME；
   - 仅当原 `ABS_AUTOHIDE` 关闭时调用 `ABM_SETSTATE(ABS_AUTOHIDE)` 并记录 `autoHideChangedByUs = true`。
3. **有效可见性定义与 Liveness 探针升级**：
   - 透明保活后 `IsWindowVisible(hwnd)` 恒返回 `true`，必须同步升级 [`bootstrap.ts:5144-5178`](../packages/host-kernel/src/bootstrap.ts) 的 `SUPERAGENT_LIVENESS_TEST` 与 `isPrimaryTaskbarVisible()` 语义：
   - 新增 `getTaskbarVisibilityDetail(): { hwndVisible: boolean; alpha: number | null; clickThrough: boolean; effectivelyVisible: boolean }`，判定规则为：`effectivelyVisible = hwndVisible && !(alpha === 0 && clickThrough)`；Liveness 测试在沉浸态校验 `effectivelyVisible === false && alpha === 0 && clickThrough === true`，在恢复态校验 `effectivelyVisible === true` 且原始样式位精确还原。
4. **脱树守卫 `--watch`（铁律：只还原，永不重启）**：
   - `sa-native-core.exe` 启动时经 `--guard <daemonPid> <electronPid>` 中间跳板以 `CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS` 派生 `--watch <daemonPid> <electronPid>` 后跳板立即退出，彻底脱离进程树；
   - `--watch` 通过 `SetProcessWorkingSetSize(-1, -1)` 压缩常驻内存（`< 2 MB`），同时阻塞等待 `daemonPid` 句柄；
   - 一旦 `daemonPid` 结束且无接管新实例持锁，**仅执行兜底还原并退出**：按位还原任务栏 `WS_EX_LAYERED` / `WS_EX_TRANSPARENT` 与 `alpha=255` + `SWP_FRAMECHANGED`、清除 `Superagent.TaskbarClear`、按需还原 `ABM_SETSTATE`、释放已登记 AppBar、恢复 `TaskbandHWND` 与 OSD 指示器、执行 `settle()`（防自动隐藏卡滞）与 `Rooms::follow`（把贴合旧 `rcWork` 的最大化非全屏窗口补位贴合新工作区）；
   - 若 Explorer 正处于重启空窗，按 2s 间隔重试还原最长 **10 分钟（300 次）**。
   - **唯一重启权在 Electron 侧 `NativeCoreTransport`**：仅当 Electron 仍存活且 daemon 异常退出时，由 `NativeCoreTransport` 执行熔断统计（运行 `< 60s` 闪崩不重启；1 小时内连崩 `>= 3` 次熔断并放弃外壳接管、提示用户），未熔断则生成**全新 `<nonce>` 与 32B `token`** 经 stdin 重拉新 daemon。
5. **Explorer 重启自愈与逃生舱**：监听 `TaskbarCreated`，重隐新生成的任务栏（仅 `state & ABS_AUTOHIDE == 0` 时重发 `ABM_SETSTATE` 防副屏闪回）；`Ctrl+Alt+Shift+Esc` 发送 P0 帧 `panic.restore` 立即触发归还与钩子暂停。

### 6.2 `Shell_TrayWnd` 协议级托盘代理、防死锁与 Win11 24H2 过渡策略

1. **严禁自回环死锁（P0 硬约束）**：
   - `SHAppBarMessage` 内部向最顶层 `Shell_TrayWnd` 发送同步 `SendMessage(WM_COPYDATA, dwData=0)`。当 `tray-proxy` 线程创建顶置 `Shell_TrayWnd` 后，本进程 `explorer-queue` 线程若调用 `SHAppBarMessage` 会命中自身 `tray-proxy`！
   - **双重防死锁保证**：① 全代码库禁用 `FindWindowW("Shell_TrayWnd", NULL)`，统一走 `enum_explorer_taskbars()`；② `tray-proxy` 与 `explorer-queue` **零共享锁、零同步等待通道**，`tray-proxy` 仅读无锁 `AtomicBool`/`AtomicIsize` 缓存，收到 `dwData=0` 直接用 `SendMessageTimeoutW(..., 1500)` 重封送透传至真实 Explorer 句柄（必要时 `explorer-queue` 自身直接向真实 Explorer 句柄发重封送 `WM_COPYDATA` 绕开代理）。
2. **隐藏 AppBar 顶层窗托管 `WM_USER_APPBAR`（两条 Win32 实操红线）**：
   - `ABM_NEW` / `ABM_SETPOS` / `ABM_REMOVE` 改由 `explorer-queue` 按屏创建的隐藏原生窗口作为 `APPBARDATA.hWnd`，接收 `ABN_FULLSCREENAPP` / `ABN_POSCHANGED` 后以管道 `Event` 通知 `bootstrap.ts` 的 `topbarFullscreenController.handleAppBarMessage()`，解耦跨进程消息投递脆弱性。
   - **红线 1（严禁使用 `HWND_MESSAGE`）**：`SHAppBarMessage(ABM_NEW)` 要求真实顶层窗口，必须创建**不带 `WS_VISIBLE` 的 `WS_POPUP | WS_EX_TOOLWINDOW` 顶层窗**；若误传 `HWND_MESSAGE`，注册或 `ABN_FULLSCREENAPP` / `ABN_POSCHANGED` 回调会静默失效。
   - **红线 2（必须 `MsgWaitForMultipleObjects` 消息泵）**：`explorer-queue` 既消费任务队列又拥有该顶层隐藏窗，**严禁使用纯阻塞 `mpsc::recv()`**；必须通过 `Event` 唤醒句柄 + `MsgWaitForMultipleObjects(..., QS_ALLINPUT)` 配合 `PeekMessageW(..., PM_REMOVE)` / `DispatchMessageW` 同步泵取窗口消息与任务队列，防止收不到 `ABN_FULLSCREENAPP` 或与 Explorer 投递的同步消息互锁。
3. **代理窗口与 `WM_COPYDATA` 三路分发**（基于公开协议与 Apache-2.0 ManagedShell 规范净室实现）：
   - 放行 `ChangeWindowMessageFilterEx(WM_COPYDATA, WM_USER..WM_USER+1024)` 兼容提权程序；
   - **`dwData = 1`（`NOTIFYICONDATA`）**：全边界校验解析（零 panic），支持 `ADD / MODIFY / DELETE / SETVERSION`（v3/v4）、GUID/HWND 建键、稳定 `pin_key`、空帧交替闪烁检测（2.5s 内 `>= 2` 次）、无 `hwnd` 增量更新保留旧句柄、`MODIFY` 接管（adopt）及原样透传 Explorer；
   - **过滤自身 Electron 托盘自环**：按 `owner_pid == electronPid` 将 [`createTray()`](../packages/host-kernel/src/bootstrap.ts) 注册的自身图标标记 `isSelf: true`（走 `popUpOwnTrayMenu()` 独立入口，不经代理回环点击）；
   - **`dwData = 3`（`Shell_NotifyIconGetRect`）**：返回 `#topbar` / `#tray-popup` 上报的真实图标物理屏幕矩形，修复菜单坐标漂移；
   - **`dwData = 0`（AppBar 重封送）**：经 `shlwapi.dll` `SHAllocShared`/`SHLockShared`/`SHUnlockShared`/`SHFreeShared` 将 `APPBARDATA` 重封送给 Explorer 并回写矩形；隐藏态下对 `ABM_GETAUTOHIDEBAR(EX)` 若命中 Explorer 自身任务栏句柄则返回 `0`（防 Windows Terminal 底部留白）。
4. **`TaskbandHWND` 代理（`ITaskbarList3` 徽标与进度）**：自建 `SuperagentTasks` 窗口，在 `Superagent.RealTasks` 属性备份原句柄（退出/`--watch` 时归还），拦截 `WM_USER + 64/65/79` 并全量透传 Explorer。
5. **定向补齐存量图标**：启动广播 `TaskbarCreated`/`TaskbarButtonCreated`，随后按 `[3s, 12s, 40s]` 仅向缺失图标的非 Explorer 窗口定向重发，每窗最多 **8 次**。
6. **Win11 24H2 系统自带图标过渡策略**：Win11 24H2 后网络/音量/电源/输入法等系统自带图标驻留在 Explorer XAML Island 内部，不走 `WM_COPYDATA(dwData=1)`。因此 **Phase C 采用双源过渡**：第三方应用托盘走 `tray-proxy`，系统区在 Phase D 原生快速设置全面落地前保留轻量 `uia-system-only` 兼容（或由顶栏原生快捷入口承接），Phase D 验收后再彻底删除 `sa-tray-bridge.exe` 与 `system-tray-matcher.ts`。

### 6.3 低级键鼠钩子加固与 OSD 接管

1. **事件全量承接**：1:1 承接 [`key-hook.c`](../packages/host-kernel/native/key-hook.c) 现有 44 种事件、`overlay-arm`/`overlay-disarm`、零 syscall 快速路径、修饰键与异步按键态自愈及 `win-drag-*`。
2. **游戏/反作弊 `deaf` 自动降级**：探测到 `SendInput(VK_NONAME)` 被拦截时切入 `deaf` 模式（直接吞掉 Win 按下，本地补发等价系统动作）；全屏锁焦 Store 应用/游戏前景下按配置让渡组合键。
3. **管理员前景开始菜单接管**：经 `WinEvent` 检测到系统开始菜单被唤起时，发 `SC_TASKLIST` 关闭系统开始菜单并弹出 `superagent` Launcher / Start（自身已开则保持闭合）。
4. **音量/亮度 OSD 透明化接管（可选）**：动态解析 `user32!GetWindowBand` 识别 Band 18 系统指示器窗；仅在 150ms 窗口期匹配音量/亮度变化时透明关闭，其余（如飞行模式）恢复显示；`--watch` 与 `--restore` 负责退出时强制复原。

### 6.4 窗口枚举、混合 DPI 操控与同进程 DWM 缩略图

1. **高 Z-band 全屏 UWP 补扫**：`EnumWindows` 后额外 `FindWindowExW("ApplicationFrameWindow")` 补扫高层 Band 全屏 Store 应用并去重。
2. **浏览器多 Profile 区分**：读 `IPropertyStore` `PKEY_AppUserModel_Relaunch*` 区分同浏览器不同 Profile。
3. **混合 DPI 精准跨屏移窗**：按 `DWMWA_EXTENDED_FRAME_BOUNDS` 扣除透明边框并按 `GetDpiForMonitor` 比率缩放；最大/最小化窗先 `SetWindowPlacement(SW_SHOWNOACTIVATE)`；跨 DPI 连续执行两次 `SetWindowPos(..., SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS)` 抵消系统二次缩放偏移，落地后补发 `ShowWindowAsync(SW_MAXIMIZE)`。
4. **DWM 实时缩略图（同进程）**：因 `hwndDestination` 归属 Electron `#parked-window`，缩略图注册/更新/注销**由 `sa-inproc-shim.node` 同进程执行**（不跨管道）；拖拽期间仅更新目标矩形不重建缩略图。

### 6.5 应用扫描（`FOLDERID_AppsFolder`）、无泄漏图标与全盘文件搜索

1. **全量应用枚举**：`SHGetKnownFolderItem(&FOLDERID_AppsFolder)` + `IShellItem2` 遍历经典应用与 MSIX/UWP；合并桌面 `.lnk`/游戏 `.url`、Steam 游戏与注册表卸载项关联。
2. **无泄漏图标提取**：优先 `IExtractIconW` + `SHDefExtractIconW` 直取资源（规避 `IShellItemImageFactory` 48MB Shell 常驻缓存）；MSIX/UWP 解析 `unplated` 深浅色无底板图；缺失内嵌图标回退 `WM_GETICON`（300ms 超时）；经 P2 `BinaryChunk` 分片传输并入 LRU 缓存（512 项）。
3. **三级全盘文件搜索**：
   1. **Everything IPC（首选）**：探测 `EVERYTHING_TASKBAR_NOTIFICATION` 与 `(1.5a)`，`QUERY2W` 500ms 超时查询，严格偏移校验与无效 UTF-16 单条跳过，转义/拒绝通配符与路径分隔符，过滤 `\appdata\` / `\start menu\` / `\node_modules\` / `\.git\` / `\__pycache__\`；绝不主动拉起 Everything。
   2. **Windows Search Index（次选）**：WinRT `StorageFolder::CreateItemQueryWithOptions` 强制 `IndexerOption::OnlyUseIndexer`。
   3. **受限遍历回退**：前两者不可用时回退既有受限遍历。

### 6.6 系统通知（`wpndatabase.db` 三联快照 + 内置 `winsqlite3.dll` + 清除掩码）

1. **规避活体 WAL/SHM 锁冲突**：WpnService 持续以 WAL 模式持有 `%LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db`。直接 `mode=ro` 仍会因 `-shm` 访问报 `SQLITE_CANTOPEN`/`SQLITE_BUSY`，而 `immutable=1` 会跳过 `-wal` 漏掉新通知。因此采用：
   - 监听主库与 `-wal` 大小/修改时间变化（200ms 防抖，彻底规避 WinRT `UserNotificationListener` 触发 280MB 全库重写）；
   - 以 `FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE` 将 `wpndatabase.db`、`-wal`、`-shm`（若存在）**三联原子拷贝**至 `%TEMP%\superagent-wpn-snap\<seq>\`；
   - 仅在开启系统通知订阅时，通过 `LoadLibraryExW(w!("winsqlite3.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32)` + `GetProcAddress`（`OnceLock` 缓存函数表）**运行期惰性加载**系统内置 `winsqlite3.dll`，以 `SQLITE_OPEN_READONLY` 读取快照，查询完成即关闭句柄并清理临时目录（拷贝竞态错误退避 150ms 最多重试 2 次）。缺失或加载失败时仅优雅降级为路由通知-only，不影响 `sa-native-core.exe` 启动与键鼠/任务栏底座。
2. **原生点击激活与横幅控制**：`INotificationActivationCallback`（`CLSCTX_LOCAL_SERVER` + `CoAllowSetForegroundWindow`）激活原应用；可选将无交互按钮的系统 Toast 横幅临时移出屏幕下方，带回复/按钮的横幅保留。
3. **本地清除掩码与安全融合**：
   - 只读快照无法直接删除 Windows 数据库记录，因此在 [`NotificationCenterService`](../packages/host-kernel/src/services/notification-center.ts) 持久化 **`dismissedWindowsNotifications: Map<id, arrivalTime>`**（同时绑定 `arrivalTime` 防止系统重启后 ID 复用误隐新通知）；用户清除时立刻本地隐藏，并可选尽力异步调 `UserNotificationListener::RemoveNotification(id)`；当新快照不再包含对应 `(id, arrivalTime)` 时自动垃圾回收掩码项；
   - `DesktopNotification` 新增 `source: 'router' | 'windows'` 与 `externalAppId?`，`windows` 通知默认**不**经 `RemoteBridgeService` 透传至移动端。

### 6.7 系统快速设置、SMTC 媒体与剪贴板历史（按需启用）

所有以下模块托管在 `winrt-system` 惰性线程组内，**按订阅按需启动、无消费者零驻留**：

- **SMTC 媒体**：对接 `GlobalSystemMediaTransportControlsSessionManager`，暴露元数据、封面二进制分片流及播放/暂停/切歌/进度控制；
- **CoreAudio 混音**：设备切换、主音量/静音、单应用音量调节与麦克风/摄像头隐私占用状态；
- **快速设置与硬件状态**：Wi-Fi/VPN/飞行模式/热点、蓝牙配对设备电量（按 Container ID 关联）、DDC/CI 外屏亮度与笔记本背光、电源模式/省电态、热拔插驱动器安全弹出；
- **剪贴板历史与 OCR**：
  - **硬性遵守密码管理器标准排除格式**：读取剪贴板时优先检查并尊重 **`ExcludeClipboardContentFromMonitorProcessing`**、**`CanIncludeInClipboardHistory`**（值为 `0` 即排除）与 **`Clipboard Viewer Ignore`**（覆盖 1Password / KeePass / Bitwarden 等）；
  - 在标准排除格式之上叠加严格敏感密钥/Token 正则作为二道防线；
  - 落盘文本/图片使用 Windows **DPAPI**（`CryptProtectData`）按当前用户加密；OCR 按需调用 `Windows.Media.Ocr`。

---

## 七、分阶段实施路线与灰度回退开关

| 阶段 | 范围与核心交付 | 灰度开关与回退保障 | 退出门槛（Exit Gate） |
| :--- | :--- | :--- | :--- |
| **Phase A**（已完成） | 建库 `native/` Workspace 与 `deny.toml`（配置 `[profile.release]` `unwind` 与 `[profile.release-daemon]` `abort`）；实现 `sa-core` + `sa-protocol` + `sa-daemon`（stdin 引导、Overlapped Named Pipe、优先级分帧、两级锁、`electronPid` 监视）；迁入 `keys`、`taskbar`（`WS_EX_LAYERED \| WS_EX_TRANSPARENT` + `.taskbar-takeover.json` v2 + `WS_POPUP` 顶层 AppBar 窗 + `MsgWaitForMultipleObjects` 泵 + `--watch` 只还原不重启）与短命隔离 **`--shell-context`**；落地 `NativeCoreTransport`（同步镜像 + 异步写队列 + `before-quit` 限时握手）与升级版 Liveness 探针。*本阶段暂留 `koffi` 承接 5 组同进程 API* | `SUPERAGENT_NATIVE_BACKEND=rust\|legacy`（先默认 `legacy`，联调验证后切 `rust`） | `cargo test` 与 `cargo deny check` 全绿；强杀进程树 2s 内任务栏恢复并穿透还原；Liveness 探针通过；`shell.rebootHost` 零闪烁；替代 `sa-key-hook.exe` 与 `sa-shell-context.exe` |
| **Phase B**（已完成） | 新增极薄 N-API v8 同进程垫片 **`sa-inproc-shim.node`**（5 组 API / `< 400` 行，实际约 250–350 行 Rust，`unwind` + `catch_unwind` 转 JS 异常，`createRequire(__filename)` + `resolveUnpackedPath` 动态加载与缺失降级）；将窗口枚举（含高 Z-band UWP）、跨 DPI 移窗、WorkerW、AppBar 队列、顶置带扫描、`listLogicalDrives`、`FOLDERID_AppsFolder` + MSIX 无底板图标、Everything IPC + Windows Search Index 迁入 `sa-native-core`；[`os-bridge.ts`](../packages/host-kernel/src/services/os-bridge.ts) 瘦身至 `< 800` 行；**移除 `os-win32-ffi.ts` 与 `koffi` 依赖**（保留插件黑名单） | `SUPERAGENT_NATIVE_BACKEND` 可回退；文件搜索独立支持 `searchBackend: 'auto' \| 'everything' \| 'windows-index' \| 'fallback'` | `package.json` / `electron.vite.config.ts` / `package-release.mjs` 移除 `koffi` 替换为 `sa-inproc-shim.node`；全量 Vitest 单测通过；Spotlight `< 80ms`；应用列表含 MSIX/UWP |
| **Phase C**（已完成） | 上线 `Shell_TrayWnd` 协议代理托盘（零共享锁 + 过滤自身 `electronPid`）+ `TaskbandHWND` 徽标/进度 + `Shell_NotifyIconGetRect` 精准菜单坐标 + `APPBARDATA` 重封送；**Win11 24H2 系统自带区保留轻量 `uia-system-only` 兼容过渡** | `trayBackend: 'proxy' \| 'uia-legacy'`（验收通过后切默认 `'proxy'`） | 第三方托盘点击响应 `< 30ms`；微信/Clash/Steam 菜单精准定位；自身托盘无自环；系统内置区无缺失窗口期；退出后 Explorer 图标无丢失 |
| **Phase D**（已完成） | 按需上线 `winrt-system`（`wpndatabase.db` 三联快照 + `winsqlite3.dll` + 清除掩码、SMTC、CoreAudio、快速设置、排除格式 + DPAPI 剪贴板历史 + OCR）；更新 **4 处沙箱权限配置**（§8.2）；待快速设置覆盖系统区后彻底退役 `sa-tray-bridge.exe` 与 `system-tray-matcher.ts`；同步更新 `docs/modules/host-kernel.md` 等现状文档 | 各子系统独立开关（默认关闭） | 无订阅时闲置 CPU `< 0.1%`；权限弹窗与远程 ACL 隔离测试全绿；`sa-tray-bridge.exe` 安全移除 |

### 7.1 远期评估口（不在 Phase A–D 承诺范围）

若后续阶段确认常驻内存或极轻层帧率成为核心瓶颈，可在 `sa-native-core.exe` 中另起独立评估：仅使用 **`MIT OR Apache-2.0`** 协议的纯图形/弹簧渲染方案（DirectComposition + Direct2D）承载**纯轻量常驻层**（例如焦点高亮框、音量/亮度胶囊、极简 Dock），重交互界面与 Tier 1/2 沙箱画布保持按需拉起 Electron。因双渲染栈会引入主题 Token 同步与无障碍双维护成本，**严禁在 Phase A–C 期间并行推进**。

---

## 八、构建、CI/CD、安全与风险矩阵

### 8.1 构建与 5 处仓库耦合点清单

新增 `scripts/build-native-core.mjs` 接入根 [`package.json`](../package.json) `pnpm build`（参考 [`build-native-hook.mjs`](../scripts/build-native-hook.mjs) 风格），未安装 Rust 工具链时打印警告并跳过（不阻塞纯前端与非 Windows 测试）。**双 Profile 产物构建步骤**：① 执行 `cargo build --profile release-daemon -p sa-daemon` 输出 `out/native/sa-native-core.exe`（`panic = "abort"`）；② Phase B 起执行 `cargo build --release -p sa-inproc-shim`（保留 `panic = "unwind"`），将产出的 `sa_inproc_shim.dll` 重命名拷贝为 `out/native/sa-inproc-shim.node`。必须同步处理以下仓库耦合点：

1. **依赖与打包外部化**：[`package.json`](../package.json)、[`electron.vite.config.ts`](../electron.vite.config.ts)（第 147 行 `external`）、[`scripts/package-release.mjs`](../scripts/package-release.mjs)（第 27、180 行 `EXTERNAL_RUNTIME_DEPS`）——Phase B 移除 `koffi`，改为打包 `out/native/sa-native-core.exe` 与 `out/native/sa-inproc-shim.node` 并确认 `app.asar.unpacked/out/native/` 解包。
2. **第三方插件黑名单永久保留**：[`bundle-security.ts`](../packages/host-kernel/src/services/bundle-security.ts)（第 19 行）与 [`superagent-pack.mjs`](../scripts/superagent-pack.mjs)（第 34、50 行）中的 **`'koffi'` 禁用条目在卸载宿主 `koffi` 后仍须永久保留**，防止第三方 `.deskp` 插件私自引入原生 FFI 绕过沙箱。
3. **本地构建批处理**：[`build.bat`](../build.bat) 补充 `cargo` 工具链探测，并将进程占用提示列表扩展至包含 `sa-native-core.exe`（提示同时检查残留 `--watch` 进程）。
4. **CI MSYS2 `link.exe` 冲突规避**：[`.github/workflows/release.yml`](../.github/workflows/release.yml)（第 84–91 行）Windows Job 启用了 `msys2/setup-msys2`（`MINGW64` + `path-type: inherit`），直接调用 `cargo build` 极易出现 **MinGW `link.exe` 劫持 MSVC `link.exe`** 的经典错误。必须二选一硬隔离：① `build-native-core.mjs` 强制 `--target x86_64-pc-windows-msvc` 并经 `vswhere` 定位真实 MSVC `link.exe` 注入 `CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER`（同时过滤 `PATH` 中的 MSYS2 `/usr/bin`）；② 将 MSYS2 环境限制为仅作用于编译 `win-launcher.c` 的独立步骤。
5. **许可证门禁**：在 `native/deny.toml` 配置 `cargo-deny` 白名单（允许 MIT / Apache-2.0 / BSD-2/3-Clause / ISC / Zlib / Unicode-3.0，严拒 GPL / LGPL / AGPL / MPL），接入 CI 执行 `cargo deny check licenses`。

### 8.2 安全、权限 4 处联动与 Windows Defender 误报治理

1. **最小权限与无注入**：不申请 `requireAdministrator`，不写入他进程地址空间，第三方 Shell 右键扩展隔离在短命 `--shell-context` 子进程。
2. **管道与本地数据安全**：stdin 引导（零命令行泄露）、`FILE_FLAG_FIRST_PIPE_INSTANCE` 防抢占、当前用户 SID DACL、对端 PID 校验、两级互斥锁；剪贴板遵守密码管理器标准排除格式 + 密钥正则 + DPAPI 加密；`Everything` / `NOTIFYICONDATA` / `wpndatabase.db` 解析零 panic。
3. **Phase D 新增沙箱权限 4 处同步清单**：开放任何系统能力 RPC 给 Tier 1/2 插件时，必须同步更新：
   1. [`packages/shared/src/manifest.ts`](../packages/shared/src/manifest.ts)（`PLUGIN_PERMISSIONS`、`SENSITIVE_PERMISSIONS`、`PERMISSION_LABELS`、`PERMISSION_LABELS_EN`）；
   2. [`packages/shared/src/schemas.ts`](../packages/shared/src/schemas.ts)（Zod 权限枚举校验）；
   3. [`packages/host-kernel/src/services/sandbox-host.ts`](../packages/host-kernel/src/services/sandbox-host.ts)（`METHOD_PERMISSION_MAP`）；
   4. [`packages/host-kernel/src/services/sandbox-host.ts`](../packages/host-kernel/src/services/sandbox-host.ts)（`handlePluginCall()` 显式 `switch` 白名单）。
   - 同时 `RemoteBridgeService` 严格保持白名单隔离，禁止裸透传原生底座接口或默认同步 `source === 'windows'` 通知。
4. **Defender `!ml` 误报缓解**：集中 `WH_KEYBOARD_LL` 与 `Shell_TrayWnd` 代理的未签名二进制易触发误报，发布阶段需规划代码签名、GitHub Release SHA-256 + `gh attestation` 构建溯源，以及未启用模块时不启动对应监听线程。

### 8.3 风险与缓解矩阵

| 风险 | 影响 | 概率 | 缓解措施 |
| :--- | :--- | :---: | :--- |
| Windows 大版本改动未公开结构（`NOTIFYICONDATA`、`GetWindowBand`、`wpndatabase.db`） | 托盘/OSD/通知降级 | 中 | 特征/边界校验 + 优雅降级（保留 `uia-legacy` / 路由通知兜底 / 跳过 OSD 透明化）；固定 `windows` crate 版本 |
| `tray-proxy` 与 `explorer-queue` 间 `SHAppBarMessage` 死锁 | 整个外壳挂起 | 低 | 禁用 `FindWindowW`、两线程零共享锁、无锁原子状态 + 隐藏窗托管 `WM_USER_APPBAR` |
| 第三方 Shell 扩展（7-Zip/网盘/杀软）崩溃或泄漏 | 右键菜单失败 | 中 | 隔离至短命 `--shell-context` 子进程，绝不影响常驻 daemon |
| UIPI 权限隔离（管理员前景） | 钩子失声或移窗失败 | 高 | `WinEvent` 系统开始菜单检测接管；移窗失败结构化上报错误不阻塞队列 |
| daemon 崩溃或管道断连 | 短暂失去原生操控 | 低 | `NativeCoreTransport` 持有唯一重启权（1 小时 3 次熔断）；`--watch` 只还原不重启；Electron 退出则 daemon 自还原退出 |
| 双开实例（不同 `userData`）互踩任务栏 | 永久丢失原 `ABS_AUTOHIDE` | 低 | 会话级 `Local\SuperagentShellTakeoverSession` 单例锁，次实例自动降级只读不接管 |
| 混合 DPI 坐标漂移 | 跨屏移窗或菜单偏移 | 中 | IPC 与 Rust 内部统一使用 **Win32 物理像素**，DIP ↔ px 换算集中由宿主 `DisplayRegistry` 处理 |

---

## 九、量化验收标准与测试矩阵

### 9.1 自动化测试

1. **Rust 单元测试（`cargo test --workspace`）与合规门禁（`cargo deny check licenses`）**：
   - `sa-core::key_machine`：Win 单击/组合、`Alt+Tab` 释放、锁屏丢键自愈、`deaf` 降级与吞键对称释放；
   - `sa-core::tray_state`：合法与畸形 `NOTIFYICONDATA`（零 panic）、GUID/HWND 匹配、闪烁计数、`SETVERSION` v3/v4、`Shell_NotifyIconGetRect` 偏移打包；
   - `sa-core::layout_room`：工作区变更后仅补位恰好贴合旧 `rcWork` 的最大化窗口；
   - `sa-core::notify_xml`：模板变量替换、过期与重启失效过滤；
   - `sa-core::clipboard_filter`：密码管理器排除标记拦截与密钥正则过滤；
   - `sa-core::search_score`：Everything 查询转义/通配符拒绝、无效 UTF-16 单条跳过、黑名单目录过滤；
   - `sa-protocol::frame`：分片/粘包、P0 抢占 P2 分片调度、控制帧 `> 1 MiB` 拒收、stdin 引导与 token 校验失败拒连。
2. **Vitest 回归与新增测试**：
   - 新增 `tests/native-core-transport.test.ts`（覆盖 `MockNativeTransport`、同步只读镜像预热与 `snapshotEpoch`、`layoutEpoch` 丢弃陈旧批次、`session.sync` 热重启续接、唯一重启权 1 小时 3 次熔断与 `before-quit` 限时握手）；
   - 确保既有相关用例全绿：
     - [`sandbox-and-os-bridge.test.ts`](../tests/sandbox-and-os-bridge.test.ts)
     - [`window-layout-manager.test.ts`](../tests/window-layout-manager.test.ts)
     - [`window-switcher.test.ts`](../tests/window-switcher.test.ts)
     - [`system-tray-popup.test.ts`](../tests/system-tray-popup.test.ts)
     - [`external-edge-drawer.test.ts`](../tests/external-edge-drawer.test.ts)
     - [`multi-monitor-foundation.test.ts`](../tests/multi-monitor-foundation.test.ts)
     - [`multi-monitor-wm.test.ts`](../tests/multi-monitor-wm.test.ts)
     - [`perf-review-regressions.test.ts`](../tests/perf-review-regressions.test.ts)

### 9.2 Windows 11 实机量化验收清单

| 验收项 | 量化目标 |
| :--- | :--- |
| **进程树强杀恢复** | 任务管理器「结束进程树」杀死主进程后，2s 内原生任务栏自动恢复可见、不透明、**还原 `WS_EX_LAYERED` 与 `WS_EX_TRANSPARENT` 原始位**且最大化窗口贴合工作区 |
| **任务栏穿透与 Liveness** | 沉浸隐藏态下 `alpha === 0 && clickThrough === true && effectivelyVisible === false`，鼠标点击底部 48px 完整穿透至底层窗口，升级后的 `SUPERAGENT_LIVENESS_TEST` 全项 `PASSED` |
| **单重启权与熔断** | 杀掉 `sa-native-core.exe` 后由 `NativeCoreTransport` 凭新 token/nonce 重拉；1 小时内连崩 3 次后熔断归还任务栏；杀死 Electron 后 `--watch` 仅还原不重启任何进程 |
| **双开实例互斥** | 启动不同 `userData` 的第二实例时自动不接管外壳，首实例 `.taskbar-takeover.json` 与原 `ABS_AUTOHIDE` 不被破坏 |
| **Explorer 重启自愈** | 沉浸隐藏态下重启 `explorer.exe`，新任务栏自动透明穿透重隐，AppBar 与副屏无闪回或留白 |
| **热重启连续性** | 执行 `shell.rebootHost` 后，低级钩子、代理托盘与 AppBar 零中断、`snapshotEpoch` 无缝续接 |
| **系统托盘与无死锁** | 压测 `tray-proxy` 与 `explorer-queue` 并发 `SHAppBarMessage` 零死锁；第三方托盘打开耗时 **`< 30ms`**、坐标精准、自身 Electron 托盘无自环、Win11 24H2 系统自带图标无缺失 |
| **右键扩展隔离** | 触发含 7-Zip/Git 等扩展的右键菜单并强制结束 `--shell-context` 子进程，常驻 `sa-native-core.exe` 不受任何影响 |
| **Spotlight 文件搜索与管道抢占** | Everything / Windows 索引下典型搜索 **`< 80ms`**；并发传输大图标/图片期间 `Alt+Tab` 与 `Win` 按键响应无卡顿 |
| **混合 DPI 与输入法** | 100% ↔ 150% 双屏跨屏移窗无偏移；沉浸隐藏态下中/英/日输入法正常切换；`#parked-window` DWM 实时缩略图与桌面 bottom-lock 零冒顶闪烁 |
| **静置资源与依赖收敛** | Phase D 未开额外订阅时 `sa-native-core.exe` 闲置 CPU **`< 0.1%`**、守卫内存 **`< 2 MB`**；Phase B 完成后移除 `koffi` 与 `os-win32-ffi.ts`，主进程仅留 `< 400` 行（实际约 250–350 行）`sa-inproc-shim.node`（`unwind` + 缺失降级），`os-bridge.ts` 降至 **`< 800` 行** |
