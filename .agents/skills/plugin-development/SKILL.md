---
name: plugin-development
description: 编写、修改、调试或打包 superagent 插件时使用——涵盖 Tier 0 官方内置插件、Tier 1 轻量沙箱挂件（source-jit / .deskp v1）、Tier 2 独立进程重型插件（prebuilt-bundle / .deskp v2）、canvas-widget 与 edge-dock 挂载模式、Sandbox SDK、权限与安全边界、routerTriggers/routerDetailViews/agentTools 扩展、沙箱视觉样式规范及打包验证流程。
---

# superagent 插件编写指引

本指引严格以当前仓库源码实现为准，覆盖 **Tier 0 官方内置插件**、**Tier 1 轻量沙箱挂件** 与 **Tier 2 独立进程重型插件** 的选型、清单契约、安全边界、扩展接缝、沙箱样式及打包验证流程。

> 若涉及 **Tier 0 官方内置插件** 或跨模块改动，同步加载 `.agents/skills/module-development/SKILL.md`；若涉及任何界面视觉/样式改动，同步加载 `.agents/skills/ui-appearance/SKILL.md`。

---

## 1. 插件形态选型矩阵

### 1.1 按运行与隔离层级（`manifest.tier`）

| 级别 | 定位 | 前端容器 | 后端执行环境 | 构建 / 分发形式 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Tier 0** | 官方核心内置插件 | 宿主同树 React 组件（按 10 类 `WindowRole` 懒加载，含 `tray-popup`） | 主进程 Host Cordis `Service` | 随仓库 `packages/builtin-plugins` 编译 | 核心桌面壳能力、窗口管理、智体与路由、远程网桥 |
| **Tier 1** | 轻量挂件 / AI 即时生成默认级 | 跨源 `iframe`（`plugin://<id>/index.html`，`sandbox="allow-scripts"`） | 无自动后端（`runTier1HostScript` 仅为宿主预留 VM 原语，挂载不自动执行） | `source-jit` / `.deskp` v1（`superagent-deskp-v1`） | 单文件 React 挂件、AI `widget.create` 秒级生成与自愈魔改 |
| **Tier 2** | 重型 / 第三方独立进程插件 | 独立 Electron `WebContentsView` 渲染进程 | 独立 Electron `utilityProcess` + `node:vm` + `--permission` | `prebuilt-bundle` / `.deskp` v2（`superagent-deskp-v2`） | 需内联纯 JS/TS npm 依赖、后台轮询、强隔离与卡死熔断的第三方插件 |

### 1.2 按 UI 挂载形态（`manifest.mountMode` 与扩展视图）

| 形态 | 状态 | 说明 |
| :--- | :--- | :--- |
| `canvas-widget` | 已落地 | 桌面画布网格挂件，持久化于 `layout.scene.json`，支持编辑态拖拽缩放与 `propsSchema` 实时配置（Tier 1 / Tier 2 均支持） |
| `edge-dock` | 已落地 | 顶部贴边自动隐藏 / 悬停下拉抽屉窗（`#edge-dock`，由 `EdgeDockManagerService` 管理），不进入画布也不被平铺窗口管理器接管（Tier 1 / Tier 2 均支持） |
| `routerDetailViews` | 仅 `target: 'trigger'` 已落地 | 路由查看器 L2 自定义详情槽位，经 `IframeSlot(mode="router-detail")` 按需嵌入 `trigger` 详情区（`hook` / `workspace` / `router` 当前仅 Schema 契约预留，运行时跳过） |
| `floating-window` / `overlay` / `headless` | 仅契约预留 | 已在 `MountMode` 类型中声明，但当前沙箱宿主尚未为其实现独立容器分支 |

---

## 2. 真源地图（写前必查）

