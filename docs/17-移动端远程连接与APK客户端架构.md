# 17. 移动端远程连接与 APK 客户端架构

> 返回总览：[`设计方案.md`](./设计方案.md) ｜ 上游依赖：[`01-微内核与配置架构.md`](./01-微内核与配置架构.md)、[`07-智体Agent架构.md`](./07-智体Agent架构.md)、[`11-路由Agent与触发器架构.md`](./11-路由Agent与触发器架构.md)、[`12-路由Agent查看器与进度扩展架构.md`](./12-路由Agent查看器与进度扩展架构.md)、[`15-路由通知中心与顶部下拉通知窗.md`](./15-路由通知中心与顶部下拉通知窗.md)、[`16-会话多Agent页签与路由协同管理.md`](./16-会话多Agent页签与路由协同管理.md)

## 一、 架构目标与已确认决策

本方案为 `superagent` 构建 **Android APK 优先的移动端远程连接体系**，支持手机在局域网、Tailscale、公网反代直连以及无公网 IP / 5G 跨网环境下（经可自托管零知识中继）安全接入电脑端桌面宿主，完整浏览与操控各工作区、多 Agent 会话组页签、路由 Agent（含主路由会话、后台触发会话、受管工作区派发链与三轨查看器）、审批/提问以及路由通知中心。

### 已确认的核心决策

| 编号 | 决策项 | 已确认方案 | 说明 |
| :--- | :--- | :--- | :--- |
| **1** | **移动端框架** | **Capacitor 7 + React 19 + Vite + Tailwind v4** | 与 `superagent` 主仓完全同栈，零 React 版本冲突，直接复用纯逻辑与 Markdown/KaTeX/代码高亮渲染；协议包 `@superagent/remote-protocol` 与状态机包 `@superagent/remote-client` 保持纯 TypeScript、零 UI 依赖，后续如需切换壳层（如 Expo / React Native）仅替换 UI 层 |
| **2** | **远程穿透与零知识中继** | **首期同步交付直连 + 可自托管零知识中继** | 直连（LAN / Tailscale / 反代 `wss://`）与 `@superagent/remote-relay`（支持独立 Node.js / Docker 与 Cloudflare Workers Durable Objects 双部署形态）在首期一并交付；全通道强制 `Noise_NK_25519_ChaChaPoly_SHA256` 端到端加密（零 legacy 降级），并支持直连/中继并行竞速与 Wi-Fi 回切直连热切换 |
| **3** | **移动端权限范围** | **聚焦会话、路由与通知，默认关闭 `desktop.control`** | 严禁裸透传 `IpcGatewayService`；通过 PC 端 `RemoteBridgeService` 白名单代理与显式语义权限隔离「会话/路由/通知」与「桌面窗口操控」，`desktop.control` 默认关闭 |

### 借鉴 Paseo 与 `superagent` 差异化定制

| 维度 | 借鉴 `E:/Project/paseo` 的成熟设计 | 贴合 `superagent` 的差异化定制 |
| :--- | :--- | :--- |
| **网络与端到端加密** | 直连（LAN / Tailscale / `wss://`）+ 零知识中继（Noise `NK` + 单调计数器防重放 + 分块认证记录，v2 控制/按连接数据多路复用） | **从首版即强制 Noise `NK`**，彻底消除 Paseo 为兼容旧版保留的 legacy NaCl `box` 历史包袱与降级面 |
| **中继路由鉴权** | 自证路由 ID（`rt-<52>` base32 SHA-256 preimage 哈希校验）防抢注劫持 | 复用同款自证路由 ID 机制，并增加可选自托管防白嫖环境变量 `RELAY_JOIN_TOKEN`（`X-Relay-Join-Token`），共享同一 `RelayRouterCore` 支撑 Node/Docker 与 CF Workers 双部署 |
| **认证与语义权限** | 一次性过期二维码配对 + 每主机独立设备密钥 + 显式语义权限（非角色名落盘） | **严禁裸透传 `IpcGatewayService`**，新增 `RemoteBridgeService` 白名单代理，将「会话/路由/通知」与「桌面窗口操控（`desktop.control` 默认关闭）」硬隔离 |
| **数据同步与探活** | 显式按需订阅、目录快照/增量、Timeline 游标续接、单条载荷预算裁剪与前台 2×5s 活性探测 | 原生一等建模 `superagent` 特有的 **Workspace + 多 Agent 会话组（`grp-...` 页签）+ Router Agent 三类会话（主路由 / 后台触发 / 受管派发）+ 三轨查看器 + 通知中心** |
| **移动端提醒与构建** | 移动端通知直达会话、确定性 `versionCode` 与 `build-apk.mjs` 一键出包 | 面向国内 Android 直装 APK **不强依赖 Google FCM**，提供可选 Android 14+ `dataSync` 前台保活与本地高优提醒（覆盖 `waiting-approval` 与 `persistent` 路由告警）；采用 Capacitor 7 轻量纯 Gradle 构建，无需 NDK / Hermes |

### 现状盘点与选型根因

1. **宿主事件与网关已高度集中**：[`ipc-gateway.ts`](../packages/host-kernel/src/services/ipc-gateway.ts) 已提供 `addEventSink(sink)` 可无侵入旁路订阅宿主全部广播事件，但 `IpcGatewayService` 本身包含大量桌面特权 RPC（`os.*`、`wm.*`、`config.*`、`sandbox.*` 等），绝不可直接暴露给网络套接字。
2. **安全本地 HTTP 范式已验证**：[`external-mcp-server.ts`](../packages/builtin-plugins/src/plugin-agent/external-mcp-server.ts) 已跑通默认关闭、浏览器 `Origin` 拦截、SHA-256 哈希存储与原子写盘（`writeAtomic`）范式，可供 `RemoteBridgeService` 直接沿用。
3. **核心纯逻辑天然支持零依赖复用**：[`session-groups.ts`](../packages/builtin-plugins/src/plugin-agent/session-groups.ts)（组聚合、页签排序与状态优先级）、[`conversation-model.ts`](../packages/builtin-plugins/src/plugin-agent/conversation-model.ts)（时间线轮次规约与工具块分组）和 [`tool-detail-parser.ts`](../packages/builtin-plugins/src/plugin-agent/tool-detail-parser.ts)（Diff / Shell 解析）均不依赖 Electron / `node:*`，可直接打包进 Capacitor WebView。
4. **桌面侧栏与路由会话的视图缺口**：桌面 [`RouterViewerPanel.tsx`](../packages/builtin-plugins/src/plugin-agent/router-viewer/RouterViewerPanel.tsx) 已覆盖三轨进度、Hook 与触发器详情，但桌面普通侧栏默认隐藏后台触发的 `sessionKind === 'router'` 会话；移动端目录聚合层需显式补齐「主路由会话 + 后台触发/历史路由会话 + 作用域管辖工作区与近期派发链」三段视图。

