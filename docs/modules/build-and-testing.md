# 构建、打包、运行数据与测试参考

[← 返回架构总览](../README.md)

## 一、构建体系总览

根 `package.json`（[`../../package.json`](../../package.json)）定义了核心开发与构建命令：

| 命令 | 执行流程 | 主要产物 |
| :--- | :--- | :--- |
| `pnpm dev` | `build:shared-runtime` → `build:native-hook` → `build:native-core` → `electron-vite dev` | 启动热开发桌面壳 |
| `pnpm build` | `build:shared-runtime` → `build:native-hook` → `build:native-core` → `electron-vite build` → `build:mobile` | `out/*` + `packages/mobile-app/dist` |
| `pnpm build:native-core` | `node scripts/build-native-core.mjs` | `out/native/sa-native-core.exe`（`release-daemon`）与 `out/native/sa-inproc-shim.node`（`release`, `panic="unwind"`） |
| `pnpm build:apk:arm64` / `build:apk` / `build:apk:debug` | `node scripts/build-apk.mjs <mode>` | `artifacts/superagent-mobile-*.apk` |
| `pnpm typecheck` | 分别执行 `tsconfig.node.json`、`tsconfig.web.json`、`packages/mobile-app/tsconfig.json` 无输出检查 | 类型校验结果 |
| `pnpm test` | `vitest run` | 全量单元/集成测试报告 |
| `pnpm smoke` | `node scripts/run-smoke.mjs`（注入 `SUPERAGENT_SMOKE_TEST=1`） | 冒烟启动验证 |
| `pnpm pack:plugin` | `node scripts/superagent-pack.mjs` | 离线 `.deskp` v2 预构建包 |

根目录同时提供 Windows 便捷批处理入口 `build.bat` 与 `build-apk.bat`。

---

## 二、`electron.vite.config.ts` 关键设计

配置文件见 [`../../electron.vite.config.ts`](../../electron.vite.config.ts)：

1. **三端产物**：
   - `main`：入口 `packages/host-kernel/src/bootstrap.ts` → `out/main/bootstrap.js`（CJS，外部化 `electron`、`esbuild`、`bufferutil`、`utf-8-validate`；Phase B 已移除 `koffi`，改经 `createRequire` + `resolveUnpackedPath` 动态加载 `out/native/sa-inproc-shim.node`）。
   - `preload`：开启 `isolatedEntries: true`，独立产出 `out/preload/shell-preload.cjs` 与 `out/preload/sandbox-preload.cjs`。
   - `renderer`：根目录 `packages/client-shell` → `out/renderer/`。
2. **别名差异**：
   - Node / Preload 侧 `@superagent/shared` 指向 `packages/shared/src/index.ts`。
   - Renderer 侧 `@superagent/shared` 指向 `packages/shared/src/client.ts`（剔除重型 `zod` Schema）。
3. **自定义 Vite 插件**：
   - `buildIsolatedTier2Worker()`：通过 `esbuild` 将 `packages/host-kernel/src/workers/tier2-worker.ts` 打包为独立自包含单文件 `out/worker/tier2-worker.js`，便于打包 `app.asar` 时仅解包最小目录至 `app.asar.unpacked/out/worker`。
   - `stripLegacyKatexFonts()`：剔除 KaTeX 冗余 `.woff` / `.ttf` 字体资产与 `@font-face` 回退源（Electron/Chromium 仅需 `.woff2`），缩减约 600 KB 体积。

---

## 三、`scripts/` 工具脚本清单

