---
name: module-development
description: 在 superagent 仓库中开发、修改、调试或新增任何模块功能、跨进程 RPC、插件与沙箱、窗口管理、智体与多路由、远程连接/移动端或构建测试时使用。指引动手前先按需阅读 docs/ 下的架构总览、对应模块参考文档与专题设计方案，理清模块边界、跨进程约束、文档同步与验证流程。
---

# 模块开发指引（先读 `docs/` 再动手）

本仓库已在 `docs/` 下维护了完整的**两层架构文档**，动手查源码或改代码前必须先按需阅读对应文档，避免盲搜或破坏跨进程/跨模块约束。

- **现状参考（第一优先级）**：`docs/README.md` + `docs/modules/*.md`（9 篇），严格以当前源码实现为准，说明目录结构、依赖边界、Cordis 服务、RPC/事件契约与对应测试。
- **专题设计方案（按需补读）**：`docs/设计方案.md` 及 `docs/01-*.md` ~ `docs/19-*.md`，记录设计动机、边界条件、验收场景与演进规划。**部分编号含规划态或演进草案，与实现存在差异时一律以 `docs/modules/` + 源码为准**（如 `docs/18` 的落地偏差记在 §9 实施记录）。

## 1. 开发前阅读流程

1. **定界范围**：确认本次任务涉及哪些包、进程（Main / Preload / Renderer / UtilityProcess / Mobile / Relay）或功能专题。**采用渐进式阅读，只读相关的 1–3 篇文档，不要把整个 `docs/` 全量读入上下文。**
2. **先看全局入口（跨模块或首次接触时）**：扫读 `docs/README.md`，确认 Monorepo 依赖图、运行时进程拓扑、Host/Client Cordis 服务清单与 10 类渲染器窗口角色（含 `tray-popup`）。
3. **必读对应 `docs/modules/*.md`**：先读受影响模块对应的参考文档，掌握精确文件路径、导出边界、上下游交互与关联测试文件，再定向读取源码核实细节。
4. **涉及行为规范或新增机制时补读 `docs/01–19`**：例如修改窗口布局、多屏、贴边抽屉、智体/多路由 Hook/记忆/技能、多 Agent 页签、通知中心、远程 ACL、沙箱安全或 Rust 原生底座时，补读对应专题文档了解设计意图与边界条件。
5. **联动专项技能**：
   - 若改动涉及界面视觉、颜色/主题 token、圆角/阴影/排版、图标配色、`desk-*` / `m-*` 组件类或沙箱样式，**同时加载 `.agents/skills/ui-appearance/SKILL.md`（UI Appearance 技能）**。
   - 若改动涉及插件清单（`DeskPluginManifest`）、Tier 0/1/2 沙箱、Sandbox SDK、挂载模式（`canvas-widget` / `edge-dock`）或 `.deskp` 打包，**同时加载 `.agents/skills/plugin-development/SKILL.md`（plugin-development 技能）**。

## 2. 模块与文档路由地图

### 2.1 按源码包 / 目录（必读现状参考）