---

## 二、 总体系统架构与双通道连接拓扑

```mermaid
flowchart TB
  subgraph Mobile["Android 移动端 (APK 优先 · Capacitor 7)"]
    UI["4 主 Tab + 全屏对话页\n工作区 · 路由 · 动态收件箱 · 主机"]
    SDK["@superagent/remote-client\n竞速热切 · 2×5s 探活 · 本地缓存 · 增量合并"]
    CAP["Capacitor 原生能力层\n扫码配对 · Keystore 密钥 · 前台保活通知 · 图片选择"]
    UI <--> SDK
    UI <--> CAP
  end

  subgraph Proto["安全传输与协议层 (@superagent/remote-protocol)"]
    E2EE["Noise_NK_25519_ChaChaPoly_SHA256\n分块认证防重放 + Ed25519 设备挑战认证"]
    DIRECT["直连通道\nLAN / Tailscale / 反代 wss://"]
    RELAY["零知识中继 (@superagent/remote-relay)\nNode/Docker 或 CF Workers · 自证 rt- 路由"]
  end

  subgraph PC["Windows 桌面端 (superagent Electron + Cordis)"]
    RB["RemoteBridgeService (ctx.remoteBridge)\nWS 监听 · 中继出站桥接 · 白名单 ACL · 节流"]
    GW["IpcGatewayService\naddEventSink 订阅宿主广播"]
    AG["AgentService (ctx.agent)\n工作区 · 会话组/多页签 · 审批/提问/附件"]
    RT["AgentRouterService (ctx.agentRouter)\n路由 · 路由会话 · 三轨查看器 · 触发器/进度"]
    NC["NotificationCenterService (ctx.notifications)\n短暂/常驻通知 · 历史与快捷动作"]
    CFG["ConfigPatchService & LlmRouterService\n配置叠加 · 原子写盘 · 额度查询"]
  end

  SDK <--> E2EE
  E2EE <--> DIRECT
  E2EE <--> RELAY
  DIRECT <--> RB
  RELAY <--> RB
  RB <--> GW
  RB <--> AG
  RB <--> RT
  RB <--> NC
  RB <--> CFG
```

### 直连与中继并行竞速及无感热切（make-before-break）

1. **首连与断线重连竞速**：
   - 客户端同时持有主机已登记的 `directEndpoints[]`（Tailscale `100.64.x.x` 优先，其次局域网 IPv4、反代 `wss://`）与可选 `relayUrl + routeId`。
   - 发起连接时，**全部直连端点立即并行探测（超时 `2500ms`）**；**中继通道延迟 `400ms` 错峰启动**。
   - 任意直连端点率先完成 WebSocket 建连 + Noise `NK` 握手 + 设备认证即胜出，立即取消未完成的其他直连与中继尝试；直连全部失败或超时时自动由中继接管，保证外网/5G 秒级连上、内网/Wi-Fi 零中继延迟。
2. **Wi-Fi 回切直连无感热切（make-before-break）**：
   - 当前承载于中继通道时，若检测到网络类型切换为 Wi-Fi/以太网，或应用切回前台且距上次直连探测超过 `30s`，客户端在**后台静默探测直连端点**（不中断当前中继会话）。
   - 仅当新直连通道完整通过 Noise `NK` 握手与 Ed25519 设备挑战后，客户端才将 `directory` 与 `timeline` 订阅原子迁移至新通道，待首包确认后优雅关闭旧中继连接，期间不丢流式消息、订阅状态与输入草稿。
   - 连接界面实时展示当前生效通道徽标（`LAN 直连` / `Tailscale` / `反代直连` / `中继 E2EE`）与 RTT 延迟。

---

## 三、 端到端加密协议与零知识中继架构

### 3.1 端点加密（`Noise_NK_25519_ChaChaPoly_SHA256`）

`@superagent/remote-protocol` 为直连与中继提供**完全一致**的端点加密层，中继服务器无法解密或篡改任何应用帧，且不提供任何 legacy 明文或 NaCl `box` 降级路径。

- **密码原语**：`@noble/curves`（X25519 / Ed25519）、`@noble/ciphers`（ChaCha20-Poly1305）、`@noble/hashes`（SHA-256 / HKDF），纯 TypeScript 实现，零原生 `.node` 依赖，在 Node 22 与 Android WebView 上行为完全一致。
- **Prologue**：ASCII 字节 `superagent-remote-e2ee/1`。
- **静态身份**：PC 端静态 X25519 密钥对持久化于 `userdata/remote/host-keypair.json`（由配对二维码/URI 分发公钥 `pk`）；不存在第二套主机身份密钥。
- **2 步握手封包**：
  - Message 1（`-> e, es`）：`{ type: 'e2ee_hello', v: 1, message: '<base64>' }`，Noise payload 携带 client 提议的 2 字节参数 `[0x01 version][flags]`（bit 0 = `binaryCiphertext`）。
  - Message 2（`<- e, ee`）：`{ type: 'e2ee_ready', v: 1, message: '<base64>' }`，Noise payload 携带 PC 选定的参数字节；未知版本、保留位或未经客户端提议的 flag 一律终止握手。
  - **重试与重放防护**：客户端每秒重发完全相同的 `e2ee_hello` 直至收到 `e2ee_ready`；PC 端按连接缓存首份 `e2ee_hello` 与对应 `e2ee_ready`，相同 hello 幂等返回缓存 ready，**不同 hello 立即关闭（`1008`, transcript mismatch）**；每条新连接必定生成全新临时密钥 `e`，历史录制的握手与密文重放必定验签失败。
- **分块认证记录格式**：
  ```text
  chunkPlaintext = kind(1) || flags(1) || totalLength(u32 BE) || data(<= 65513 B)
  wireRecord     = (u16 BE ciphertextLength || ciphertext)+
  ```
  - `kind`：`0x00`（UTF-8 文本 JSON 帧）或 `0x01`（二进制帧）；`flags`：bit 0 首块、bit 1 尾块；块数 = `max(1, ceil(totalLength / 65513))`。
  - **Nonce 与计数器**：64-bit 小端单调递增计数器嵌入 12 字节 Nonce；发送前同步预留计数器且严禁回绕，接收端仅在 AEAD tag 验证通过后推进接收计数器。
  - **边界校验**：单条记录硬上限 **16 MiB**，在分配重组缓冲区前先校验头部声明长度与实际收到的字节数；跨块元数据不一致、非末块不满、总长不符、多余尾字节、重复/乱序/篡改记录一律立即断链且绝不向应用层投递部分明文（服务端关闭码 `1011`，客户端使用浏览器安全码 `4003`）。
  - 协商启用 `binaryCiphertext` 时，所有密文记录均以 WebSocket binary frame 传输；连接关闭时尽力清零内存会话密钥。