| 关注点 | 源码路径 |
| :--- | :--- |
| 清单契约、`PLUGIN_PERMISSIONS`、`EdgeDockConfig`、`PropSchemaField` | `packages/shared/src/manifest.ts`、`packages/shared/src/schemas.ts` |
| `.deskp` v2 格式、`SAFE_TIER2_HOST_BUILTINS`、`buildDeskpV2HashInput` | `packages/shared/src/deskp-bundle.ts` |
| `SandboxBridge`（`window.superagent`）契约与 Preload 桥 | `packages/shared/src/rpc-protocol.ts`、`packages/preload/src/sandbox-preload.ts` |
| `plugin://` 协议、`BASE_CSP`、`buildPluginIndexHtml`、沙箱 token 与 `ICON_COLOR_CSS` | `packages/host-kernel/src/services/protocol.ts` |
| Tier 1 内存 JIT 转译规则与 `SHARED_RUNTIME_MAP` | `packages/host-kernel/src/services/jit-compiler.ts` |
| `.deskp` v2 静态词法安全扫描、体积限制、权限闸门 `METHOD_PERMISSION_MAP`、五步导入校验 | `packages/host-kernel/src/services/bundle-security.ts`、`packages/host-kernel/src/services/sandbox-host.ts` |
| Tier 2 `utilityProcess` 后台宿主与 `superagentHost` 注入 API | `packages/host-kernel/src/workers/tier2-worker.ts` |
| 离线 `.deskp` v2 打包器（`pnpm pack:plugin`） | `scripts/superagent-pack.mjs` |
| Tier 1 / Tier 2 / Tier 0 参考实现 | `packages/builtin-plugins/src/plugin-clock-note/index.ts`、`packages/builtin-plugins/src/plugin-tier2-demo/index.ts`、`packages/builtin-plugins/src/host.ts` |

---

## 3. `DeskPluginManifest` 清单与最小权限规范

### 3.1 必填与常用字段

