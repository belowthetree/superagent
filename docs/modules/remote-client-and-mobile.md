# 远程客户端 SDK 与移动端 APK 模块参考

[← 返回架构总览](../README.md)

## 一、模块定位与依赖

远程消费端由无 UI 的连接 SDK 与 Android APK 壳应用两层构成：

- **`packages/remote-client`（`@superagent/remote-client`）**：纯 TypeScript 远程连接客户端 SDK（依赖 `@superagent/shared`、`@superagent/remote-protocol`），可运行于 Browser、Capacitor WebView 或 Node.js 测试环境。
- **`packages/mobile-app`（`@superagent/mobile-app`）**：基于 Capacitor 7 + React 19 + Vite + Tailwind CSS v4 的 Android 优先客户端（依赖 `@superagent/shared`、`@superagent/remote-protocol`、`@superagent/remote-client`）。

---

## 二、`@superagent/remote-client`

```text
packages/remote-client/src/
├── index.ts              # 聚合导出
├── client.ts             # RemoteClient 状态机、重连、订阅管理（含 onPaneEvent 与 AgentPaneEventSchema.safeParse 帧路由）与统一 RPC 调用
├── connection-race.ts    # 直连与中继错峰竞速建连（RemoteAuthError / buildRelayClientUrl）
├── transport.ts          # WebSocketLike 适配、端点分类与 RawTransport 包装
├── heartbeat.ts          # HeartbeatMonitor（心跳保活与前台唤醒探测）
├── directory-store.ts    # DirectoryStore（远端目录快照与增量同步）
├── timeline-store.ts     # TimelineStore（按会话维护消息流、panes?/recentlyClosedPanes?、现代宿主权威清空、applyPaneEvent 与游标）
└── storage.ts            # StoredHostProfile 与可插拔 RemoteClientStorage 接口
```

### 核心建连与保活参数

| 模块 | 关键常量 / 默认值 | 说明 |
| :--- | :--- | :--- |
| `connection-race.ts` | `DEFAULT_DIRECT_TIMEOUT_MS = 2500` | 局域网 / Tailscale 直连探测超时 |
| `connection-race.ts` | `DEFAULT_RELAY_STAGGER_MS = 400` | 直连启动 400ms 后错峰拉起中继候选连接 |
| `connection-race.ts` | `DEFAULT_RELAY_TIMEOUT_MS = 8000` | 中继连接建立超时 |
| `heartbeat.ts` | `DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000` | 常态心跳间隔 |
| `heartbeat.ts` | `DEFAULT_HEARTBEAT_TIMEOUT_MS = 5_000` | 心跳超时阈值 |
| `heartbeat.ts` | `DEFAULT_FOREGROUND_PROBE_WINDOW_MS = 5_000` / `ATTEMPTS = 2` | 切回前台时的快速探测窗口与重试次数 |

---

## 三、`@superagent/mobile-app`

