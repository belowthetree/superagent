# `packages/preload` 模块参考

[← 返回架构总览](../README.md)

## 一、模块定位与依赖

`@superagent/preload`（源码目录：`packages/preload`）是 Electron 渲染进程与主进程之间的**双隔离安全桥接层**。所有渲染器窗口与沙箱视图均开启 `contextIsolation: true` 与 `nodeIntegration: false`，仅能通过 Preload 经 `contextBridge.exposeInMainWorld()` 暴露的最小 API 集合与主进程通信。

- **Workspace 依赖**：`@superagent/shared`（仅类型引用 `DeskHostBridge`、`SandboxBridge`、`RpcEventFrame`、`WindowRole` 等契约）。
- **构建产物**（配置见 [`../../electron.vite.config.ts`](../../electron.vite.config.ts)）：开启 `isolatedEntries: true`，输出两份独立自包含的 CommonJS 文件，严禁彼此共享特权上下文：
  - `out/preload/shell-preload.cjs` — 主壳窗口特权桥（`window.deskHost`）。
  - `out/preload/sandbox-preload.cjs` — Tier 1/2 第三方插件沙箱桥（`window.superagent`）。

---

## 二、目录与文件结构

```text
packages/preload/
├── package.json
└── src/
    ├── shell-preload.ts      # 主壳 9 类 BrowserWindow 的 window.deskHost 桥接
    └── sandbox-preload.ts    # plugin:// 沙箱视图的 window.superagent 受控桥接
```

---

## 三、核心机制与接口

### 1. `shell-preload.ts`（`window.deskHost`）

面向所有内部主壳窗口（`desktop`、`topbar`、`overlay`、`agent-home`、`agent-settings`、`explorer`、`edge-dock`、`parked-window`、`tray-popup`、`overlay-dock`、`widget-window`、`recovery`）。

#### 窗口角色识别：`resolveWindowRole()`

从 `location.hash`（去掉前导 `#/` 并转小写）按前缀匹配识别当前窗口的 `WindowRole`：

| Hash 前缀 | 返回 `WindowRole` |
| :--- | :--- |
| `topbar` | `'topbar'` |
| `overlay-dock` | `'overlay-dock'` |
| `overlay` | `'overlay'` |
| `widget-window` | `'widget-window'` |
| `agent-settings` | `'agent-settings'` |
| `agent-home` | `'agent-home'` |
| `explorer` | `'explorer'` |
| `edge-dock` | `'edge-dock'` |
| `parked-window` | `'parked-window'` |
| `recovery` | `'recovery'` |
| 其他 / 默认 | `'desktop'` |

#### 暴露接口（`DeskHostBridge`）

| 方法 | 底层 IPC 通道 | 方式 | 说明 |
| :--- | :--- | :--- | :--- |
| `invoke(method, ...args)` | `cordis:rpc` | `ipcRenderer.invoke` | 调用宿主 `IpcGatewayService` 注册的 RPC 方法 |
| `onEvent(handler)` | `cordis:event` | `ipcRenderer.on` | 订阅宿主广播的 `RpcEventFrame`，返回取消订阅函数 |
| `sendHeartbeat()` | `cordis:heartbeat` | `ipcRenderer.send` | 上报主壳渲染进程心跳供启动/运行看门狗监控 |
| `getWindowRole()` | 本地解析 | 同步 | 返回当前窗口的 `WindowRole` |
| `setOverlayInteractive(interactive)` | `overlay:set-interactive` | `ipcRenderer.invoke` | 动态切换 `overlay` 窗口的鼠标点击穿透状态 |
| `setSubscribedEvents(events)` | `cordis:set-subs` | `ipcRenderer.send` | 上报本窗口当前关注的事件名列表，由主进程按窗过滤广播 |

---

### 2. `sandbox-preload.ts`（`window.superagent`）

面向 `plugin://<pluginId>/...` 来源的隔离插件渲染上下文（Tier 2 `WebContentsView` 等）。

