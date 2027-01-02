# 远程协议、零知识中继与 PC 网桥模块参考

[← 返回架构总览](../README.md)

## 一、模块定位与端到端架构

移动端远程连接的服务端与协议层由三个高度解耦的模块构成：

- **`packages/remote-protocol`（`@superagent/remote-protocol`）**：跨平台端到端加密与帧协议库（依赖 `@noble/ciphers`、`@noble/curves`、`@noble/hashes`、`zod`、`@superagent/shared`）。
- **`packages/remote-relay`（`@superagent/remote-relay`）**：可自托管的零知识 WebSocket 盲转发中继（支持 Node.js/Docker 与 Cloudflare Durable Objects）。
- **`packages/builtin-plugins/src/plugin-remote-bridge`**：PC 端宿主网桥插件（提供 `ctx.remoteBridge`、`remoteBridge.*` RPC 与设置页 `RemoteBridgeSettingsTab`）。

```mermaid
sequenceDiagram
  participant Mobile as mobile-app (remote-client)
  participant Relay as remote-relay (可选盲转发)
  participant Bridge as PC plugin-remote-bridge
  participant Agent as ctx.agent / ctx.agentRouter / ctx.notifications

  Note over Mobile,Bridge: 1. 扫码导入配对 URI (superagent://pair#...)
  alt 局域网 / Tailscale 直连
    Mobile->>Bridge: WebSocket 直连 (DirectWsServer)
  else 零知识中继
    Bridge->>Relay: 注册 rt-<52> 路由 (原像鉴权头)
    Mobile->>Relay: 连接同 rt-<52> 路由
  end
  Note over Mobile,Bridge: 2. Noise_NK_25519_ChaChaPoly_SHA256 握手
  Mobile->>Bridge: Noise NK 握手消息 (固定 prologue)
  Bridge->>Mobile: 握手完成并下发随机挑战 nonce
  Mobile->>Bridge: Ed25519 设备签名 AuthEnvelope
  Bridge->>Bridge: 验证已配对设备与权限集
  Note over Mobile,Bridge: 3. 分片加密记录传输 (单帧上限 16 MiB)
  Mobile->>Bridge: 订阅目录 / 时间线或发起受限 RPC
  Bridge->>Agent: 经 acl.ts 9 项语义权限校验后转发
  Bridge-->>Mobile: 节流目录快照 + 48ms 合并时间线事件
```

---

## 二、`@superagent/remote-protocol`

```text
packages/remote-protocol/src/
├── index.ts                # 导出协议、加密、鉴权、帧与权限类型
├── encoding.ts             # UTF-8、拼接、随机字节、常量时间比较、Base64/Base64Url
├── noise/
│   ├── index.ts            # Noise_NK_25519_ChaChaPoly_SHA256 握手与 X25519 密钥派生
│   ├── cipher-state.ts     # ChaCha20-Poly1305 AEAD 状态（TAG=16B，MAX_MSG=65535B）
│   └── symmetric-state.ts  # 握手哈希与 HKDF 链状态
├── protected-records.ts    # 分片加密记录编解码（单帧上限 16 MiB）
├── secure-channel.ts       # Initiator/Responder SecureChannel 封装（prologue=superagent-remote-e2ee/1）
├── device-auth.ts          # Ed25519 设备密钥生成与挑战签名（域分隔 superagent-remote-auth/1）
├── route-auth.ts           # 中继自证路由 ID（rt-<52>）原像派生与常量时间校验
├── pairing-uri.ts          # superagent://pair# (v=1) 构建与解析
├── frames.ts               # AuthEnvelope / RemoteFrame / 目录快照与增量（含 openPaneCount?）/ 时间线游标（含 panes?）
└── schemas.ts              # 对应全部帧、权限枚举、SessionPaneSummaryRemoteSchema 与 AgentPaneEventSchema 的 Zod 校验器
```

- **加密原语**：完全基于纯 JS `@noble/*` 实现，可在 Node.js、Browser、Capacitor WebView 与 Cloudflare Workers 无缝运行。
- **路由原像鉴权（`route-auth.ts`）**：PC 宿主持有随机 `secret`，仅向中继公开派生后的 `rt-<52>` 路由 ID；注册服务端连接时通过原像鉴权头证明持有权，防止第三方抢占路由。

---

## 三、`@superagent/remote-relay`

```text
packages/remote-relay/
├── Dockerfile              # 自托管容器镜像
├── docker-compose.yml      # 一键部署配置
├── wrangler.toml           # Cloudflare Workers + Durable Object 配置
└── src/
    ├── index.ts            # 导出 core / node-server / cloudflare-worker
    ├── core.ts             # 零知识路由核心（RELAY_PROTOCOL_VERSION='2'）
    ├── node-server.ts      # 基于 ws 的 Node.js HTTP/WS 中继服务
    ├── cli.ts              # Node 命令行启动入口
    └── cloudflare-worker.ts # CF Workers 入口与 RelayDurableObject
```

`core.ts` 只根据路由 ID 盲转发二进制/文本密文帧，不持有任何解密私钥，内置以下保护参数：