- `id`：必须匹配 `/^[a-z0-9][a-z0-9._-]{1,63}$/`，严禁包含 `..`、`/`、`\`。**第三方插件严禁使用 `builtin.` 前缀或设置 `builtin: true`**（打包器与宿主均会拒绝）。
- `name`（1–80 字符）、`version`（1–32 字符）、`description`（≤400 字符）、`author`（≤80 字符）。
- `tier`：`0 | 1 | 2`；`mountMode`：`canvas-widget` 或 `edge-dock`（见 §1.2）。
- `defaultRect`：`{ x, y, w, h, minW?, minH?, frameless? }`，`x`/`y` 为有限数值，`w > 0`、`h > 0`。
- `edgeDock`（`mountMode === 'edge-dock'` 时提供）：
  - `edge`: `'top'`（当前仅支持顶边）
  - `width`: `220–1200`（默认 `400`）
  - `height`: `140–800`（默认 `280`）
  - `peekWidth`: `56–260`（默认 `112`）
  - `peekHeight`: `6–24`（默认 `10`）
  - `peekLabel`: 1–32 字符
  - `accentColor`: 可选字符串（≤64 字符）
  - `order`: 可选排序权重
  - `hoverDelayMs`: `0–2000`（默认 `110`）
  - `hideDelayMs`: `0–5000`（默认 `280`）
  - `pinnable`: 可选布尔（默认 `true`）
- `propsSchema`：支持 5 种字段类型 `string | number | boolean | color | select`，每项含 `{ type, default, label }`，可选 `options`（`select`）、`min` / `max` / `step`（`number`）、`description`。
- `hasHostScript`：布尔值，有后端脚本时设为 `true`。
- `engines`（`.deskp` v2 必填）：`{ superagent: '>=0.1.0 <1.0.0', sdkProtocol: 1 }`。
- `externals` / `bundledDependencies` / `requires` / `nativeAddons`：由打包器自动生成或按需声明（`nativeAddons` 默认禁止导入）。

### 3.2 最小权限规范（16 项 `PLUGIN_PERMISSIONS` / 14 项 `SENSITIVE_PERMISSIONS`）

`PLUGIN_PERMISSIONS` 共 **16 项**（调用对应能力前均须在 `manifest.permissions` 声明），其中 **14 项**属于敏感权限（`SENSITIVE_PERMISSIONS`），第三方插件首次调用时触发交互式授权弹窗；**`bus.pub` 与 `bus.sub` 不在敏感权限集合内，在 manifest 声明后直接放行，不触发授权弹窗**：

| 权限 | 对应能力 / RPC 前缀 |
| :--- | :--- |
| `fs.scoped` | 隔离目录读写 `sdk.fs.*`（`fs.*`） |
| `clipboard.read` / `clipboard.write` | 系统剪贴板读写 `sdk.clipboard.*` |
| `clipboard.history` | 加密剪贴板历史与 OCR（`clipboardHistory.*`） |
| `shell.open` | 打开外链或启动应用 `sdk.shell.*`（`shell.*`） |
| `os.window` | 查询/聚焦外部窗口 `sdk.os.*`（`os.*`） |
| `sys.notify` | 读取/激活/清除 Windows 系统通知（`sysNotify.*`） |
| `sys.media` | 读取/控制全局媒体播放 SMTC（`media.*`） |
| `sys.audio` | 读取/调节系统音频混音（`audio.*`） |
| `sys.quickSettings` | 访问/调节快速设置（`quickSettings.*`） |
| `llm.chat` | 调用宿主 LLM 路由 `sdk.llm.chat`（`llm.*`） |
| `bus.pub` / `bus.sub` | 跨插件事件总线发布 / 订阅 `sdk.bus.*` |
| `router.trigger.emit` | 上报触发器事件 / 进度快照（`router.emitTrigger` / `router.reportTriggerProgress`） |
| `router.read` | 查询自身触发器与路由状态（`router.listTriggers` / `router.getStatus`） |
| `router.manage` | 预留路由管理前缀（`router.manage.*`） |

- **无需声明权限的自身能力**：`sdk.storage.*`（按 `pluginId` 隔离 KV 存储）与 `sdk.dock.*`（仅操控自身贴边抽屉）。
- **明确禁止沙箱调用**：`*.configure` 与 `nativeSystem.*` 仅限宿主内部使用，沙箱白名单直接拒绝。

---

## 4. 三类插件编写配方

### 4.1 Tier 1 轻量沙箱挂件（`source-jit` / `.deskp` v1）

核心约束：
- **单文件 `source.tsx`**：必须默认导出 React 19 函数组件 `export default function MyWidget({ props, sdk, theme })`（虚拟入口兼容 `Widget`/`App` 命名导出，但统一推荐 `export default`）。
- **前端依赖白名单**：仅允许裸导入 `react`、`react-dom/client`、`lucide-react`（由 `JitCompilerService` 自动重写至 `plugin://shared-runtime/*.js`）。
- **禁止导入**：`node:*`、`fs`、`path`、`child_process`、`os`、`net`、`http`、`https`、`electron`、`koffi`、`vm`、`worker_threads`、任何第三方 npm 包，以及 `./`、`../`、`/` 相对/绝对路径导入（工具函数与子组件必须内联写在单文件中）。
- **Tier 1 `hostJs` 不会自动执行**：`SandboxHostService.runTier1HostScript()` 目前全仓仅在单元测试中调用，插件注册与挂载生命周期不会自动执行 Tier 1 `hostJs`（`widget.create` 管线 `widget-pipeline.ts` 也仅消费 `{ manifest, sourceTsx }`）。切勿把后台轮询逻辑写进 Tier 1 `hostJs`——需要自动激活后台脚本时**必须选用 Tier 2（`src/host.ts` → `host.cjs`）**。
- **1500ms 试挂载与自愈**：虚拟入口在 `requestAnimationFrame` 自动调用 `window.superagent.__notifyMounted()`；React `ErrorBoundary`、`window.onerror` 与 `unhandledrejection` 自动调用 `__reportError` 触发 AI 自愈循环（最多 3 轮）。

最小骨架（参考 `packages/builtin-plugins/src/plugin-clock-note/index.ts`）：

```json
{
  "id": "demo.quick-counter",
  "name": "快捷计数器",
  "version": "1.0.0",
  "tier": 1,
  "mountMode": "canvas-widget",
  "defaultRect": { "x": 24, "y": 68, "w": 280, "h": 180, "minW": 200, "minH": 140 },
  "permissions": [],
  "propsSchema": {
    "title": { "type": "string", "default": "计数", "label": "标题" }
  }
}
```