| 涉及路径 / 模块 | 必读现状文档 | 关联专题（按需补读） |
| :--- | :--- | :--- |
| 跨模块架构、进程拓扑、Cordis 服务、窗口角色 | `docs/README.md` | `docs/设计方案.md`、`docs/01-微内核与配置架构.md` |
| `packages/shared`（类型契约、Zod Schema、布局/多屏/安全纯算法） | `docs/modules/shared.md` | `01`、`02`、`06`、`08`、`18` |
| `packages/preload`（`window.deskHost` / `window.superagent` 桥） | `docs/modules/preload.md` | `01`、`02` |
| `packages/host-kernel`（`bootstrap.ts`、19 个 `services/*`、Tier 1/2 沙箱、`tier2-worker.ts`、`native/*.c`） | `docs/modules/host-kernel.md` | `01`、`02`、`04`、`06`、`10`、`15`、`19` |
| `packages/client-shell`（Client Cordis、10 类窗口角色路由与懒加载、`compositor/*`、恢复页） | `docs/modules/client-shell.md` | `01`、`03`、`06`、`18` |
| `packages/builtin-plugins` 骨架与桌面插件（`host.ts`、`client/*`、WM、切换器、文件浏览器、Spotlight、Launchpad、顶栏、壁纸、示例挂件） | `docs/modules/builtin-plugins.md` | `02`、`03`、`04`、`08`、`09` |
| `plugin-llm-router` & `plugin-agent`（LLM 路由、ReAct/ACP/Codex、双向 MCP、`router/`、`router-viewer/`） | `docs/modules/agent-and-router.md` | `07`、`11`、`12`、`13`、`14`、`15`、`16` |
| `packages/remote-protocol`、`packages/remote-relay`、`plugin-remote-bridge`（Noise `NK`、零知识中继、PC 网桥与 ACL） | `docs/modules/remote-bridge-and-protocol.md` | `17` |
| `packages/remote-client`、`packages/mobile-app`（竞速连接 SDK、Capacitor 7 Android APK 与 Kotlin 原生扩展） | `docs/modules/remote-client-and-mobile.md` | `17`、`18` |
| `scripts/`、`tests/`、`userdata/`、`electron.vite.config.ts`、`.github/workflows/` | `docs/modules/build-and-testing.md` | `02`、`05` |

### 2.2 按功能专题快速直达（`docs/01–19`）

| 领域 | 专题文档 |
| :--- | :--- |
| 微内核、配置叠加与插件体系 | `docs/01-微内核与配置架构.md` · `docs/02-插件体系与预构建Bundle.md` · `docs/05-实施路线与演进规划.md` |
| 画布合成、窗口管理与多屏 | `docs/03-桌面合成器与交互体验.md` · `docs/04-窗口管理与OS底层接管.md` · `docs/06-多显示器屏幕支持.md` · `docs/19-Rust原生底座与Windows外壳深度接管方案.md` |
| 智能优先、文件浏览器与贴边 | `docs/08-智能优先模式.md` · `docs/09-文件浏览器插件.md` · `docs/10-边缘贴边挂载与下拉插件.md` |
| 智体、多路由、Hook、技能与通知 | `docs/07-智体Agent架构.md` · `docs/11-路由Agent与触发器架构.md` · `docs/12-路由Agent查看器与进度扩展架构.md` · `docs/13-指令Hook与总控路由长期记忆策略.md` · `docs/14-路由Agent技能系统与工具使用指引.md` · `docs/15-路由通知中心与顶部下拉通知窗.md` · `docs/16-会话多Agent页签与路由协同管理.md` |
| 移动端远程连接与视觉统一 | `docs/17-移动端远程连接与APK客户端架构.md` · `docs/18-界面视觉统一与扁平化改造方案.md` |

## 3. 跨模块硬约束与常见坑