#### 身份解析

`getPluginId()` 解析 `location.href`，当协议为 `plugin:` 时取 `url.hostname` 作为不可伪造的 `pluginId`（异常时回退为 `'unknown'`）。

#### 暴露能力组（`SandboxBridge`）

所有业务调用均经 `ipcRenderer.invoke('sandbox:rpc', pluginId, method, args)` 发往宿主 `SandboxHostService`，由宿主执行 `METHOD_PERMISSION_MAP` 权限校验与用户授权拦截：

| 命名空间 | 方法 | 对应 RPC `method` |
| :--- | :--- | :--- |
| `storage` | `get` / `set` / `remove` / `list` | `storage.*` |
| `fs` | `read` / `write` / `list` | `fs.*`（受限插件沙箱目录） |
| `clipboard` | `readText` / `writeText` | `clipboard.*` |
| `shell` | `openExternal` / `launchApp` | `shell.*` |
| `os` | `listWindows` / `focusWindow` | `os.*` |
| `llm` | `chat` | `llm.chat` |
| `bus` | `publish` / `subscribe` | `bus.publish` / `bus.subscribe` / `bus.unsubscribe`（事件经 `sandbox:bus-event` 推送） |
| `dock` | `getState` / `setPinned` / `collapse` / `setAutoHidePaused` / `onStateChange` | `dock.*`（状态变更经 `sandbox:dock-state` 推送） |
| `router` | `emitTrigger` / `reportTriggerProgress` / `replyTriggerCommand` / `onTriggerCommand` / `listTriggers` / `getStatus` | `router.*`（命令经 `sandbox:trigger-command` 下发） |

此外还暴露通用 `call(method, ...args)`，以及 4 个仅供插件运行时壳调用的内部生命周期钩子：

- `__notifyMounted()` → 发送 `sandbox:mounted`（告知宿主试挂载或正式挂载完成）。
- `__reportError(error)` → 发送 `sandbox:error`（上报异常供 AI 自愈或健康面板展示）。
- `__onPropsChange(handler)` ← 监听 `sandbox:props`（接收编辑面板实时调参推送）。
- `__onThemeChange(handler)` ← 监听 `sandbox:theme`（自动将 `--desk-*` 变量与 `data-desk-theme` 写入 `document.documentElement` 后回调）。

#### 看门狗心跳通道

Preload 在渲染进程主线程直接注册 `sandbox:ping` 监听并立即回复 `sandbox:pong`（携带 `{ pluginId, seq, ts }`）。若插件代码发生死循环阻塞主线程，主进程 `SandboxHostService` 看门狗收不到 pong 即可判定卡死并触发熔断。

---

## 四、与上下游模块交互

- **上游契约**：[`./shared.md`](./shared.md) 中的 `src/rpc-protocol.ts`。
- **宿主接收端**：[`./host-kernel.md`](./host-kernel.md) 中的 `IpcGatewayService`（处理 `cordis:rpc` / `cordis:set-subs` / `cordis:event`）、`bootstrap.ts`（处理 `cordis:heartbeat` / `overlay:set-interactive`）与 `SandboxHostService`（处理 `sandbox:rpc` / `sandbox:mounted` / `sandbox:error` / `sandbox:ping` / `sandbox:pong`）。
- **渲染消费端**：[`./client-shell.md`](./client-shell.md) 中的 `HostRpcService`（包装 `window.deskHost`）。

---

## 五、相关设计文档与测试

- [`../01-微内核与配置架构.md`](../01-微内核与配置架构.md)
- [`../02-插件体系与预构建Bundle.md`](../02-插件体系与预构建Bundle.md)
- [`../../tests/sandbox-and-os-bridge.test.ts`](../../tests/sandbox-and-os-bridge.test.ts)
- [`../../tests/phase12-edge-dock.test.ts`](../../tests/phase12-edge-dock.test.ts)