```tsx
import React, { useEffect, useState } from 'react';
import { Plus, RotateCcw } from 'lucide-react';

export default function QuickCounterWidget({ props, sdk }: { props: Record<string, any>; sdk: any; theme: Record<string, string> }) {
  const [count, setCount] = useState(0);

  useEffect(() => {
    sdk.storage.get('count').then((v: any) => {
      if (typeof v === 'number') setCount(v);
    }).catch(() => {});
  }, []);

  const update = (next: number) => {
    setCount(next);
    sdk.storage.set('count', next).catch(() => {});
  };

  return (
    <div style={{
      width: '100%', height: '100%', padding: 16,
      display: 'flex', flexDirection: 'column', gap: 12,
      background: 'var(--desk-bg-surface)', color: 'var(--desk-text-primary)',
    }}>
      <div style={{ fontSize: 'var(--desk-fs-sm)', color: 'var(--desk-text-secondary)' }}>
        {props.title || '计数'}
      </div>
      <div style={{ fontSize: 28, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{count}</div>
      <div style={{ marginTop: 'auto', display: 'flex', gap: 8 }}>
        <button onClick={() => update(count + 1)} style={{
          flex: 1, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 4,
          padding: '6px 10px', borderRadius: 'var(--desk-radius-sm)',
          border: '1px solid var(--desk-border)', background: 'var(--desk-accent-soft)',
          color: 'var(--desk-accent)', cursor: 'pointer',
        }}>
          <Plus size={14} /> +1
        </button>
        <button onClick={() => update(0)} style={{
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          padding: '6px 10px', borderRadius: 'var(--desk-radius-sm)',
          border: '1px solid var(--desk-border)', background: 'var(--desk-bg-control)',
          color: 'var(--desk-text-primary)', cursor: 'pointer',
        }}>
          <RotateCcw size={14} />
        </button>
      </div>
    </div>
  );
}
```

### 4.2 Tier 2 独立进程重型插件（`prebuilt-bundle` / `.deskp` v2）

#### 标准目录布局

```text
my-plugin/
├── manifest.json       # 必填：不含 builtin: true，id 不以 builtin. 开头
├── src/
│   ├── index.tsx       # 必填（也支持 index.tsx / src/index.ts / index.ts）
│   └── host.ts         # 可选（也支持 host.ts / src/host.js / host.js）
├── assets/             # 可选：静态资源，运行时通过 plugin://<id>/assets/<relPath> 访问
└── package.json        # 可选：插件自身纯 JS/TS npm 依赖
```

#### 前端 `src/index.tsx` 规范
- 可自由导入纯 JS/TS npm 包，打包时全部内联进 `bundleJs`（用户端零 `npm/pnpm install`）。
- `react`、`react/jsx-runtime`、`react/jsx-dev-runtime`、`react-dom/client`、`lucide-react` 由打包器自动设为 external 并重写到 `plugin://shared-runtime/*.js`，保障跨沙箱**单 React 实例不变量**。
- 禁止在前端导入任何 Node / Electron / `koffi` / `.node` 模块。
- `assets/` 中的文件不得与根目录保留名（`manifest.json`、`bundle.js`、`host.js`、`host.cjs`、`source.tsx`、`index.html`）冲突，且总体积不得超过 `20MB`。

#### 后端 `src/host.ts`（编译为 `host.cjs`）规范
- 运行在带 `--permission --allow-fs-read=<workerDir>` 的 Electron `utilityProcess` 内的受限 `node:vm` 中（`codeGeneration: { strings: false, wasm: false }`）。
- 导出 `export function activate(api) { ... }` 或 `module.exports = function (api) { ... }`，宿主启动时自动传入 `superagentHost`。**顶层模块加载与 `activate(api)` 同步执行各有 `2000ms` VM 超时**，切勿在初始化阶段做重型同步计算或阻塞。
- 注入的全局 API：
  - `superagentHost`：`{ pluginId, emitBus, emitTrigger, reportTriggerProgress, replyTriggerCommand, onTriggerCommand }`
  - `emitBus(topic, payload)`（未在 `manifest.permissions` 声明 `bus.pub` 时会被宿主静默丢弃，不抛错）
  - `fetch(input, init)`：宿主代理包装，仅支持 `method`/`headers`/`body` 与 `res.text()`/`res.json()`/`res.headers.get()`/`has()`；**`init.body` 仅支持 `string`**（非字符串会被丢弃为 `undefined`，JSON 载荷须手动 `JSON.stringify`）
  - `setTimeout` / `clearTimeout` / `setInterval` / `clearInterval`
  - `Buffer`、`URL`、`URLSearchParams`、`TextEncoder`、`TextDecoder`
  - **Worker 内无 `storage` / `fs` API**：持久化须交由前端通过 `sdk.storage` / `sdk.fs` 执行，或通过事件总线与前端协同。