1. **`@superagent/shared` 双出口边界**：Main / Preload / 测试走 `packages/shared/src/index.ts`（含 `zod` Schema）；Renderer 由 `electron.vite.config.ts` 别名指向 `packages/shared/src/client.ts`（**不含 `zod` 运行时**）。新增供渲染端消费的类型或纯函数必须从 `src/client.ts` 导出，且严禁把 `zod` 校验代码引入 `client.ts`。
2. **单向依赖与运行期装配**：`@superagent/shared` 零 Workspace 依赖；`host-kernel` 仅在 `types.ts` 声明服务契约，由 `bootstrap.ts` 运行期装配 `@superagent/builtin-plugins/host`。禁止引入包间循环依赖。
3. **渲染器按角色拆包**：`client-shell` 按 10 类 `WindowRole`（含 `tray-popup`）通过 `@superagent/builtin-plugins/client/*`（13 个细粒度分包）`React.lazy()` 懒加载，KaTeX 样式仅在 `agent-home` / `agent-panel` 引入；勿把重型依赖或整包入口打进所有窗口。
4. **Cordis 生命周期与热重启**：宿主 RPC 统一经 `ctx.gateway.expose()` 注册、总线订阅经 `subscribeBus()`，随调用方 fiber 自动注销以兼容 `shell.rebootHost` 热重启；事件广播经 `cordis:set-subs` 按窗过滤。变更跨进程协议时同步核对 `packages/shared/src/rpc-protocol.ts`、`packages/preload` 与 `IpcGatewayService`。
5. **沙箱与远程安全边界**：主壳走 `window.deskHost`，Tier 1/2 沙箱走 `window.superagent` 并经 `SandboxHostService` 权限拦截；远程连接受 9 项 `REMOTE_PERMISSIONS` 白名单 ACL 约束（默认关闭 `desktop.control`）。勿绕过校验或私自放宽白名单。
6. **Win32 绑定与测试安全**：Vitest 运行在 `node` 环境，`HostRuntimeDeps` 默认 `disableWin32Mutations` 禁止修改宿主机真实窗口、任务栏与 AppBar；新增 Win32 逻辑必须遵守该开关并经 `OSBridgeService` / `NativeCoreTransport` / `sa-inproc-shim.node` 原生底座（Phase B 已移除 `koffi` 与旧 `os-win32-ffi.ts`）。
7. **配置叠加与持久化**：配置走 `desk.bundle.yml` + `desk.patch.yml` 叠加与原子写盘（保留 `.bak` 供看门狗回滚）；运行时数据集中在 `userdata/`，不要直接改写或提交用户本地运行数据。
8. **界面外观规范**：涉及任何视觉/样式改动，严格遵守 `.agents/skills/ui-appearance/SKILL.md` 及 `tests/flat-ui-guard.test.ts` 守护测试。

## 4. 文档同步约定

改动完成后，确认是否影响了现状文档：

- 新增/删除/重命名模块文件、包依赖、Cordis 服务、窗口角色、RPC 命名空间、配置项、持久化路径、构建脚本或测试域 → **同步更新对应的 `docs/modules/*.md`**（如影响顶层拓扑/清单，一并更新 `docs/README.md`）。
- 落地或有意偏离 `docs/01–19` 某份专题设计方案 → 确保对应 `docs/modules/*.md` 反映真实代码现状，必要时在专题文档实施记录中注明偏差。

## 5. 验证流程

1. **定向单测（快速反馈）**：每个 `docs/modules/*.md` 末尾都列有「相关设计文档与测试」，先跑受影响的用例：
   ```sh
   pnpm vitest run tests/<target>.test.ts
   ```
2. **类型检查与全量测试（跨模块或交付前）**：
   ```sh
   pnpm typecheck
   pnpm test
   ```
3. **构建按需验证**：若改动了共享运行时依赖、`packages/host-kernel/native/*.c`、`electron.vite.config.ts` 或 `packages/mobile-app`，按 `docs/modules/build-and-testing.md` 执行对应构建（`pnpm build` 或 `pnpm build:shared-runtime` / `pnpm build:native-hook` / `pnpm build:mobile`）。

## 6. 反模式

- 不读 `docs/README.md` 与对应 `docs/modules/*.md`，直接全仓盲搜或凭猜测修改架构。
- 一次性把整个 `docs/` 目录全量塞进上下文，而非按路由地图精准读取相关的 1–3 篇。
- 把 `docs/01–19` 中的规划态/草案直接当成已落地现状，未与 `docs/modules/` 和源码交叉核对。
- 改了模块结构、RPC 契约或构建流程却不更新 `docs/modules/*.md`，导致后续开发被过期文档误导。
- 涉及样式修改时跳过 `ui-appearance` 技能，或为图省事绕过双出口/沙箱/ACL 边界。
