# 02. 插件体系与预构建 Bundle 规范

> 返回总览：[`设计方案.md`](./设计方案.md)

## 一、 三级沙箱运行模型

统一 `DeskPluginManifest` 协议下的插件按 `tier` 分配隔离级别（内存数值为常规负载预估）：

| 级别 | 定位 | 前端容器 | 后端执行环境 | 额外开销 |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 0** | 官方核心内置模块 | 宿主同树 React 组件 / 插槽 | 主进程 `hostCtx` Cordis `Service` | ~1–5 MB |
| **Tier 1** | 轻量挂件 / AI 即时生成默认级 | 跨源 `iframe`（`plugin://<id>/index.html`，`sandbox="allow-scripts"`） | 可选 `node:vm` 超时沙箱 | ~5–15 MB |
| **Tier 2** | 重型 / 第三方独立插件 | Electron `WebContentsView` 独立渲染进程 | Electron `utilityProcess` + 心跳看门狗熔断 | ~40–80 MB |

### 内核基座与内置插件边界
- **保留在内核基座（不应插件化）**：`IpcGatewayService`、`ConfigPatchService`、`PluginProtocolService`、`JitCompilerService`、`SandboxHostService`、`OSBridgeService`（含 `sa-key-hook.exe`）、`InspectHostService`、硬件逃生舱、看门狗、`RecoveryApp`、`PermissionModal`、合成器底座。
- **已真正插件化**：`plugin-llm-router`（`ctx.llm`）、`plugin-window-manager`（`ctx.wm`）、`plugin-window-switcher`（`ctx.switcher`）、`plugin-focus-border` / `plugin-snap-preview`、`builtin.clock-note`（Tier 1）、`builtin.tier2-monitor`（Tier 2），以及接通启停开关的 `plugin-launcher`、`plugin-statusbar`、`plugin-wallpaper`。
- **Phase 9 架构收敛（见 [`07-智体Agent架构.md`](./07-智体Agent架构.md)）**：将下线独立的 `plugin-ai-creator` / `AiCreatorPanel` 造物台，统一收敛为官方内置插件 `plugin-agent`（`ctx.agent`），原造挂件/魔改/自愈能力收编为内置 `widget.*` 工具。

---

## 二、 Tier 1 轻量插件：单文件 JIT 与 AI 自愈管线（`.deskp` v1，已实现）

针对“AI 一句话秒级造挂件”，保持**无 `npm/pnpm` 依赖、百毫秒内存编译**（Phase 9 起由统一智体 `ctx.agent` 的 `widget.create` / `widget.modify` / `widget.repair` 工具调用，不再保留独立 AI 造物台面板）：

1. **运行时自省（`desktop_inspect`）**：汇总活跃服务、RPC 方法、总线 Topic、主题 Token 与画布空闲矩形注入 Prompt。
2. **内存 `esbuild` 转译（`JitCompilerService`）**：
   - 将 `source.tsx` 直接在内存中转译为 ESM Bundle 存入 `PluginProtocolService` 内存 Map。
   - 依赖白名单固定重写至宿主 `plugin://shared-runtime/*.js`：`react`、`react-dom/client`、`lucide-react`。
   - 拦截所有 Node / Electron 内置模块、未授权外部包与相对路径导入。
3. **1500ms 试挂载观察窗与自愈循环**：
   - 监听编译错误、`ErrorBoundary`、`window.onerror`、`unhandledrejection`，自动回传报错上下文给 LLM 静默修复（最多 3 次）。
   - 收到 `plugin:mounted` 信号后落盘 `userdata/dynamic-plugins/<id>/` 并在 `desk.patch.yml` 记录 `plugins.<id>: { enabled: true, dynamic: true }`。
4. **当前 `.deskp` v1 格式**：单 JSON 文件，包含 `format: 'superagent-deskp-v1'`、`manifest`、`sourceTsx`、可选 `hostJs`/`bundleJs` 与 `sha256` 校验摘要。

---

## 三、 重型 / 第三方插件：预构建 `.deskp` v2 Bundle 方案（中期规划）