### 3.2 零知识中继服务（`packages/remote-relay`）

中继仅承担基于 `(routeId, connectionId)` 的不透明密文转发：**零数据库、零账号体系、零明文接触、零消息落盘**。

#### 自证路由 ID（Preimage Route Auth）

- PC 端首次启用中继时生成 32 字节 CSPRNG `routeSecret`（43 字符无填充 base64url），原子持久化于 `userdata/remote/relay-route.json`（**绝不下发给手机**）。
- 公开路由标识派生公式：
  ```text
  routeId = "rt-" + base32lower(SHA-256("superagent-relay-route/1" || routeSecret))
  ```
  格式严格匹配 `/^rt-[a-z2-7]{52}$/`。
- PC 端连接中继时携带 `Authorization: Bearer preimage.v1.<routeSecret>`；中继按域名分离前缀重算 SHA-256 后做常量时间比对，彻底防止第三方抢注他人 `routeId` 劫持流量。
- **可选私有实例鉴权**：支持自托管部署者配置环境变量 `RELAY_JOIN_TOKEN`（PC 端在控制/数据建连头附加 `X-Relay-Join-Token`），避免自建公网中继被陌生实例白嫖。

#### v2 控制通道 + 按连接数据通道多路复用

| 连接角色 | WebSocket 端点 | 职责与生命周期 |
| :--- | :--- | :--- |
| **PC 控制通道** | `GET /ws?v=2&role=server&routeId=<rt-...>` | 每 `routeId` 唯一持久控制通道（需通过 preimage 鉴权，新连以 `1008` 顶替旧连）；采用 WebSocket 协议层 Ping/Pong 保活（兼容 Cloudflare DO 休眠，零应用层心跳唤醒） |
| **移动端连接** | `GET /ws?v=2&role=client&routeId=<rt-...>&connectionId=<cid>` | `connectionId` 缺省时由中继分配 `conn_<16hex>`；建连后中继经控制通道推送 `{ type: 'client_connected', connectionId }` |
| **PC 数据通道** | `GET /ws?v=2&role=server&routeId=<rt-...>&connectionId=<cid>` | PC 收到通知后按需建立（需通过 preimage 鉴权），与对应移动端连接形成 1:1 密文透传管道 |

- **半开控制通道自愈**：移动端接入后，若 `10s` 内 PC 未开出对应数据通道，中继向控制通道发送 `{ type: 'sync', connectionIds }` 督促；再过 `5s` 仍无响应则强关控制通道（`1011 Control unresponsive`）触发 PC 重连。
- **建连早期帧有序缓冲**：PC 数据通道就绪前到达的客户端密文帧（如 `e2ee_hello`）按序暂存（上限 **200 帧 / 4 MiB**），数据通道建立后严格按序 flush，禁止后发帧超车。
- **级联清理**：移动端断开时同步关闭对应 PC 数据通道并推送 `{ type: 'client_disconnected', connectionId }`；PC 数据通道断开时中继向移动端发送 `1012 Server disconnected`，触发客户端自动重连并执行全新 Noise 握手。

#### 资源与滥用护栏

- 单 `routeId` 最大并发客户端数：`16`。
- 单 WebSocket 帧硬上限：`2 MiB`。
- 单连接出站背压高水位：`8 MiB`（超限主动断链保护中继内存）。
- 每来源 IP 建连速率限制（滑动窗口可配）。
- 仅暴露 `GET /ws` 与脱敏 `GET /healthz`（返回 `{ status: 'ok', uptimeSec }`，不回显路由与客户端数量）；其余路径一律 `404`。

#### 双部署形态（共享 `RelayRouterCore`）

1. **独立 Node.js 服务 + `Dockerfile` / `docker-compose.yml`（自托管首推）**：基于 `ws` + `node:http`，内存占用 `< 50 MB`，可与 Caddy / Nginx 搭配自动签发 TLS 证书提供 `wss://` 入口。
2. **Cloudflare Workers + Durable Objects（零运维 Serverless）**：提供 `wrangler.toml` 与 `RelayDurableObject` 适配器，使用 WebSocket Hibernation API 按 `routeId` 路由隔离实例，闲置零计费。

---

## 四、 身份配对、设备密钥与语义权限控制

### 4.1 持久化数据与一次性邀请

数据目录 `userdata/remote/`（复用 `ConfigPatchService` 的 `writeAtomic` 原子写盘）：

| 文件 / 内存态 | 持久化 | 核心内容 |
| :--- | :--- | :--- |
| `host-keypair.json` | 磁盘原子写 | `hostId`、主机名、静态 X25519 密钥对（Noise `NK` 身份） |
| `relay-route.json` | 磁盘原子写 | `routeSecret`（绝不发给手机）、派生的 `routeId` |
| `devices.json` | 磁盘原子写 | 已配对设备列表（`deviceId`、设备名、平台、Ed25519 公钥、显式 `permissions[]`、最近连接时间、撤销标记 `revokedAt`） |
| `invites` | **仅内存** | 一次性配对令牌（CSPRNG 256-bit，默认 **5 分钟过期**、最多同时有效 5 个、消费或取消后立即置 `invite_used`，重启自动清空） |

### 4.2 配对 URI 契约

全部参数置于 `#` fragment，确保不会经 HTTP 请求行或反向代理访问日志泄漏：

```text
superagent://pair#v=1&hostId=<id>&name=<urlEnc>&pk=<x25519B64Url>&invite=<token>&direct=<csvEncoded>&relay=<urlEnc>&routeId=<rt-...>
```

- `direct`：逗号分隔的候选直连地址（桌面端自动按 **Tailscale `100.64.x.x` → LAN IPv4 → 手填反代 `wss://`** 顺序排列）。
- `relay` 与 `routeId`：仅在启用中继时附带，手机端借此在配对瞬间即具备外网中继能力。

### 4.3 配对与设备挑战认证时序

```mermaid
sequenceDiagram
  participant M as Android APK
  participant T as "直连 / 零知识中继"
  participant P as "PC RemoteBridgeService"

  M->>T: 建立 WebSocket
  T->>P: 透传连接 (中继为不透明管道)
  M->>P: e2ee_hello (Noise NK e, es + 参数)
  P-->>M: e2ee_ready (Noise NK e, ee + 选定参数)
  Note over M,P: 后续全部通信均在 Noise 密文记录内传输
  P-->>M: auth_challenge (32B nonce + serverTime + hostInfo)
  alt 首次扫码配对
    M->>P: auth_pair (invite + deviceEd25519Pub + deviceName + sig(nonce, hostId))
    Note over P: 校验 invite 未过期未使用 -> 立即标 invite_used -> 写 devices.json
    P-->>M: auth_ok (deviceId + grantedPermissions[])
  else 已配对设备重连
    M->>P: auth_device (deviceId + sig(nonce, hostId))
    Note over P: 校验设备未吊销 + Ed25519 验签
    P-->>M: auth_ok (deviceId + grantedPermissions[])
  end
```