| 常量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DEFAULT_MAX_CLIENTS_PER_ROUTE` | `16` | 单条路由允许同时接入的移动端上限 |
| `DEFAULT_MAX_FRAME_BYTES` | `2 MiB` | 单条中继帧大小限制 |
| `DEFAULT_BACKPRESSURE_HIGH_WATER_BYTES` | `8 MiB` | 慢消费者背压高水位线 |
| `DEFAULT_EARLY_BUFFER_MAX_FRAMES` / `BYTES` | `200` / `4 MiB` | PC 尚未上线前允许短暂缓存的早到帧上限 |

---

## 四、`plugin-remote-bridge`（PC 端宿主网桥）

```text
packages/builtin-plugins/src/plugin-remote-bridge/
├── index.ts                    # 模块聚合导出
├── service.ts                  # RemoteBridgeService（ctx.remoteBridge + remoteBridge.* RPC）
├── ws-server.ts                # DirectWsServer（背压 8 MiB、载荷上限 16 MiB）与端点发现
├── relay-client.ts             # RelayBridgeClient（对接 remote-relay 维持长连与自动重连）
├── device-store.ts             # RemoteDeviceStore（主机密钥、路由秘钥、邀请与设备列表）
├── acl.ts                      # 9 项语义权限白名单、禁止前缀与 dispatchRemoteRpc 路由
├── directory-aggregator.ts     # buildRemoteDirectorySnapshot（聚合工作区/会话组/路由/通知）
├── timeline-projector.ts       # TimelineProjector、字节预算裁剪、48ms 合并与幂等缓存
├── qr-svg.ts                   # 基于 uqr 的配对二维码 SVG 路径生成
└── RemoteBridgeSettingsTab.tsx # 设置页「远程连接」管理标签页
```

### 设置页交互（`RemoteBridgeSettingsTab.tsx`）

- 配对邀请：宿主限制最多 5 个有效邀请，界面只保留最新一张；新建前先 `cancelPairingInvite` 作废本地已知（含 `localStorage` 记住的上一个 `inviteId`，不落盘 URI / 令牌）的旧邀请，避免触顶后无法取消；活跃邀请期间检测到新设备即标记邀请已使用。
- 吊销设备、关闭总开关、轮换路由密钥均二次确认（`settings-ui.tsx` 的 `ConfirmDialog`）；设备权限勾选为乐观更新 + 失败回滚，请求期间禁用该设备的复选框。
- `getConfig` / `getStatus` / `listDevices` 改 `Promise.allSettled` 逐项应用，区分「加载失败」与「暂无设备 / 已关闭」；保存计数用计数器而非布尔，端口与监听地址本地校验（不再静默改写）；「允许局域网直连」直接绑定 `config.allowLanDirect`。
- 已知缺口（需宿主侧配合）：没有「列出有效邀请」接口；`rotateRelayRoute` 不作废已有邀请；`revokeDevice` / `cancelPairingInvite` 只返回 boolean；触顶等错误为硬编码中文。

### 安全与 ACL 机制（`acl.ts`）

- 默认关闭（`DEFAULT_REMOTE_BRIDGE_CONFIG.enabled = false`），需用户在设置页主动开启。
- **硬性黑名单前缀（`FORBIDDEN_RPC_PREFIXES`）**：拦截 `config.`、`wm.`、`os.`、`sandbox.`、`explorer.`、`remoteBridge.`、`shell.`、`scene.`、`storage.`、`fs.`、`gateway.`、`bus.`、`desktop.`。
- **硬性黑名单方法（`FORBIDDEN_RPC_EXACT`）**：拦截 `agent.pickDirectory/pickFiles/pickImages`、`agent.updateConfig`、`agent.createExternalMcpToken/revokeExternalMcpToken`、`agent.getPluginSource`、`agent.reportTrialResult`、`agent.replaceMemories`、`agent.setFocusedSession`。
- **白名单语义权限**：按 `@superagent/shared` 中 9 项 `REMOTE_PERMISSIONS` 校验每一次远程 RPC 调用，默认关闭 `desktop.control`。
- **`deck.control` 智能叠加拒止**：`REMOTE_RPC_ALLOWLIST` 登记 `deck.control`（需 `desktop.control`，`device-store.ts` 默认仍不授予外部设备）；当宿主处于 `smart-overlay` 模式时返回结构化拒止 `{ ok: false, error: '当前处于智能叠加模式，不干预外部窗口排布' }`，其余会话/多 Agent 页签/动态分栏/路由查看器/通知中心能力 100% 保持可用。
- **会话动态分栏 11 项 RPC 白名单（均无需 `desktop.control`，按 `assertSessionKindPermission` 路由）**：
  - 读（`sessions.read` / `router.read` · 3 项）：`agent.listSessionPanes`、`agent.getSessionPane`（强制 `PANE_REMOTE_BUDGET_BYTES = 512 KiB` 裁剪与 `fileIndex` 分片）、`agent.readPaneAsset`（`maxEdgePx` 钳制 `[64, 1600]`，经 `HostRuntimeDeps.resizeImageForRemote` 降采样，小 GIF/透明 PNG `<= ~900 KiB` 零重编码保真）。
  - 写（`sessions.write` / `router.operate` · 8 项）：`agent.openSessionPane`（经 `SessionPaneOpenInputSchema` 校验）、`agent.openSessionFilePane`（服务端 `ScopeGuard` 校验工作区边界，越界拒收 `PATH_OUT_OF_WORKSPACE`）、`agent.closeSessionPane`、`agent.closeAllSessionPanes`、`agent.reorderSessionPanes`、`agent.refreshSessionPane`（服务端污点校验，拒读透传 `UNTRUSTED_LOCAL_READ_FORBIDDEN`）、`agent.setSessionPanePinned`、`agent.restoreSessionPane`；`getSessionPane`、`readPaneAsset` 与 `refreshSessionPane` 继续硬拒客户端传入 `path`/`filePath`/`cwd`/`workspacePath`/`rootPath`。
- **子路由编排 5 项 RPC 白名单与只读守卫（Phase 35）**：
  - 读（`router.read`）：`router.listRouterSessions`。
  - 写（`router.operate`）：`router.ensureSession`、`router.archiveSubrouter`、`router.restoreSubrouter`（经 `RestoreSubrouterInputSchema` 校验并透传 `clampToParent` / `scope` / `toolPolicy` / `approvalPolicy` / `limits`）、`router.setStatusBrief`；`router.archiveSession` 增加所属路由只读守卫，当目标会话归属 `archived: true` 子路由时拒返 `SUBROUTER_ARCHIVED`。
- **设备吊销**：撤销已配对设备时以关闭码 `DEVICE_REVOKED_CLOSE_CODE = 4001` 立即断开活跃会话；鉴权超时为 `15_000ms`。

### 状态投影与性能控制

- **`directory-aggregator.ts`**：监听 `agent:*`、`router:*`、`notifications:state` 等事件，在 `service.ts` 内以 `150ms` 节流推送工作区、会话组（复用了 `buildSidebarSessionItems`、`RemoteSessionSummary.openPaneCount?`）、路由条目（`routers[].summary` 直接透传 `parentRouterId`、`parentRouterName`、`archived`、`archivedAt`、`effectiveEnabled`、`childRouterIds` / 计数、`selfRunStatus`、`statusBrief` 与 `lastSessionPreview`）与通知计数。
- **`timeline-projector.ts`**：
  - 字节预算裁剪：`TOOL_CALL_BUDGET_BYTES = 64 KiB`、`MESSAGE_BUDGET_BYTES = 256 KiB`、`EVENT_BUDGET_BYTES = 256 KiB`、`PANE_REMOTE_BUDGET_BYTES = 512 KiB`、`TIMELINE_FETCH_BUDGET_BYTES = 1 MiB`（单次 `timeline.fetch` 总消息预算，严格低于 Relay 2 MiB 单帧硬上限）。
  - `StreamEventCoalescer` & `PaneEventCoalescer`：以 `48ms` 窗口合并流式增量与分栏 `appendDelta` 事件（分栏超 `256 KiB` 降级 `payloadDeferred: true`）；`TimelineProjector.fetch` 在 `freshness: 'current'` 与 `'behind'` 双分支均并行附带 `panes?` / `recentlyClosedPanes?`。
  - `RemoteBridgeService.handleGatewayEvent`：处理 `agent:pane-event` 时未订阅亦同步调用 `timelineProjector.bumpSeq`，仅向已订阅且具对应读权限的连接转发（`fanOutPaneEvent`），遇 `pane-opened`/`pane-closed` 触发目录广播。
  - `IdempotencyCache`：`10 分钟` 幂等缓存（`IDEMPOTENCY_TTL_MS`），防止断线重连导致重复发送消息。

### 宿主端管理 RPC（`remoteBridge.*`）

`getStatus`、`getConfig`、`updateConfig`、`createPairingInvite`、`cancelPairingInvite`、`listDevices`、`updateDevicePermissions`、`revokeDevice`、`rotateRelayRoute`、`listAdvertisedEndpoints`。

---

## 五、相关设计文档与测试

- [`./remote-client-and-mobile.md`](./remote-client-and-mobile.md) — 客户端 SDK 与 Android APK
- [`../17-移动端远程连接与APK客户端架构.md`](../17-移动端远程连接与APK客户端架构.md)
- [`../20-聊天界面Agent动态分栏展示方案.md`](../20-聊天界面Agent动态分栏展示方案.md)
- [`../../tests/phase32-remote-protocol.test.ts`](../../tests/phase32-remote-protocol.test.ts)
- [`../../tests/phase32-remote-relay.test.ts`](../../tests/phase32-remote-relay.test.ts)
- [`../../tests/phase32-remote-bridge.test.ts`](../../tests/phase32-remote-bridge.test.ts)
- [`../../tests/phase33-session-dynamic-panes.test.ts`](../../tests/phase33-session-dynamic-panes.test.ts)
- [`../../tests/phase35-subrouters.test.ts`](../../tests/phase35-subrouters.test.ts)