> **核心原则**：借鉴 DSH bundle 的分发思路，但**由插件作者（或离线构建器）预打包好 `bundle.js` + `host.cjs` 放进 `.deskp`**，宿主只负责**声明校验、完整性校验、权限审批与加载**，**依然无需在用户机器上运行 `npm / pnpm install`**。

### 1. 为什么采用“预构建 Bundle”而非运行时安装依赖
- 用户端零 Node.js / pnpm / 网络安装依赖，离线双击导入即用；
- 插件可自由内联 superagent 本体不具备的纯 JS/TS 第三方库（如 `echarts`、`marked`、`codemirror`、日历/图表/协议 SDK）；
- 不同插件自带各自版本的库，**互相零依赖版本冲突**，也不会把桌面壳本体越撑越大；
- 宿主不必暴露包管理器执行权限，安全攻击面大幅收敛。

### 2. 两条分发路径对比

| 维度 | `source-jit`（`.deskp` v1 · 现有） | `prebuilt-bundle`（`.deskp` v2 · 规划） |
| :--- | :--- | :--- |
| **典型场景** | AI 一句话生成挂件、轻量魔改 | 重型/第三方插件、含丰富外部纯 JS 依赖 |
| **运行级别** | Tier 1 为主（可兼容简单 Tier 2） | Tier 2 推荐（独立进程 + 熔断） |
| **外部第三方依赖** | 仅白名单（`react`、`react-dom/client`、`lucide-react`） | **任意纯 JS/TS npm 包**（构建时预打包进 `bundle.js` / `host.cjs`） |
| **是否需要宿主机编译** | 主进程内存 `esbuild`（20–100ms） | **否**（作者/离线构建器已预构建） |
| **是否需要 `npm/pnpm install`** | 否 | **否** |
| **AI 源码级原地魔改** | 支持（保留 `sourceTsx`） | 仅当随包附带可选 `sourceTsx` 时支持 |

### 3. `.deskp` v2 包结构与 Manifest 扩展契约

`.deskp` v2 升级为自包含 JSON（或带静态资源的归档包），核心字段如下：

```ts
export interface DeskpBundleV2 {
  format: 'superagent-deskp-v2'
  exportedAt: number
  manifest: DeskPluginManifest & {
    buildMode: 'source-jit' | 'prebuilt-bundle'
    engines: {
      superagent: string          // 兼容的宿主 SemVer 范围，如 ">=0.1.0 <1.0.0"
      sdkProtocol: number         // 预加载 SDK / RPC 协议主版本，如 1
    }
    externals?: string[]          // 声明外部复用宿主 shared-runtime 的模块，如 ["react", "react-dom/client", "lucide-react"]
    bundledDependencies?: Record<string, string> // 声明已预打包进产物中的第三方库及版本（仅供审计与展示）
    requires?: Record<string, string>            // 声明依赖的其他插件或能力接缝，如 { "ctx.llm": ">=1" }
    nativeAddons?: Array<{        // 可选：原生二进制/Sidecar 显式声明（默认禁止）
      kind: 'sidecar' | 'node-addon'
      name: string
      platform: Array<'win32' | 'darwin' | 'linux'>
      arch: Array<'x64' | 'arm64'>
      sha256: string
    }>
  }
  bundleJs: string                // 预编译前端 ESM 入口（加载于 plugin://<id>/bundle.js）
  hostCjs?: string                // 可选预编译 Tier 2 后端 CJS 入口（运行于 utilityProcess）
  assets?: Record<string, string> // 可选静态资源（如 base64 编码的字体/图标/WASM）
  sourceTsx?: string              // 可选源码（用于审查或开放 AI 局部魔改）
  sha256: string                  // 对规范化 manifest + bundleJs + hostCjs + assets 计算的 SHA-256
  signature?: {                   // 预留：可信发布者签名（Ed25519）
    alg: 'ed25519'
    keyId: string
    sig: string
  }
}
```