- `require()` 白名单（`SAFE_TIER2_HOST_BUILTINS`，共 10 个纯 JS 内置模块）：
  `buffer`、`events`、`stream`、`string_decoder`、`url`、`util`、`crypto`、`zlib`、`querystring`、`path`。
- **安全红线**（`bundle-security.ts` 词法扫描与 `tier2-worker.ts` 运行期双重拦截）：
  - 严禁 `fs`、`fs/promises`、`child_process`、`net`、`dgram`、`tls`、`http`、`https`、`worker_threads`、`vm`、`inspector`、`module`、`electron`、`koffi`、`.node` 原生插件与 `process.dlopen`。
  - 严禁动态 `import(...)` 与动态 `require(...)`（仅允许静态字面量）。
  - `bundleJs <= 5MB`、`hostCjs <= 5MB`、`assets <= 20MB`；`nativeAddons` 默认禁止导入。

#### 离线打包命令

```sh
pnpm pack:plugin <pluginDir> [--out <file.deskp>] [--entry <rel>] [--host <rel>] [--include-source]
```

打包器自动提取 `bundledDependencies` 与 `externals`、计算规范化 `sha256` 并写入 `superagent-deskp-v2` JSON 包。

> **已知源码限制**：`scripts/superagent-pack.mjs` 当前的 `VALID_MOUNT_MODES` 仅包含 `canvas-widget` / `floating-window` / `overlay` / `headless`，**尚未包含 `edge-dock`**。若需打包 `mountMode: 'edge-dock'` 的 `.deskp` v2 包，需先同步扩展 `scripts/superagent-pack.mjs` 中的 `VALID_MOUNT_MODES`（或核查打包脚本最新状态）。

### 4.3 Tier 0 官方内置插件

1. **宿主服务**：在 `packages/builtin-plugins/src/plugin-<name>/host.ts` 实现 Cordis `Service`，在 `packages/host-kernel/src/types.ts` 声明服务契约，在 `packages/builtin-plugins/src/host.ts` 的 `registerBuiltinHostPlugins(ctx)` 中遵循 `merged.plugins[id]?.enabled` 注册。
2. **热重启兼容**：所有 RPC 统一经 `ctx.gateway.expose()` 注册，总线订阅统一走 `subscribeBus()`，随调用方 fiber 自动注销以兼容 `shell.rebootHost`。
3. **渲染端按角色拆包**：在 `packages/builtin-plugins/src/client/<name>.ts` 暴露细粒度入口，由 `client-shell` 按 10 类 `WindowRole`（含 `tray-popup`）通过 `React.lazy()` 懒加载。
4. **共享包双出口约束**：供渲染端消费的类型与纯函数必须从 `packages/shared/src/client.ts` 导出，严禁把 `zod` 运行时带入渲染端。

---

## 5. Sandbox SDK 与宿主扩展能力配方

### 5.1 `window.superagent`（`props.sdk`）速查

| 命名空间 | 方法 | 所需权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `sdk.storage` | `get(k)` / `set(k, v)` / `remove(k)` / `list()` | 无 | 按 `pluginId` 隔离的 KV 持久化 |
| `sdk.fs` | `read(rel)` / `write(rel, content)` / `list(relDir?)` | `fs.scoped` | 按 `pluginId` 隔离的沙箱文件目录 |
| `sdk.clipboard` | `readText()` / `writeText(text)` | `clipboard.read` / `clipboard.write` | 系统剪贴板文本读写 |
| `sdk.shell` | `openExternal(url)` / `launchApp(target)` | `shell.open` | 打开外部链接或应用 |
| `sdk.os` | `listWindows()` / `focusWindow(hwnd)` | `os.window` | 查询与聚焦外部窗口 |
| `sdk.llm` | `chat(messages, options?)` | `llm.chat` | 调用宿主 LLM 路由 |
| `sdk.bus` | `publish(topic, payload?)` / `subscribe(topic, handler)` | `bus.pub` / `bus.sub` | 跨插件事件总线（返回退订函数） |
| `sdk.dock` | `getState()` / `setPinned(bool)` / `collapse(forceUnpin?)` / `setAutoHidePaused(bool)` / `onStateChange?(h)` | 无 | 仅操控自身 `edge-dock` 抽屉 |
| `sdk.router` | `emitTrigger` / `reportTriggerProgress` / `replyTriggerCommand` / `onTriggerCommand` / `listTriggers` / `getStatus` | 见 §3.2 / §5.4 | 接入多路由触发器与进度快照 |
| `sdk.call` | `call<T>(method, ...args)` | 视方法而定 | 底层白名单 RPC 通道 |