### 4.4 每主机独立设备密钥原则

- 移动端为**每个已配对主机独立生成一对 Ed25519 设备密钥**并托管于 Android Keystore（不可导出私钥），不同主机无法通过设备公钥关联同一台手机。
- **移机与吊销语义**：
  - 手机在线移除主机时先向 PC 发送自吊销请求再删除本地密钥；离线移除时仅删除本地密钥（PC 端保留列表供管理员确认吊销）。
  - **连接被拒（如中继拒绝或权限不足）绝不自动删除本地密钥**，避免直连仍可用的场景被误登出。
  - PC 端「设置 → 移动端连接」一键吊销任意设备后，立即写入 `revokedAt` 并以 `4001 Device revoked` 踢下线该设备全部活跃会话（含直连与中继）。

### 4.5 语义权限模型与白名单 RPC 映射

遵循「语义权限为唯一授权依据、缺失即拒绝、不存角色名」原则：

| 权限 | 授权范围 |
| :--- | :--- |
| `sessions.read` | 读取工作区、会话组/页签、对话时间线、附件图片、活动运行快照、队列、用量与额度、工作区 `@` 文件补全 |
| `sessions.write` | 发送/中止消息、排队控制、新建/重命名/置顶/移动/归档/恢复会话与页签、`/clear` 替换页签、压缩上下文、切换模型/模式、响应审批与提问 |
| `sessions.delete` | 物理删除整会话 / 整组（`agent.deleteSessionGroup` / `agent.deleteSession`），需手机端高危二次确认 |
| `router.read` | 读取路由列表、主路由会话与全部后台触发会话、三轨查看器详情（`Hook / Working / Progress` + 懒加载 Jobs）、触发器与技能元信息 |
| `router.operate` | 向路由发消息、执行 `/new` `/clear` `/compact` 等指令、启停触发器/Hook、手动探测与刷新进度、执行进度动作、归档/恢复路由会话 |
| `notifications.read` | 读取通知中心活跃与历史列表 |
| `notifications.operate` | 关闭单条/批量通知、清空历史、触发通知快捷动作（`focus-session`、`open-router-viewer`、`send-to-router` 等） |
| `host.read` | 读取主机基础状态、可用运行时/模型列表、已配对设备自身授权与连接通道状态 |
| `desktop.control` | 保留扩展位（窗口/桌面控制），**首期默认关闭，任何预设均不包含** |

**UI 预设（创建邀请时展开为显式 `permissions[]` 落盘）**：

- **标准控制（默认推荐）**：`host.read`、`sessions.read`、`sessions.write`、`router.read`、`router.operate`、`notifications.read`、`notifications.operate`（不含 `sessions.delete` 与 `desktop.control`）。
- **完整会话管理**：在标准控制基础上增加 `sessions.delete`。
- **只读观察者**：`host.read`、`sessions.read`、`router.read`、`notifications.read`。

**白名单代理映射表（精确对齐现有宿主服务，禁止裸透传 `IpcGatewayService`）**：

| 所需权限 | 允许代理的宿主 RPC / 操作 |
| :--- | :--- |
| `host.read` | `agent.getStatus`、`agent.listRuntimes`、`agent.listProviders`（脱敏，绝不含 API Key）、`agent.getRemainingQuotas`、`agent.getUsageOverview`、`agent.listSlashCommands` |
| `sessions.read` | `directory.snapshot`（聚合）、`timeline.fetch`（聚合）、`agent.listWorkspaces`、`agent.listSessions`、`agent.getSession`、`agent.getSessionGroupSummary`、`agent.getActiveRunSnapshot`、`agent.listSessionQueue`、`agent.listPendingApprovals`、`agent.listPendingQuestions`、`agent.getSessionUsage`、`agent.readImageAttachment`、`agent.suggestFiles` |
| `sessions.write` | `agent.sendMessage`（含 `clientMessageId` 幂等包装）、`agent.cancelRun`、`agent.cancelQueuedMessage`、`agent.editQueuedMessage`、`agent.sendQueuedNow`、`agent.respondApproval`、`agent.respondQuestion`、`agent.compactSession`、`agent.createSession`、`agent.createSessionGroup`、`agent.addAgentToSession`、`agent.updateSessionTab`、`agent.reorderSessionTabs`、`agent.replaceAgentTab`、`agent.archiveAgentTab`、`agent.restoreAgentTab`、`agent.renameSessionGroup`、`agent.pinSessionGroup`、`agent.moveSessionGroupToWorkspace`、`agent.archiveSessionGroup`、`agent.markSessionRead`、`agent.createWorkspace`、`agent.updateWorkspace` |
| `sessions.delete` | `agent.deleteSessionGroup`、`agent.deleteSession`、`agent.deleteWorkspace`（`deleteSessions: true` 时强制校验本权限） |
| `router.read` | `router.list`、`router.get`、`router.getStatus`、`router.getViewerOverview`、`router.getViewerDetail`、`router.listTriggerProviders`、`router.listTriggers`、`router.listDispatches`、`router.listHooks`、`router.fetchTriggerItemDetail`、`router.listSkills`、`router.readSkill` |
| `router.operate` | `router.executeCommand`、`router.archiveSession`、`router.restoreSession`、`router.toggleTrigger`、`router.probeTrigger`、`router.refreshTriggerProgress`、`router.runTriggerProgressAction`、`router.setHookEnabled`、`router.setViewerActive` |
| `notifications.read` | `notifications.getState` |
| `notifications.operate` | `notifications.dismiss`、`notifications.dismissAll`、`notifications.clearHistory`、`notifications.triggerAction`（`focus-session` / `open-router-viewer` 仅下发客户端导航指令，不擅自抢 PC 端焦点） |

**明确禁止远程调用的黑名单（即使持任意权限亦一律拒绝 `FORBIDDEN_RPC`）**：`agent.pickDirectory`、`agent.pickFiles`、`agent.pickImages`、`agent.updateConfig`、`agent.createExternalMcpToken`、`agent.revokeExternalMcpToken`、`agent.getPluginSource`、`agent.reportTrialResult`、`agent.replaceMemories`、`config.*`、`wm.*`、`os.*`、`sandbox.*`、`explorer.*`、`bus.publish` 以及所有未登记在白名单内的方法。

---

## 五、 面向工作区、多 Agent 页签与路由会话的聚合同步协议

### 5.1 加密内层消息帧

Noise 解密后的 UTF-8 JSON 帧采用统一信封：