| 脚本 | 职责 |
| :--- | :--- |
| `build-shared-runtime.mjs` | 使用 `esbuild` 构建 `out/shared-runtime/`（将 React 19、`react/jsx-runtime`、`react-dom/client`、`lucide-react` 转为静态 ESM 共享模块，供 Tier 1/2 沙箱 `plugin://shared-runtime/*` 加载）。 |
| `build-native-hook.mjs` | 编译 `packages/host-kernel/native/key-hook.c`、`win-launcher.c` 与 `shell-context.c` 至 `out/native/`（`tray-bridge.c` / `sa-tray-bridge.exe` 已于 Phase D 退役移除）；优先探测 MinGW-w64 `gcc`，未安装时自动回退 MSVC `cl.exe`，两者均缺失时打印告警并跳过。 |
| `build-native-core.mjs` | 双 Profile 构建 `native/` Rust Workspace：`sa-daemon`（`release-daemon`, `panic="abort"`）→ `out/native/sa-native-core.exe`，`sa-inproc-shim`（`release`, `panic="unwind"`）→ `out/native/sa-inproc-shim.node`；自动隔离 MSYS2/MinGW PATH 并经 `vswhere.exe` / VS 目录注入真实 MSVC `link.exe`，未安装 Rust 或非 Windows 时打印告警并跳过。 |
| `superagent-pack.mjs` | 离线打包第三方插件为 `.deskp` v2 Bundle（强制校验 `pluginId`、`mountMode` 并将共享运行时标记为 external）。 |
| `package-release.mjs` | 将构建产物封装为 Windows / macOS / Linux 便携发布压缩包（输出至 `dist/`）。 |
| `build-apk.mjs` | 校验 JDK 21（`ALLOWED_JAVA_MAJORS = new Set([21])`），按统一公式 `major * 1_000_000 + minor * 1_000 + patch` 计算确定性 Android `versionCode`，同步 Web 产物并调用 Gradle 产出 APK。 |
| `run-smoke.mjs` | 在移除 `ELECTRON_RUN_AS_NODE` 并注入 `SUPERAGENT_SMOKE_TEST=1` 的条件下启动 Electron 执行冒烟自检。 |

---

## 四、CI/CD 工作流（`.github/workflows/`）

| 工作流 | 触发方式 | 关键流程 |
| :--- | :--- | :--- |
| [`release.yml`](../../.github/workflows/release.yml) | 推送 `main` 或手动触发（支持 `force`、`skip_mac`） | 读取 `package.json` 版本并检查 Tag/Release 是否已存在；并行在 Windows（含 MSYS2 MinGW-w64）、Linux、macOS（`continue-on-error: true`）执行 `pnpm typecheck` → `pnpm build` → `package-release.mjs`，最终创建 GitHub Release 并上传 `dist/*.zip` 与 `dist/*.tar.gz`。 |
| [`android-apk.yml`](../../.github/workflows/android-apk.yml) | 推送 `v*` Tag 或手动触发（可选 `tag`） | 配置 JDK 21、Android SDK 35 与 Gradle 8.9；Tag/发布构建强校验签名 Secrets（非发布手动构建可回退 debug 签名）；构建 ARM64 与 Universal APK、生成 `SHA256SUMS-android.txt` 并附加至 Release。 |

---

## 五、运行时持久化目录（`userdata/`）

`ConfigPatchService` 与各宿主插件将运行时状态集中落盘至 `userdata/`：

```text
userdata/
├── desk.bundle.yml             # 基础默认配置
├── desk.patch.yml              # 用户与 AI 增量叠加层（覆盖 bundle）
├── desk.patch.yml.bak          # 回滚备份（供看门狗与恢复页使用）
├── layout.scene.json           # Scene Graph 画布挂件几何与主题配置
├── notifications.json          # 路由通知中心活跃与历史持久化（运行时生成）
├── workspace/                  # 内置默认工作区（ws-default），供日常与插件任务直接读写文件
├── dynamic-plugins/            # AI 生成或导入的动态插件源码/bundle/assets
├── storage/                    # 各插件隔离 KV JSON 存储（<pluginId>.json）
├── fs/                         # 各插件受限沙箱文件系统目录
└── agent/
    ├── workspaces.json         # 工作区元数据
    ├── routers.json            # 路由 Agent 配置
    ├── triggers.json           # 触发器实例配置
    ├── trigger-state.json      # 触发器运行游标与状态
    ├── router-dispatches.json  # 跨会话/跨路由派发记录
    ├── usage.json              # 模型 Token 用量统计
    ├── provider-discovery-cache.json # 模型发现缓存
    ├── memory.json             # 20 行硬上限长期记忆（按需生成）
    ├── skills/                 # 自定义路由 SKILL.md 目录（按需热加载）
    ├── attachments/            # 会话图片附件（按 sessionId 分目录）
    └── sessions/               # index.json 与单会话 <sessionId>.json
```