```text
packages/mobile-app/
├── package.json
├── capacitor.config.ts               # appId: com.superagent.mobile, webDir: dist, androidScheme: https
├── vite.config.ts
├── tsconfig.json
├── index.html
├── src/
│   ├── main.tsx
│   ├── styles.css
│   ├── App.tsx                       # 主壳（4 大 Tab + ChatScreen / RouterDetailScreen + DeepLink）
│   ├── components/
│   │   ├── WorkspacesTab.tsx         # 工作区与多 Agent 会话组列表
│   │   ├── RoutersTab.tsx            # 路由 Agent 列表与状态摘要
│   │   ├── ActivityTab.tsx           # 待审批、待提问与通知活动中心
│   │   ├── HostsTab.tsx              # 已配对主机管理、通道状态与诊断日志
│   │   ├── ChatScreen.tsx            # 移动端会话流、输入框、常驻分栏按钮/恢复入口、点击文件/Diff 打开与图片发送
│   │   ├── MobilePaneDrawer.tsx      # 底部全高动态分栏抽屉（含 +/空态快速打开、markdown filePath 刷新，零 mermaid）
│   │   ├── RouterDetailScreen.tsx    # 移动端路由查看器（Hook / Working Agent / Progress）
│   │   ├── QrScannerModal.tsx        # 基于 jsqr 的扫码配对弹窗
│   │   ├── ApprovalQuestionCards.tsx # 离座工具审批与提问响应卡片
│   │   ├── ErrorBoundary.tsx         # 屏幕级/消息级扁平错误边界（防白屏回退与重试）
│   │   ├── ToolCallCard.tsx          # 工具调用摘要卡片（文件路径与 Diff 一键分栏打开）
│   │   └── MobileMarkdown.tsx        # Markdown / GFM / KaTeX / 高亮渲染（安全 file link/行内代码点击打开分栏，支持 urlTransform）
│   └── lib/
│       ├── host-manager.ts           # HostManager：多主机管理、日志脱敏与生命周期串联
│       ├── chat-view-model.ts        # 会话时间线视图模型
│       ├── workspace-view-model.ts   # 工作区与会话组视图模型
│       ├── router-view-model.ts      # 路由详情视图模型
│       ├── network-policy.ts         # 明文 ws:// / http:// 私有 CIDR 白名单校验
│       ├── secure-storage.ts         # KeystoreBackedRemoteStorage（对接 Android Keystore）
│       ├── native-bridge.ts          # 前后台、网络变化、DeepLink、通知与保活服务桥接
│       ├── image-compress.ts         # 移动端图片上传前压缩
│       └── version-code.ts           # 与 build.gradle 对齐的 versionCode 计算辅助
└── android/app/src/main/java/com/superagent/mobile/
    ├── MainActivity.kt               # 注册原生插件、安装明文策略 WebViewClient、捕获 DeepLink
    ├── SuperagentKeystorePlugin.kt   # 硬件级 Android Keystore AES-256-GCM 私钥保险箱
    ├── SuperagentForegroundBridgePlugin.kt # 本地高优通知、网络状态监听、权限与 DeepLink 桥接
    ├── SuperagentKeepAliveService.kt # Android 14+ dataSync 前台保活服务
    └── SuperagentNetworkPolicy.kt    # 与 TS network-policy.ts 镜像的 CIDR 安全策略
```

### 安全与原生集成要点