```ts
export type RemoteFrame =
  | { type: 'req'; id: string; method: string; params?: unknown }
  | { type: 'res'; id: string; ok: true; data: unknown }
  | { type: 'res'; id: string; ok: false; error: { code: string; message: string } }
  | { type: 'event'; topic: string; seq: number; data: unknown; ts: number }
  | { type: 'ping'; ts: number }
  | { type: 'pong'; ts: number }
```

### 5.2 目录聚合快照与增量订阅（`directory.snapshot` / `directory.subscribe`）

单次请求即可完整渲染移动端「工作区 + 路由（含三类会话）+ 全局审批/提问 + 通知中心」，避免 N+1 拼装请求：

```ts
export interface RemoteSessionSummary {
  id: string
  title: string
  runtimeId: string
  providerId?: string
  modelId?: string
  subagentName?: string
  workspaceId?: string
  sessionKind: 'worker' | 'router'
  routerId?: string
  parentRouterId?: string
  groupId?: string
  groupTitle?: string
  tabOrder?: number
  tabLabel?: string
  tabArchived?: boolean
  pinned: boolean
  archived: boolean
  unread: boolean
  status: 'waiting-approval' | 'running' | 'unread' | 'idle'
  messageCount: number
  lastPreview?: string
  updatedAt: number
}

export interface RemoteSessionGroupSummary {
  key: string                              // groupId 或单会话 sessionId
  isGroup: boolean
  groupId?: string
  title: string
  workspaceId?: string
  pinned: boolean
  archived: boolean
  updatedAt: number
  status: 'waiting-approval' | 'running' | 'unread' | 'idle'
  hasUnread: boolean
  activeTabs: RemoteSessionSummary[]       // 按 tabOrder 升序
  archivedTabs: RemoteSessionSummary[]     // 页签级归档，不混入「已归档会话」区
}

export interface RemoteRouterDirectoryEntry {
  summary: RouterViewerRouterSummary       // 名称/启停/作用域/运行数/待审批/异常触发器/未读回执
  primarySession: RemoteSessionSummary | null     // 1. 持久化主路由会话 (persistentSessionId)
  routerRunSessions: RemoteSessionSummary[]       // 2. 该路由全部 sessionKind==='router' 会话（含后台触发与归档）
  managedWorkspaceIds: string[]                   // 3. ScopeGuard 管辖内的工作区 ID
  recentDispatches: AgentCommEnvelope[]           // 近期跨会话派发链（点击穿透至目标子会话）
}

export interface RemoteDirectorySnapshot {
  revision: number
  ts: number
  workspaces: AgentWorkspace[]
  sessionGroups: RemoteSessionGroupSummary[]      // 复用 session-groups.ts 的聚合与排序规则
  routers: RemoteRouterDirectoryEntry[]           // 仅在拥有 router.read 时下发，否则为空数组
  pendingApprovals: AgentApprovalRequest[]
  pendingQuestions: AgentQuestionRequest[]
  notifications: NotificationCenterState | null   // 仅在拥有 notifications.read 时下发
}
```