---

## 六、测试与类型检查体系

- **类型检查配置**：
  - `tsconfig.node.json`：覆盖 `shared`、`preload`、`host-kernel`、`builtin-plugins` 宿主/共享侧、`remote-protocol`、`remote-relay`、`remote-client`、`tests`、`electron.vite.config.ts`、`vitest.config.ts`。
  - `tsconfig.web.json`：覆盖 `client-shell`、`builtin-plugins` 客户端组件、`shared`（映射到 `src/client.ts`）、`remote-protocol`、`remote-client`。
  - `packages/mobile-app/tsconfig.json`：覆盖移动端应用。
- **Vitest 配置（[`../../vitest.config.ts`](../../vitest.config.ts)）**：
  - `environment: 'node'`、`testTimeout: 15000`，匹配 `packages/**/*.test.ts` 与 `tests/**/*.test.ts`。
  - `HostRuntimeDeps` 支持 `disableWin32Mutations`（Vitest 环境默认禁用对宿主机真实 Win32 窗口/任务栏/AppBar 的修改，防止干扰开发者桌面）。
- **测试文件领域分布（`tests/`）**：
  - **微内核、配置、沙箱与包发布**：`host-cordis-kernel.test.ts`、`jit-and-ai-healing.test.ts`、`sandbox-and-os-bridge.test.ts`、`native-core-transport.test.ts`、`phase-d-native-system.test.ts`、`phase6-pluginization.test.ts`、`phase7-prebuilt-bundle.test.ts`、`package-release.test.ts`、`perf-review-regressions.test.ts`。
  - **桌面画布、窗口管理、多屏与交互**：`shared-scene.test.ts`、`fuzzy-search.test.ts`、`spotlight-and-tiling.test.ts`、`window-layout-manager.test.ts`、`window-switcher.test.ts`、`launchpad-navigation.test.ts`、`multi-monitor-foundation.test.ts`、`multi-monitor-wm.test.ts`、`multi-window-process-groups.test.ts`、`phase10-agent-deck.test.ts`、`phase11-file-explorer.test.ts`、`phase12-edge-dock.test.ts`、`phase23-chat-and-parked-hotkeys.test.ts`、`phase24-dock-topbar-codex.test.ts`、`phase25-multimonitor-dock-visibility.test.ts`。
  - **智体、对话 UI、ACP、多路由、技能与通知**：`phase9-agent.test.ts`、`phase13-agent-router.test.ts`、`phase14-conversation-display.test.ts`、`phase15-agent-settings-appearance.test.ts`、`phase16-router-viewer.test.ts`、`phase17-dsh-acp.test.ts`、`phase18-paseo-tools-usage-commands.test.ts`、`phase19-command-hook-router-memory.test.ts`、`phase20-i18n.test.ts`、`phase21-workspace-tools-router-comm.test.ts`、`phase22-subagent-profiles.test.ts`、`phase26-acp-modes-and-persistent-cache.test.ts`、`phase27-composer-file-mention.test.ts`、`phase28-thought-tool-max-height.test.ts`、`phase29-composer-mode-and-remaining-quota.test.ts`、`phase30-full-markdown-support.test.ts`、`phase30-router-notifications.test.ts`、`phase31-session-multi-agent-tabs.test.ts`、`phase32-image-input.test.ts`、`agent-question-panel.test.ts`、`queue-recovery.test.ts`、`router-skills.test.ts`、`session-switcher.test.ts`。
  - **远程连接与移动端**：`phase32-remote-protocol.test.ts`、`phase32-remote-relay.test.ts`、`phase32-remote-bridge.test.ts`、`phase32-remote-client.test.ts`、`phase32-mobile-app.test.ts`。