1. **硬件密钥隔离（`SuperagentKeystorePlugin.kt`）**：使用 Android Keystore 生成的 AES-256-GCM 密钥加密存储每台主机的 Ed25519 设备私钥，完全隔离于 WebView `localStorage`。
2. **日志脱敏（`host-manager.ts`）**：`redactSensitiveText()` 自动掩码 `invite=`、`pk=`、`Bearer` 令牌、`apiKey` / `secretKey` / `routeSecret` / `joinToken` / `X-Relay-Join-Token` 等敏感字段。
3. **明文网络围栏（`network-policy.ts` & `SuperagentNetworkPolicy.kt`）**：仅对 `localhost`、`::1`、`.local` / `.lan` / `.home.arpa` / `.ts.net`、RFC1918 局域网与 Tailscale CGNAT 等私有地址放行 `ws://` / `http://`（应用层载荷始终经 Noise `NK` 端到端加密）。
4. **本地保活与通知（`SuperagentKeepAliveService.kt` / `SuperagentForegroundBridgePlugin.kt`）**：不依赖 FCM，通过可选前台 `dataSync` 服务与本地高优通知支持离座审批提醒；`MainActivity.kt` 同时支持扫码或 `superagent://` DeepLink 直达配对/会话。
5. **移动端动态分栏抽屉与返回栈（`MobilePaneDrawer.tsx`、`ChatScreen.tsx`、`MobileMarkdown.tsx`、`ToolCallCard.tsx`、`native-bridge.ts`）**：`ChatScreen` 维护 `sessionIdRef` 与显式徽标空值分层（防多页签切换异步串栏及 `0 || openPaneCount` 遮蔽恢复入口），顶栏右侧常驻分栏触发按钮（`data-mobile-pane-trigger="true"`，活跃分栏 `> 0` 时展示数量徽标，全关且有可恢复历史时额外显示恢复入口）；同时支持点击 `MobileMarkdown` 中的安全文件链接/行内代码路径与 `ToolCallCard` 中的文件路径/Diff 按钮主动打开分栏；`MobilePaneDrawer` 空态与顶部 `+`（`data-mobile-pane-add="true"`）均内置快速打开启动器（`data-mobile-pane-launcher="true"`，调用 `agent.suggestFiles` 检索工作区文件并支持一键打开 Git 工作区/暂存区 Diff）；抽屉 CSS `.m-drawer` 封装于 `@layer components` 并严格走 `--desk-*` token，透传 `onSubscribePaneEvent` 原地消费 `appendDelta`（`markdown`/`code` 零全量 RPC）、按 `${sessionId}\0${paneId}` 在途去重并实施单调 `revision` 守卫；内容区各子组件按 `${sessionId}:${id}` key 重置局部状态，支持 `markdown`（支持 `filePath` 来源刷新、经 `MobileMarkdown` + 不可信外链图 `urlTransform` 拦截，零 `mermaid` 依赖）、`image`（画廊最大并发 `<= 2`、缩略图 `maxEdgePx: 320`、预览/对比 `maxEdgePx: 1600`、纯色底切换与 Blob URL 回收）、`diff`/`code`（仅从 `@superagent/shared` 复用 `session-pane-diff.ts`，初始遵循 `viewMode ?? 'unified'` 并支持 `fileIndex` 懒加载）与 `structured`（JSON/表格/日志）。`resolveMobileBackAction` 接入返回栈优先级：`close-pair-modal` > `close-pane-image-preview` > `close-pane-drawer` > `exit-chat` > `exit-router` > `minimize-app`。
6. **子路由层级展示与已归档只读保护（Phase 35）**：`RoutersTab` 直接从 `@superagent/agent-core/router-tree` 复用 `buildRouterTree` / `formatRouterBriefLine` / `getSubrouterAlertTone`，默认折叠展示两级路由树、单行简要情况与「已归档子路由 (N)」；`RouterDetailScreen` 支持父路由面包屑跳转、`statusBrief` 展示、已归档只读横幅与 `{ clampToParent: true }` 恢复并禁用变更操作；`ChatScreen` 检测所属子路由 `archived: true` 时禁用输入/选图/发送并硬拦 `handleSend`，提供只读横幅与恢复入口。

---

## 四、与上下游模块交互

- **协议层**：[`./remote-bridge-and-protocol.md`](./remote-bridge-and-protocol.md)（共享 `@superagent/remote-protocol` 加密帧与 `plugin-remote-bridge` RPC 契约）。
- **构建与 APK 打包**：[`./build-and-testing.md`](./build-and-testing.md)（`pnpm build:mobile`、`pnpm build:apk*` 与 `.github/workflows/android-apk.yml`）。

---

## 五、相关设计文档与测试

- [`../17-移动端远程连接与APK客户端架构.md`](../17-移动端远程连接与APK客户端架构.md)
- [`../20-聊天界面Agent动态分栏展示方案.md`](../20-聊天界面Agent动态分栏展示方案.md)
- [`../../tests/phase32-remote-client.test.ts`](../../tests/phase32-remote-client.test.ts)
- [`../../tests/phase32-mobile-app.test.ts`](../../tests/phase32-mobile-app.test.ts)
- [`../../tests/phase33-session-dynamic-panes.test.ts`](../../tests/phase33-session-dynamic-panes.test.ts)
- [`../../tests/phase35-subrouters.test.ts`](../../tests/phase35-subrouters.test.ts)