### 5.2 原生系统子系统（Phase D，无快捷子对象）

`sysNotify.*`、`media.*`、`audio.*`、`quickSettings.*`、`clipboardHistory.*` 需通过 `sdk.call(method, ...args)` 调用（如 `sdk.call('media.getState')`、`sdk.call('audio.setMasterVolume', 0.5)`），同时需满足两个条件：
1. `manifest.permissions` 已声明对应权限并经用户批准；
2. 宿主机 `nativeSystem` 对应子系统开关已开启（默认全部关闭，未开启时返回 `subsystem_disabled`）。

### 5.3 `edge-dock` 顶部贴边抽屉要点

- 宿主 `buildPluginIndexHtml` 会自动监听 `<input>` / `<textarea>` / `<select>` / `contentEditable` 聚焦并上报 `dock.setInputFocused`，防止输入期间抽屉误收起（`?routerDetailView=...` 模式下自动跳过避免串扰）。
- 在内部弹出自定义菜单、颜色选择器或拖拽操作期间，调用 `sdk.dock?.setAutoHidePaused(true)` 保活，完成后恢复 `false`。

### 5.4 路由触发器扩展（`manifest.routerTriggers`）

- 清单声明 `{ name, label, description, events, configSchema, payloadSchema? }`。
- `providerType` 规范名为 `plugin.<pluginId>.<triggerName>`；调用 `emitTrigger` 时传短名 `<triggerName>` 或规范全名均可，宿主 `SandboxHostService` 会校验是否在清单白名单内。
- **L1 声明式进度快照**（`reportTriggerProgress(triggerId, snapshot)`）受 Zod 体积与安全限额约束：
  - `items <= 30`、`steps <= 40`、`detailBlocks <= 8`、`log-tail.lines <= 120`（单行截断 500 字符）、`markdown.content <= 8000` 字符、`actions <= 6`、`url` 仅允许 `http://` / `https://`。
- 通过 `onTriggerCommand(handler)` + `replyTriggerCommand(reqId, result)` 响应宿主命令：`start` / `stop` / `probe` / `snapshot` / `detail` / `action`。

### 5.5 路由查看器 L2 自定义详情视图（`manifest.routerDetailViews`）

- 清单声明 `{ id, target: 'trigger' | 'hook' | 'workspace' | 'router', providerTypes?, title, defaultHeightDip? }`（`defaultHeightDip` 范围 `120–720`）。
- **落地状态**：当前 `AgentRouterService.collectMatchingPluginDetailViews()` 仅对 `target: 'trigger'` 做了接线落地；`hook` / `workspace` / `router` 三个目标目前仅 Schema 契约预留（运行时直接跳过）。
- 宿主通过 `IframeSlot(mode="router-detail")` 携带查询参数 `?routerDetailView=<viewId>` 渲染插件入口（**Tier 2 插件在详情槽位中也统一以 `<IframeSlot>` 渲染**，非 `WebContentsView`）。
- `App.tsx` 注入 `props` 的精确顺序为 `{ ...(req.customProps ?? {}), routerId, triggerId, itemId, snapshot }`（宿主字段在后，不可被 `customProps` 覆盖），且**详情模式不合并 `manifest.propsSchema` 默认值**。
- 前端可通过 `new URLSearchParams(window.location.search).get('routerDetailView')` 区分普通挂件模式与详情视图模式。

### 5.6 Agent 工具扩展（`manifest.agentTools`）