### 4. 作者侧 / 离线构建器（`superagent-pack`）规范
1. **前端产物 `bundle.js`（ESM）**：
   - 将插件自身源码及所有第三方纯 JS 依赖打包为单一或带 `assets` 的 ESM 模块；
   - **必须**将 `react`、`react/jsx-runtime`、`react-dom/client`、`lucide-react` 设为 `external` 并重写为 `plugin://shared-runtime/*.js`，保证跨沙箱**单 React 实例不变量**（防止 Hooks 上下文报错）。
2. **后端产物 `host.cjs`（CJS，Tier 2 可选）**：
   - 将后端纯 JS 依赖预打包进 `host.cjs`，目标运行环境为 Electron 内置 Node 版本；
   - 禁止假设用户机上存在全局 `node_modules`。
3. **原生二进制（`.node`）与 Sidecar 管控策略**：
   - **默认拒绝**隐式打包的 `.node` C++/Rust Addon（受 Electron ABI / OS / CPU 架构强绑定，且不受 JS 沙箱约束）；
   - 如确需原生能力，优先采用独立可执行文件 Sidecar（参考本项目 `sa-key-hook.exe` 模式）或显式申报 `manifest.nativeAddons` + 签名与平台/架构哈希校验，经用户在权限弹窗中**二次明确信任**后方可启用。
4. **自动生成声明清单**：
   - `superagent-pack` 从构建 metafile 自动提取 `bundledDependencies` 与 `externals`，计算确定性 `sha256` 并输出 `<id>-<version>.deskp`。

### 5. 宿主侧五步零安装校验与加载流程
导入 `.deskp` v2 时，宿主严格按以下步骤执行，全程不调用任何外部包管理器：

1. **格式与完整性校验**：Zod 校验 `DeskpBundleV2` Schema，重算规范化载荷 `sha256`（不匹配直接拒绝），若存在 `signature` 则验证发布者公钥。
2. **兼容性与依赖声明校验**：
   - 检查 `engines.superagent` 与 `engines.sdkProtocol` 是否匹配当前宿主；
   - 检查 `externals` 是否全部在宿主 `shared-runtime` 提供的白名单内；
   - 检查 `requires` 声明的插件或 Cordis 能力接缝是否已就绪（缺失时拒绝启用并给出可读提示）。
3. **静态安全与资源审计**：
   - 检查 `bundleJs` / `hostCjs` 体积上限与 CSP 兼容性；
   - 若未显式声明 `nativeAddons` 却检出 `.node` 加载或异常二进制载荷，立即拦截。
4. **用户审批确认**：
   - 弹出增强版权限确认框，除展示 `manifest.permissions` 外，额外列出 `bundledDependencies`、`requires` 及是否含 `hostCjs` / `nativeAddons`；明确标注该包为“第三方预构建代码”。
5. **原子落盘与看门狗保护加载**：
   - 跳过 `JitCompilerService`（不重复编译），原子解压写入 `userdata/dynamic-plugins/<id>/`（含 `manifest.json`、`bundle.js`、可选 `host.cjs` 与 `assets/`）；
   - 在 `desk.patch.yml` 追加 `plugins.<id>: { enabled: true, dynamic: true }`（写入前备份 `desk.patch.yml.bak`）；
   - 通过 `ProtocolService` 注册 `plugin://<id>/bundle.js` 与静态资源路由，按 Tier 2 启动独立 `WebContentsView` + `utilityProcess` 并纳入 1500ms 试挂载观察窗与 3000ms 启动看门狗回滚保护。

### 6. 与 v1 的平滑兼容
- `SandboxHostService.importDeskp` 根据 `pkg.format` 自动分流：
  - `'superagent-deskp-v1'` -> 保持现有 `JitCompilerService` 编译路径；
  - `'superagent-deskp-v2'` 且 `buildMode === 'prebuilt-bundle'` -> 走上述五步零安装校验与直接加载路径。
- 两者共享统一的 `userdata/dynamic-plugins/<id>/` 目录、`desk.patch.yml` 启停账本、权限弹窗、KV/Scoped FS 隔离以及看门狗回滚机制。