- **权限裁剪**：无 `router.read` 时 `routers` 返回空数组；无 `sessions.read` 时 `workspaces` / `sessionGroups` 返回空数组；无 `notifications.read` 时 `notifications` 为 `null`。
- **增量广播源**：`RemoteBridgeService` 通过 [`IpcGatewayService.addEventSink`](../packages/host-kernel/src/services/ipc-gateway.ts#L114-L119) 监听 `agent:workspaces-updated`、`agent:sessions-updated`、`agent:status`、`agent:queue-updated`、`router:updated`、`router:status`、`router:hooks-updated`、`router:progress-updated`、`router:event`、`notifications:state`，经 **`150ms` 节流合并**后向已订阅 `directory` 的连接推送 `directory.delta`（或 `revision` 跳跃时要求重新拉取 `directory.snapshot`）。

### 5.3 按需会话时间线同步（`timeline.subscribe` / `timeline.unsubscribe` / `timeline.fetch`）

借鉴 Paseo 的「流式即时性 + 权威分页拉取」双轨同步模型：

1. **显式按需订阅**：客户端仅在打开或驻留对话页时对目标 `sessionId` 发送 `timeline.subscribe`，退出即 `timeline.unsubscribe`。PC 端仅向订阅该会话的连接推送 `agent:event`（`text-delta` 与 `reasoning-delta` 按 **`48ms` 合并节流**；生命周期事件如 `approval-required`、`question-required`、`run-done`、`run-error` 立即透传）。
2. **Freshness 校验与分页续接**：
   - 客户端请求 `timeline.fetch({ sessionId, cursor?: { lastMessageId, activeRunId, lastEventSeq }, beforeMessageId?, limit?: 40 })`。
   - 无变更时返回 `{ freshness: 'current', sessionMeta, activeRun, queue, pendingApprovals, pendingQuestions, usage }`（零冗余消息传输）。
   - 落后或冷开时返回 `{ freshness: 'behind', messages[], hasOlder, ... }`（默认最新 **40 条**，上滑触顶按 `beforeMessageId` 向上翻页），并附带当前 `AgentActiveRunSnapshot`、`AgentQueuedPromptItem[]`、待审批/提问与 `SessionUsageSummary`。
3. **单条载荷预算裁剪**：
   - 下发移动端前强制执行单条字节预算：工具调用记录（`toolCall`）≤ **`64 KiB`**，其余消息 ≤ **`256 KiB`**；超限字段截断并附加 `…[truncated N KB]` 标记，超大 `data:` URL 替换为占位标记（同时保留完整原件在 PC 端，避免单条超长命令输出拖爆 WebSocket）。
4. **幂等提交与图片附件**：
   - 移动端发消息强制携带 `clientMessageId`（UUID）；PC 端按 `(sessionId, clientMessageId)` 维护 **10 分钟会话级 LRU 去重表**，弱网重试不会重复触发模型执行。
   - 图片附件（`AgentImageAttachmentInput`）在移动端上传前自动缩放压缩至长边 `<= 2048px`（控制单帧大小与流量）；历史图片在对话流内通过 `agent.readImageAttachment` 懒加载。
5. **活性探测与多端聚焦互斥**：
   - 应用层前台每 `10s` 发送 `ping/pong`；Android App 从后台切回前台立刻执行 **2 次连续 `5s` 探活窗口**，任一超时即刻触发无退避重连，解决系统休眠造成的半开死连接。
   - **独立聚焦追踪**：PC 端 `RemoteBridgeService` 维护独立的 `remoteFocusedSessions: Map<deviceId, string | null>`，**严禁调用 `agent.setFocusedSession` 覆盖桌面端 `focusedSessionId`**；当用户仅在手机端查看某页签且收到回复时，手机端主动调用 `agent.markSessionRead(sessionId)` 即可双向同步清零桌面与手机的未读点。

---

## 六、 PC 端 `RemoteBridgeService`、配置与宿主集成

### 6.1 配置段 `remoteBridge`（`desk.patch.yml`）

```ts
export interface RemoteBridgeConfig {
  enabled: boolean                  // 默认 false（安全优先，用户主动开启）
  listenHost: string                // 默认 '127.0.0.1'（开启局域网/远程连接后改为 '0.0.0.0'）
  port: number                      // 默认 19390
  advertisedDirectUrls?: string[]   // 可选用户手填反代 wss:// 地址
  allowLanDirect: boolean           // 默认 true（启用总开关时枚举 LAN / Tailscale 地址）
  defaultInviteTtlSec: number       // 默认 300（5 分钟）
  relay: {
    enabled: boolean                // 默认 false
    url?: string                    // 如 wss://relay.example.com/ws
    joinToken?: string              // 可选私有中继防白嫖令牌（X-Relay-Join-Token）
  }
}
```

- 默认值：`enabled: false`、`listenHost: '127.0.0.1'`、`port: 19390`、`relay.enabled: false`、`defaultInviteTtlSec: 300`。
- 新增宿主服务目录 `packages/builtin-plugins/src/plugin-remote-bridge/`（含 `service.ts`、`ws-server.ts`、`relay-client.ts`、`acl.ts`、`directory-aggregator.ts`、`timeline-projector.ts`、`device-store.ts`）。
- 在 [`packages/builtin-plugins/src/host.ts`](../packages/builtin-plugins/src/host.ts) 注册 `RemoteBridgeService`（`ctx.remoteBridge`，依赖 `gateway / configPatch / agent / agentRouter / notifications / llm`），并在 [`packages/host-kernel/src/types.ts`](../packages/host-kernel/src/types.ts) 声明 `remoteBridge` 服务契约。

### 6.2 安全防护与生命周期集成

- **跨站 WebSocket 劫持防护**：服务端拒绝所有携带非白名单浏览器 `Origin` 头的升级请求（仅放行无 `Origin` 的原生/CLI 客户端与 Capacitor 本地受控源）。
- **单连接背压保护**：任意直连或中继数据通道 `bufferedAmount > 8 MiB` 时立即断链并清理其订阅表，严禁慢客户端拖垮主进程内存。
- **紧急逃生舱与退出联动**：在 [`packages/host-kernel/src/bootstrap.ts`](../packages/host-kernel/src/bootstrap.ts) 的 `activatePanicHatch()`（`Ctrl + Alt + Shift + Esc`）与 `performFullShutdownCleanup()` 中显式调用 `hostCtx?.get('remoteBridge')?.emergencyStop()`，立即停止监听端口、断开全部直连客户端与中继控制/数据连接，绝不留孤儿进程或端口。
- **桌面端网关 RPC（仅本地渲染进程可见，严禁暴露到远程）**：`remoteBridge.getStatus`、`remoteBridge.updateConfig`、`remoteBridge.createPairingInvite`、`remoteBridge.cancelPairingInvite`、`remoteBridge.listDevices`、`remoteBridge.updateDevicePermissions`、`remoteBridge.revokeDevice`、`remoteBridge.rotateRelayRoute`、`remoteBridge.listAdvertisedEndpoints`。

### 6.3 桌面端设置页 UI

扩展 [`packages/shared/src/agent.ts`](../packages/shared/src/agent.ts) 的 `AgentSettingsTab` 新增 `'remote'`（挂载于 [`packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel.tsx`](../packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel.tsx)「设置 → 移动端连接」）：

1. **连接与监听卡片**：启用总开关、直连监听地址与端口（默认仅本机，勾选「允许局域网 / Tailscale 连接」切换 `0.0.0.0`）、自动发现端点列表（Tailscale 高亮置顶）与手填反代 `wss://` 地址。
2. **零知识中继卡片**：启用开关、中继 `wss://` 地址、可选 `joinToken`、派生 `routeId`（只读脱敏显示与「轮换路由密钥」）、实时状态灯（`未连接 / 连接中 / 已上线` + 最近重连错误）。
3. **扫码配对卡片**：选择权限预设（默认「标准控制」，显式展示包含/排除项，含 `desktop.control` 关闭提示）→ 生成 5 分钟一次性二维码 + 复制 `superagent://pair#...` 链接 + 倒计时与手动取消。
4. **已配对设备列表**：展示设备名、在线状态、当前通道（`LAN / Tailscale / Relay`）、最后活跃时间、权限编辑与一键吊销。

---

## 七、 Android 移动端信息架构、UI 复用与原生能力（Capacitor 7）

### 7.1 与主仓的纯逻辑与视觉复用边界

| 复用资产 | 来源路径 | 复用方式 |
| :--- | :--- | :--- |
| **共享契约与工具** | `@superagent/shared/client` | 直接 import（类型、Schema、模型显示格式化、主题预设） |
| **会话组与页签逻辑** | [`session-groups.ts`](../packages/builtin-plugins/src/plugin-agent/session-groups.ts) | 零依赖直接复用（聚合侧栏、排序、归档页签分离与状态优先级） |
| **对话流与工具解析** | [`conversation-model.ts`](../packages/builtin-plugins/src/plugin-agent/conversation-model.ts)、[`tool-detail-parser.ts`](../packages/builtin-plugins/src/plugin-agent/tool-detail-parser.ts) | 零依赖直接复用（轮次规约、思考/工具/回复分组、Diff / Shell 格式化） |
| **输入指令与补全** | [`composer-commands.ts`](../packages/builtin-plugins/src/plugin-agent/composer-commands.ts)、[`composer-file-mentions.ts`](../packages/builtin-plugins/src/plugin-agent/composer-file-mentions.ts) | 直接复用 `/` 指令解析与 `@` 文件补全触发逻辑 |
| **Markdown / 数学 / 高亮** | `react-markdown` + `remark-gfm` + `remark-math` + `rehype-katex` + `rehype-highlight` | 与主仓同版本打包进 Vite，渲染体验与桌面端完全一致 |
| **设计 Token** | [`scene-schema.ts`](../packages/shared/src/scene-schema.ts)（`flat-light` / `flat-dark`） | 运行时由 [`src/theme.ts`](../packages/mobile-app/src/theme.ts) 注入桌面同款扁平 `--desk-*` 语义 CSS 变量，自动适配浅/深色主题与系统 `prefers-color-scheme` |

### 7.2 4 底部主 Tab + 全屏对话页

1. **Tab 1：工作区（Workspaces）**
   - 顶部搜索（匹配会话标题 / 页签名 / 最近预览 / 工作区名）+ 视图切换（**按工作区** / **按状态：待审批·运行中·未读·空闲** / **按时间**）+ 新建会话按钮。
   - **置顶区** → **各工作区可折叠分组**（色标、路径尾段、运行/待审批徽标、行内 `+` 快速新建）→ **未分组** → **已归档（默认折叠）**。
   - 每个会话行按组聚合：标题、活跃 Agent 数胶囊（如 `3 Agents`）、聚合状态灯（黄 = 待审批、蓝旋转 = 运行中、强调色点 = 未读）、最近预览与时间戳；支持长按/左滑置顶、重命名、移动工作区、归档（物理删除需单独 `sessions.delete` 权限与二次确认）。
2. **Tab 2：路由（Routers）**
   - 列出全部路由 Agent（含默认搜索路由与所有自定义路由），展示启停态、作用域标签、运行数 / 待审批 / 异常触发器 / 未读回执徽标。
   - 点击任意路由进入 **路由详情页（4 分段 Tab，完整移动化 [`RouterViewerPanel.tsx`](../packages/builtin-plugins/src/plugin-agent/router-viewer/RouterViewerPanel.tsx)）**：
     - **会话**：清晰分段展示 **① 主路由会话**（一键进入主对话/派任务）、**② 后台触发与历史路由会话**（查看全部自动化调度轨迹，含归档恢复）、**③ 作用域内受管工作区与近期派发链**（点击穿透至目标子会话）。
     - **进度（Progress）**：展示 `git.local`（分支、ahead/behind、变更数、最近提交）与 `github.repo`（Actions CI Runs，点击按需调用 `router.fetchTriggerItemDetail` 懒加载 Jobs/Steps，失败项一键「让路由分析失败原因」）。
     - **钩子（Hooks）**：展示各切面命中 / 丢弃 / 拦截 / 报错计数及启用开关。
     - **触发器（Triggers）**：触发器状态列表、启停切换与手动 `probe` 探测。
3. **Tab 3：动态（Activity / 收件箱）**
   - **顶部高优区**：全局待审批卡片（一键「允许本次 / 本会话放行 / 拒绝」）与待回答提问表单（`elicitation/create` 表单与确认按钮），满足离座快速审批刚需。
   - **路由通知中心**：`persistent` 常驻通知置顶 + 最近 50 条历史记录，快捷动作点击直接跳转对应会话或向路由发指令（`untrusted-trigger` 展示来源警示徽标与真实 `prompt` 预览）。
   - **运行中总览**：一屏监控所有正在流式输出的普通会话与路由会话。
4. **Tab 4：主机与设置（Hosts）**
   - 多台 PC 主机管理与切换、当前通道徽标（`LAN / Tailscale / 反代 / 中继 E2EE`）与 RTT 延迟、扫码/粘贴配对、深浅主题、用量与剩余额度面板、前台保活与通知开关、脱敏诊断日志导出。
5. **全屏对话页（Chat Screen）**
   - 顶栏：返回、会话/路由标题、工作区标签、上下文窗口占用指示与运行中止入口。
   - **横向多 Agent 页签栏**（普通会话**始终显示**，路由会话隐藏，严格对齐文档 16）：支持左右滑动切换同组页签，展示状态灯与模型短标，末尾提供 `+ 添加 Agent` 与「已归档页签」恢复入口。
   - 虚拟化对话流：流式 Markdown / 代码块 / KaTeX、可折叠思考块、结构化工具调用卡片（Shell / Diff / Read / Search / Plan）、来源标签（`provenance`）、内联审批/提问卡片、排队消息托盘（取消/编辑/立即发送）。
   - 底部 Composer（适配 `visualViewport` 与软键盘弹起）：`/` 斜杠指令、`@` 工作区文件补全（`agent.suggestFiles`）、相册/拍照压缩发图、模型 / 权限模式（盾牌图标与 `full-access` 警示色）/ 思考强度选择器、发送/中止按钮。

### 7.3 Android 原生能力层（无 Google FCM 强依赖）

面向国内 Android 直装 APK，全部提醒能力不依赖 Google Play Services / FCM：

- **扫码配对**：优先使用 `@capacitor-mlkit/barcode-scanning`；检测到设备无 GMS 或相机权限被拒时，自动降级为纯 JS `jsQR` 相机取景或粘贴 `superagent://pair#...` 链接导入。
- **密钥与敏感配置存储**：通过轻量 Keystore 插件托管每主机 Ed25519 私钥，与普通 WebView `localStorage` 隔离。
- **自定义 Kotlin 插件 `SuperagentForegroundBridge`**：
  - 用户可选开启 **Android 14+ `dataSync` 前台保活服务**（常驻极低优先级状态通知「已连接到 PC · 通道」），降低系统杀后台概率。
  - 收到 `waiting-approval`、`question-required` 或 `persistent` 路由告警（且 App 不在当前对应会话前台）时弹出**本地高优通知**（含高优先通知渠道与振动提示），点击经 Deep Link 直达目标 `hostId + sessionId`。
  - 处理电池优化白名单引导与网络变化广播（`WIFI` ↔ `CELLULAR`），回调 JS 层触发直连回切竞速。

---

## 八、 Monorepo 目录规划、Android 工程配置与 APK 构建发布

### 8.1 目录树规划

```text
superagent/
├── packages/
│   ├── remote-protocol/                 # 纯 TS：WS 帧、Noise NK E2EE、分块防重放、目录/时间线/路由 Zod Schema、配对 URI
│   ├── remote-relay/                    # 零知识中继：共享 RelayRouterCore、自证 rt- 鉴权、Node/Docker 与 CF Workers 适配器
│   │   ├── Dockerfile
│   │   ├── docker-compose.yml
│   │   └── wrangler.toml
│   ├── remote-client/                   # 纯 TS：竞速连接与热切、2×5s 探活、本地缓存、目录/时间线状态机（零 UI 依赖）
│   ├── builtin-plugins/src/
│   │   └── plugin-remote-bridge/        # PC 端 RemoteBridgeService (ctx.remoteBridge) + 设置页「移动端连接」面板
│   └── mobile-app/                      # Android APK 客户端（Capacitor 7 + React 19 + Vite + Tailwind v4）
│       ├── capacitor.config.ts
│       ├── android/                     # 原生工程（network_security_config.xml、SuperagentForegroundBridge Kotlin 插件）
│       └── src/
├── scripts/
│   └── build-apk.mjs                    # 本地一键构建 arm64 / universal APK
└── .github/workflows/
    └── android-apk.yml                  # 打 Tag / 手动触发签名 APK + SHA256SUMS 附到 GitHub Release
```

### 8.2 Android 专项工程配置

- **工具链基线**：
  - 明确要求 **JDK 17 或 JDK 21 LTS**、Android SDK 35、`gradle-8.9`。
  - 针对开发机可能默认安装 JDK 23（易引发 AGP / Kotlin 编译兼容性报错），`scripts/build-apk.mjs` 支持读取 `ANDROID_JAVA_HOME` 覆盖 `JAVA_HOME`，并在启动 Gradle 前执行 Java 主版本守卫（非 17/21 时给出清晰提示与修复方式）。
- **网络安全配置（`network_security_config.xml`）**：
  - 仅允许 RFC1918 私网（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`）、Tailscale CGNAT 段（`100.64.0.0/10`）、`localhost` 与模拟器宿主别名 `10.0.2.2` 使用明文 `ws://`（应用层仍**强制**走 Noise `NK` E2EE）。
  - 公网直连域名与中继地址**强制 `wss://`**，禁用明文 HTTP/WS。
- **包名与确定性版本码**：
  - 正式包：`com.superagent.mobile`（应用名 `superagent`）；调试包：`com.superagent.mobile.debug`（应用名 `superagent Debug`，支持与正式包同机共存）。
  - 单一真源确定性 `versionCode = major * 1_000_000 + minor * 1_000 + patch`（与根 `package.json` 的 `version` 对齐，预发布后缀忽略）。
- **本地一键构建与 CI 发布**：
  - `pnpm build:apk:arm64` → 输出 `artifacts/superagent-mobile-arm64.apk`（日常真机，体积小、构建快）。
  - `pnpm build:apk` → 输出 `artifacts/superagent-mobile-universal.apk`（全 ABI 通用包）。
  - `.github/workflows/android-apk.yml`：使用 `secrets` 注入签名 Keystore，自动构建正式签名 APK 与 `SHA256SUMS-android.txt` 并附加到 GitHub Release。

---

## 九、 分阶段实施路线（Phase 32.1 – 32.5）与验收测试矩阵

### 9.1 实施阶段

| 阶段 | 主要涉及目录 / 文件 | 核心交付 |
| :--- | :--- | :--- |
| **Phase 32.1** 协议包与零知识中继 | `packages/remote-protocol`、`packages/remote-relay`（含 `Dockerfile` / `docker-compose.yml` / `wrangler.toml`） | 实现 `Noise_NK_25519_ChaChaPoly_SHA256`、分块防重放记录、Ed25519 挑战认证、配对 URI 与全部 directory/timeline/ACL Zod Schema；完成共享 `RelayRouterCore`、自证 `rt-<52>` 鉴权、v2 控制+数据多路复用、可选 `RELAY_JOIN_TOKEN` 以及 Node/Docker 与 CF Workers 双部署适配器 |
| **Phase 32.2** PC 端网桥与桌面设置 UI | `packages/builtin-plugins/src/plugin-remote-bridge/`、`packages/builtin-plugins/src/host.ts`、`packages/host-kernel/src/types.ts`、`packages/host-kernel/src/bootstrap.ts`、`packages/shared/src/agent.ts`、`AgentSettingsPanel.tsx` | 落地 `RemoteBridgeService`（直连 WS 监听 + 出站中继桥接）、`userdata/remote/` 原子持久化、白名单 ACL 代理、目录聚合（工作区 + 多页签 + 路由三类会话）与时间线裁剪节流、独立 `remoteFocusedSessions`、逃生舱停服联动与桌面端「设置 → 移动端连接」面板 |
| **Phase 32.3** 纯 TS 远程客户端 SDK | `packages/remote-client` | 实现直连/中继并行竞速、Wi-Fi 回切直连 make-before-break 热切、前台 2×5s 探活、幂等发送重试、本地副本缓存及目录/时间线增量状态机 |
| **Phase 32.4** Android APK 核心闭环（MVP） | `packages/mobile-app`、`scripts/build-apk.mjs` | 搭建 Capacitor 7 + React 19 + Vite + Tailwind v4 工程、扫码/粘贴配对、Keystore 密钥、4 主 Tab（工作区 / 路由会话 / 动态审批与通知 / 主机）、全屏对话页（常显多 Agent 页签栏 + 审批/提问/图片压缩附件）、`SuperagentForegroundBridge` 保活本地通知与 `network_security_config.xml` |
| **Phase 32.5** 路由查看器全能力、CI 发版与回归 | `packages/mobile-app`、`.github/workflows/android-apk.yml`、真机验收 | 补齐路由详情 Progress（Git/GitHub Actions CI + Jobs 懒加载）/ Hooks / Triggers、`@` 文件补全、`/` 指令、排队管理、用量与额度面板、脱敏诊断日志导出及 GitHub Actions 签名 APK 自动发版 |

### 9.2 验收测试矩阵

| 测试套件 / 场景 | 关键断言 |
| :--- | :--- |
| **`tests/phase32-remote-protocol.test.ts`** | Noise `NK` 握手向量与双向密文互通；记录篡改、重放、乱序、反射、超大声明长度、不同 hello 重试全部拒绝断链（无 legacy 降级）；`superagent://pair#...` 解析与边界校验；Ed25519 设备挑战签名验证 |
| **`tests/phase32-remote-relay.test.ts`** | 自证 `rt-<52>` preimage 校验（正确放行、错 secret / 缺头拒绝 `403`）；可选 `RELAY_JOIN_TOKEN` 校验；控制+数据多路复用、早期帧有序缓冲、半开控制通道 10s+5s 强关自愈；单路由 16 并发上限、单帧 2 MiB 上限、8 MiB 背压断链与 Node/CF 适配器契约一致性 |
| **`tests/phase32-remote-bridge.test.ts`** | `directory.snapshot` 完整聚合工作区、普通多页签组（活跃与归档页签分离）及路由三类会话；`desktop.control` 默认关闭与黑名单 RPC（`config.*` / `wm.*` / `os.*` / `agent.updateConfig` / `agent.pickFiles` 等）一律返回 `FORBIDDEN_RPC`；设备权限裁剪与即时吊销踢下线；`clientMessageId` 幂等去重；独立 `remoteFocusedSessions` 不覆盖桌面焦点；`activatePanicHatch()` 立即关闭监听与中继连接 |
| **`tests/phase32-remote-client.test.ts`** | 直连（0ms）与中继（400ms 错峰）竞速优选；中继态回 Wi-Fi 执行 make-before-break 热切直连且不丢订阅；切回前台 2×5s 探活超时即无退避重连；时间线 `current` / `behind` 续接与分页加载 |
| **真机 APK 验收（ARM64）** | JDK 17/21 下 `pnpm build:apk:arm64` 产出可安装 APK；局域网/Tailscale 扫码连电脑、5G 自动经零知识中继连电脑、切回 Wi-Fi 无感回切直连；完整列出全部工作区、多 Agent 页签与路由三类会话；手机端查看 GitHub Actions Jobs 懒加载、一键通过工具审批、收发带图流式对话；息屏保活收到高优待审批通知并点击直达会话 |