- 清单声明 `{ name, description, inputSchema, risk: 'read' | 'mutate' | 'dangerous', visibility?, timeoutMs? }` 后，`syncPluginAgentTools` 会自动注册为 `plugin.<pluginId>.<toolName>`。
- **重要边界**：当前 `packages/builtin-plugins/src/plugin-agent/tool-registry.ts` 执行该工具时，会查找并调用宿主 Cordis RPC `plugin.<pluginId>.tool.<toolName>`。因此纯动态沙箱插件若没有配对的宿主侧 RPC 处理器，调用时会返回未注册错误；声明前务必确认宿主侧是否已注册对应处理器。

---

## 6. 沙箱视觉与 CSP 约束

- **不可使用 `desk-*` 组件类**：沙箱拿不到宿主 `styles.css`，全部布局与样式一律使用 `:root` 变量 `var(--desk-*)` + 内联 `style`。
- **可用变量真源**：`protocol.ts` 自动注入 `THEME_PRESETS` + `THEME_STATIC_TOKENS` + `THEME_COMPAT_ALIASES` 以及 `ICON_COLOR_CSS`（lucide 图标自动继承规范语义色）；主题切换时仅覆盖外观 token。
- **扁平化设计规则**（详阅 `.agents/skills/ui-appearance/SKILL.md`）：
  - 纯色不透明表面，无渐变、无 `backdrop-filter` / 模糊、无彩色光晕、无裸硬编码色值。
  - 圆角 4 档：`var(--desk-radius-xs)`（6px）/ `var(--desk-radius-sm)`（8px）/ `var(--desk-radius)`（10px，卡片档）/ `var(--desk-radius-lg)`（14px）。**注意：不存在 `--desk-radius-md`**。
  - 排版与数字：数字统一 `fontVariantNumeric: 'tabular-nums'`，字重仅 `400 / 500 / 600`。
- **CSP 边界**（`BASE_CSP`）：`default-src 'none'`、`script-src 'self' 'unsafe-inline' plugin:`、`style-src 'self' 'unsafe-inline' plugin:`、`img-src 'self' data: blob: plugin: https:`、`font-src 'self' data: plugin:`、`connect-src 'self' plugin: https: http://localhost:* http://127.0.0.1:*`。禁止依赖外链 CDN 脚本。

---

## 7. 常见坑与验证流程

### 常见坑清单
1. **单 React 实例不变量**：手动打包或自定义配置时务必将 `react` / `react-dom/client` / `lucide-react` 指向 `plugin://shared-runtime/*.js`，否则 Hooks 上下文会报错。
2. **Tier 1 禁相对导入**：哪怕拆成 `./utils.ts` 也会 JIT 编译失败，必须内联单文件；需要多文件或第三方 npm 包请升级为 Tier 2 `.deskp` v2。
3. **动态 `import()` / `require()` 被拦截**：`bundle-security.ts` 静态词法扫描会直接拒绝非静态字面量参数。
4. **Tier 2 心跳熔断与资源清理**：主渲染线程阻塞死循环会被看门狗熔断；`useEffect` 卸载时务必清理 `setInterval` / `setTimeout` 与 `sdk.bus.subscribe` 退订函数。
5. **保留命名空间**：第三方插件禁止 `id` 以 `builtin.` 开头或声明 `builtin: true`。
6. **`agentTools` 宿主机 RPC 依赖**：见 §5.6，避免声明无法执行的空壳工具。
7. **`superagent-pack.mjs` 与 `edge-dock`**：见 §4.2 注意事项。
8. **误把后台轮询写进 Tier 1 `hostJs`**：`runTier1HostScript` 在运行期不会自动调用，后台任务须使用 Tier 2 `src/host.ts`。
9. **Tier 2 `host.ts` 隐性限制**：顶层与 `activate` 同步执行各有 `2000ms` 超时；`fetch` 的 `init.body` 非字符串会被丢弃；Worker 无 `storage`/`fs`；未声明 `bus.pub` 时 `emitBus` 会被宿主静默丢弃。

### 验证命令

```sh
# 打包 Tier 2 .deskp v2 插件
pnpm pack:plugin <pluginDir>

# 插件化、沙箱与预构建包测试
pnpm vitest run tests/sandbox-and-os-bridge.test.ts tests/phase7-prebuilt-bundle.test.ts tests/phase6-pluginization.test.ts

# 扁平化 UI 守护（涉及 packages/*/src 改动时必跑）
pnpm vitest run tests/flat-ui-guard.test.ts

# 类型检查与全量测试
pnpm typecheck && pnpm test
```
