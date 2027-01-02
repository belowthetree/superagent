# 21 · 语音输入与 DeepSeek 登录转写方案

> **状态**：Phase 34 M1–M4 已全部实现并验证通过（详见 §9 实施收官记录）  
> **参考实现**：`E:\Project\deepseek-harness`（MIT License，只读核查）  
> **规划批次**：**Phase 34**（M1–M4，衔接 [`20-聊天界面Agent动态分栏展示方案.md`](./20-聊天界面Agent动态分栏展示方案.md) Phase 33）  
> **涉及包**：`packages/shared`、`packages/host-kernel`、`packages/builtin-plugins`（新建 `plugin-voice`；扩展 `plugin-deck-hud` / `plugin-launcher` / `plugin-launchpad` / `plugin-agent`）、`packages/client-shell`  
> **视觉约束**：严格遵循 [`18-界面视觉统一与扁平化改造方案.md`](./18-界面视觉统一与扁平化改造方案.md)、`.agents/skills/ui-appearance/SKILL.md` 及 `tests/flat-ui-guard.test.ts`

---

## 1. 背景、目标与 `dsh` 登录机制可行性专项结论

### 1.1 需求目标

1. 接入 **DeepSeek 官方 ASR API（`POST /v1/tools/asr`）**，为 `superagent` 提供低摩擦、可取消、跨窗口互斥的语音输入能力。
2. 对官方参考仓 `E:\Project\deepseek-harness`（下称 `dsh`）的账号登录与语音识别链路进行源码级核查，明确能否直接复用 `dsh` 同款登录方式获取 API Key 或账号凭据。
3. 在当前统一底栏 Dock 胶囊 **`DeckDockBar`** 的**最左侧**新增**波形样式**语音按钮，支持两种可配置触发模式：
   - **触发模式 ①**：点击 Dock 最左侧波形按钮开始监听，再点停止转写、右键取消（并按承载窗是否聚焦分策略支持 `Esc` 取消，见 §4.3）；
   - **触发模式 ②**：打开搜索框（Spotlight / `LauncherPlugin`）时自动开始监听（可开关配置，敲字即静默取消）。
4. 预留统一的 Renderer 采集 Hook 与宿主服务接口，供后续（M4）无缝接入 `AgentPanel` 对话输入框。

### 1.2 核心专项结论（`dsh` 登录机制核查 · 必答）

| 核查问题 | 明确结论 | 关键源码证据 |
| :--- | :--- | :--- |
| **1. 能否通过 `dsh` 同款登录方式直接获取 DeepSeek Open Platform API Key（`sk-...`）？** | **不能。** | `dsh` 登录流程通过 `auth_exchange` 返回 `{ token, authorized_url, user? }`，其中 `token` 是 **DSH 账号授权令牌（Account Grant Token）**，随自定义请求头 **`x-dsh-auth-token`** 发送，**不是** `Authorization: Bearer sk-...` API Key；协议中**不存在**任何创建或签发 Open Platform API Key 的接口。 |
| **2. 能否复用 `dsh` 同款登录态直接调用 DeepSeek 官方 `/v1/tools/asr`？** | **可以**（受第一方协议约束，须配合 API Key 主轨组成双轨架构）。 | `speech-to-text-deepseek/src/index.ts:25-32` 已配置 `ASR_PATH = '/v1/tools/asr'`、`ACCEPTS = ['account', 'api-key']`、`ORDER = ['account', 'api-key']`；`speech-to-text-deepseek/README.zh.md:11` 确认账号登录与 API Key 均已支持。 |
| **3. 客户端标识、回调域与服务端校验有哪些硬约束？** | **无硬编码 `client_id`/`client_secret`，但绑定第一方 `/dsh/*` 协议与客户端身份头。** | 仅允许带显式端口的环回 HTTP `redirect_uri`（固定 `/oauth/callback`），浏览器页固定 `/dsh/authorize` 与 `/dsh/authorized`；请求携带 `x-client-platform: desktop-win`、`x-client-version` 等头；**无 Refresh Token**，属第一方接口无第三方 SLA。 |
| **4. 能否扩展复用于 `superagent` 的 DeepSeek 对话模型？** | **可后续独立适配，不建议强绑现有 OpenAI 兼容预设。** | `dsh` 账号对话走 DeepSeek **Messages API**（`POST /v1/messages` + `GET /models` + `x-dsh-auth-token`），而 `superagent` 现有 `LlmRouterService` DeepSeek 预设走 **OpenAI Completions**（`/v1/chat/completions` + `Authorization: Bearer`）。 |

### 1.3 逐项源码证据与约束明细

#### （1）OAuth 2.0 Authorization Code + PKCE (S256) 真实链路

核查 `E:\Project\deepseek-harness\packages\account\deepseek-account\src\protocol.ts`、`src\details.ts` 与 `src\index.ts`：

0. **Platform 双层响应信封（全接口通用，见 `protocol.ts:81-87,114-118,246-293`）**：
   - `platform.deepseek.com` 全部接口响应流限长 **`65_536` 字节**；
   - 若 HTTP `401` 且请求携带 `x-dsh-auth-token`，不读正文直接判定 `AccountUnauthorizedError`（`'expired'`）；
   - JSON 解析后优先检查顶层 **`{ code: 40003 }`**（鉴权失效，同样抛 `AccountUnauthorizedError`）；
   - 正常响应均采用双层信封 **`{ code: 0, data: { biz_code: number, biz_data: unknown } }`**（`biz_code !== 0` 报 `'protocol'`）；仅解包 `data.biz_data` 后再校验各接口的内层业务 Schema。
1. **初始化**：`POST https://platform.deepseek.com/auth-api/v0/dsh/auth_init`（`protocol.ts:98-103`、`index.ts:825-828`），请求体为：
   `{ code_challenge, code_challenge_method: 'S256', state, redirect_uri, locale, login_source: 'desktop' }`。
   解包 `data.biz_data` 后受 Zod `initialization` 约束（`protocol.ts:83-85`）：`{ authorize_url, authorize_id, expires_in }`，且 `authorize_url` 经 `browserUrl()` 严格校验同源及固定路径 **`/dsh/authorize`**（`protocol.ts:45-60`、`index.ts:830`）。
2. **回调约束**：`loginOrigin()`（`protocol.ts:314-324`）强制要求 `redirect_uri` 的 origin 为带显式非零端口的环回 HTTP（`localhost`、`127.0.0.1` 或 `[::1]`），固定回调路径 `/oauth/callback`；校验 `GET`、单一 `code` 参数与 `crypto.timingSafeEqual` 比对单一 `state`。
3. **兑换凭据**：`POST https://platform.deepseek.com/auth-api/v0/dsh/auth_exchange`（`index.ts:847-850`），请求体为：
   `{ code, code_verifier, redirect_uri, device_id, device_model, os_version }`。
   解包 `data.biz_data` 后受 Zod `exchange` 约束（`protocol.ts:87`）：`{ token: /^[\x21-\x7e]+$/, authorized_url, user? }`，完成页严格校验固定路径 **`/dsh/authorized`**（`index.ts:852`）。
4. **资料与钱包余额查询（见 `protocol.ts:114-118`、`details.ts:13-60`）**：
   - 用户资料：`GET https://platform.deepseek.com/auth-api/v0/users/current`，`biz_data` 含 `{ id?, email, mobile?, mobile_number?, id_profile?: { name, picture? } }`；
   - 钱包余额：`GET https://platform.deepseek.com/api/v0/users/get_user_summary`，`biz_data` 为 `{ normal_wallets: Wallet[], bonus_wallets: Wallet[] }`，其中 `Wallet = { currency: 'CNY' | 'USD', balance: string }`；`balance` 须兼容 `big.js` 科学计数法十进制文法 **`/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i`**（如 `0E-16`、`5.0000000000000000`，保留原始字符串；`bonus_wallets` 与充值钱包分离展示，不计入充值余额）。
5. **凭据本质**：`token` 以 **`ACCOUNT_TOKEN_HEADER = 'x-dsh-auth-token'`**（`protocol.ts:6`）传递，而非 `Authorization: Bearer`。

#### （2）`/v1/tools/asr` 双鉴权实证与旧文档勘误

- `E:\Project\deepseek-harness\packages\experimental\speech-to-text-deepseek\src\index.ts`：
  - `L25`：`const ASR_PATH = '/v1/tools/asr'`
  - `L27`：`const ACCEPTS: readonly DeepSeekAuthKind[] = ['account', 'api-key']`
  - `L32`：`const ORDER: readonly DeepSeekAuthKind[] = ['account', 'api-key']`
  - `L59`：通过 `ctx.deepseekAuth.candidates({ consumer: name, accepts: ACCEPTS, billing, destination: { path: ASR_PATH } })` 绑定部署 origin。
- `E:\Project\deepseek-harness\packages\account\deepseek-auth\src\index.ts:230-231`：API Key 通过 `Authorization: Bearer <key>` 发送。
- `E:\Project\deepseek-harness\packages\account\deepseek-account\src\index.ts:527-538`：账号令牌通过 `{ ...clientIdentityHeaders(this.platform, HARNESS_VERSION), 'x-dsh-auth-token': token }` 发送至 `https://api.deepseek.com/v1/tools/asr`。
- **文档勘误说明**：`packages/account/deepseek-auth/README.zh.md` 文末开发备注仍保留早期句子称「`/v1/tools/` 下的语音和文档 API 目前只接受 API 密钥」；但依据仓库当前源码 `speech-to-text-deepseek/src/index.ts:25-32` 与 `speech-to-text-deepseek/README.zh.md:11,69`，`/v1/tools/asr` 实际**已同时接受账号令牌与 API Key**。

#### （3）客户端身份头、版本门控与服务端变更风险

- **Platform 请求头（5 项）**（`client-metadata.ts:30-37`、`client-identity.ts:8-21`、`types.ts:11-12`）：
  `x-client-bundle-id: ''`、`x-client-platform`（按 `process.platform` 映射：`win32 → 'desktop-win'`、`darwin → 'desktop-mac'`、`linux → 'desktop-linux'`，非桌面为 `'web'`）、`x-client-version: <version>`、`x-client-locale: 'zh_CN' | 'en_US'`、`x-client-timezone-offset`（**东正西负的 UTC 偏移秒数**，即 `String(-new Date().getTimezoneOffset() * 60)`）。
- **推理 / ASR 请求头（3 项）**（`deepseek-account/src/index.ts:36,537`）：
  `x-dsh-auth-token`、`x-client-platform`（同上按 `process.platform` 映射）、`x-client-version`（`deepseek-account/package.json:4` 当前为 `0.3.0-rc.2`）。
- **协议风险**：虽然 `deepseek-harness` 仓为 MIT License，允许参考/复用客户端协议实现，但服务端 `/auth-api/v0/dsh/*` 与 `x-dsh-auth-token` 属 DeepSeek 官方第一方应用接口，**不具备公开第三方 OpenAPI SLA**，未来可能收紧客户端版本门控（参考 `llm-deepseek/src/listing.ts:103-116` 的 `client_requirements.min_version` 解析机制）或校验策略。因此 `superagent` **必须以 API Key 作为长期稳定主轨**，将 `dsh` 登录态定位为实验性便捷轨。

#### （4）已知服务端坑与生命周期约束

1. **失效账号令牌大文件上传提前断连**：`speech-to-text-deepseek/README.zh.md:69-70` 明确记载，服务端拒绝失效账号凭据时，可能在读完整个音频上传体前直接销毁 TCP 连接，导致客户端捕获到网络错误（`service-unavailable`）而非 HTTP 401。**缓解方案**：使用账号凭据上传时若遇连接早断/重置，在后台异步探测一次轻量接口 `GET https://platform.deepseek.com/auth-api/v0/users/current`；若返回 HTTP `401` 或顶层 JSON `code === 40003`（`protocol.ts:246,277`），立即判定账号失效、清除本地凭据并提示 `sign-in-required`。
2. **无 Refresh Token**：`deepseek-account/README.zh.md:107` 确认账号令牌无自动刷新流，失效即清除本地记录并引导用户重新登录。
3. **退登与登录取消语义**：
   - 主动退登：必须**先删除本地凭据**，再在后台以指数退避调用 `POST /auth-api/v0/users/logout`（默认最多额外重试 5 次，间隔 1s / 2s / 4s / 8s / 16s，`logout.ts:21-38`）；远端失败绝不恢复本地登录态。
   - 登录取消/超时：后台单次发送 `POST /auth-api/v0/dsh/auth_cancel`（携带 `{ authorize_id, code_verifier }`，`index.ts:890`），不阻塞本地取消。
4. **复用至对话模型的可行性**：
   - `dsh` 的 `llm-deepseek-account`（`packages/llm/llm-deepseek-account/src/index.ts`、`llm-deepseek/src/adapter.ts:130`、`listing.ts:24`、`models.ts:8-22`）走 **Messages API**（`${origin}/v1/messages` + `${origin}/models`，默认模型 `deepseek-flash` / `deepseek-v4-pro`），与 `superagent` 现有 `LlmRouterService`（`packages/builtin-plugins/src/plugin-llm-router/index.ts:686-728`、`packages/shared/src/rpc-protocol.ts:394-404`）的 `createOpenAICompatible`（`https://api.deepseek.com/v1`）**协议不同**。
   - 结论：Phase 34 不强行改造 `LlmRouterService`；先将 `SecretStoreService` 与 `deepseek-account` 封装为独立宿主能力，未来可在 Phase 35+ 按需增加独立的 `deepseek-account` Messages Provider（使用 `@ai-sdk/anthropic` + `x-dsh-auth-token` 自定义头或原生 fetch 适配）。

---

## 2. 务实的双轨认证架构与安全凭据存储

### 2.1 双轨认证定位

| 轨道 | 凭据类型 | 请求头 | 持久化位置 | 定位与稳定性 |
| :--- | :--- | :--- | :--- | :--- |
| **Track A（稳定主轨）** | DeepSeek Open Platform API Key（`sk-...`） | `Authorization: Bearer <key>` | ① 专属语音 Key：`SecretStoreService`（`userdata/secrets.enc.json`，DPAPI 加密）；<br>② 复用现有 DeepSeek LLM Provider Key（读取 `ctx.configPatch.getMerged()` 原始 `llmProviders`，勿调脱敏的 `ctx.llm` 列表接口）或 `DEEPSEEK_API_KEY` 环境变量 | 官方公开接口，长期稳定；零额外协议风险 |
| **Track B（便捷增值轨）** | DSH 同款 OAuth+PKCE 账号令牌 | `x-dsh-auth-token: <token>` + `x-client-platform: desktop-win` + `x-client-version` | `SecretStoreService`（`userdata/secrets.enc.json`，DPAPI 加密） | 复用 `dsh` 官方客户端流程，UI 明确标注「DeepSeek Harness 账号登录（实验性）」；协议变更时平滑引导切回 Track A |

> **现状诊断**：核查 `packages/host-kernel/src/bootstrap.ts:1-21` 与全仓检索，`superagent` 目前**尚未引入 Electron `safeStorage`**；`LlmRouterService`（`packages/builtin-plugins/src/plugin-llm-router/index.ts:780-810`）当前将 Provider `apiKey` 明文写入 `desk.patch.yml`。Phase 34 借机引入统一的 `SecretStoreService`（`ctx.secrets`），语音专属 Key 与账号令牌强制加密落盘，不再向 `desk.patch.yml` 写入任何新增明文凭据（对现有 `llmProviders.deepseek.apiKey` 保持只读兼容复用，不擅自破坏旧配置格式）。

### 2.2 凭据解析优先级与计费安全边界

配置项 `authPreference: 'auto' | 'account' | 'api-key'`（默认 `'auto'`）：

- **`'auto'` 解析顺序**：
  1. 已登录 DeepSeek 账号令牌（Track B，与 `dsh` 的 `ORDER = ['account', 'api-key']` 保持一致）；
  2. 专属语音 API Key（Track A-Voice，`SecretStoreService` key `voice.deepseek.apiKey`）；
  3. 复用的 DeepSeek LLM Provider API Key（Track A-LLM：核查 `plugin-llm-router/index.ts:671,731,735`，`ctx.llm.listProviders()` 与 `getActiveProvider()` 经 `maskProvider()` 已剥离 `apiKey`，故 `VoiceService` 须直接从 **`(await ctx.configPatch.getMerged()).llmProviders`** 读取原始 `apiKey`；优先匹配 `activeLlmProvider` 且为 DeepSeek，其次遍历 `enabled !== false` 中 `provider === 'deepseek'` 或 `baseUrl` origin 匹配 `api.deepseek.com` 的条目）；
  4. 环境变量 `DEEPSEEK_API_KEY`。
- **`'account'`**：仅尝试 Track B；无账号令牌则状态为 `unconfigured`（`reason: 'sign-in-required'`）。
- **`'api-key'`**：仅按 `Track A-Voice → Track A-LLM → DEEPSEEK_API_KEY` 顺序解析。
- **严禁静默跨轨回退扣费**：一旦选定某一轨道发出 `/v1/tools/asr` 请求，若服务端返回 HTTP `401` 或账号失效，**绝不**自动改用另一轨道重试扣费，而是直接上报 `sign-in-required` 或 `api-key-invalid` 并由用户显式操作（与 `dsh` 计费隔离原则一致）。

### 2.3 Electron `safeStorage` 加密存储（`SecretStoreService`）

拟新建 `packages/host-kernel/src/services/secret-store.ts` 并挂载为 `ctx.secrets`：

- **存储路径**：`userdata/secrets.enc.json`（使用现有 `writeAtomic()` 原子写盘，见 `packages/host-kernel/src/services/config-patch.ts:62-71`）。
- **文件格式**：
  ```json
  {
    "version": 1,
    "entries": {
      "voice.deepseek.apiKey": { "cipherBase64": "...", "updatedAt": 1735740000000 },
      "voice.deepseek.account": { "cipherBase64": "...", "updatedAt": 1735740000000 },
      "voice.deepseek.deviceId": { "cipherBase64": "...", "updatedAt": 1735740000000 }
    }
  }
  ```
- **加密适配器接缝**：通过 `HostRuntimeDeps.secretCipher` 注入 `{ isAvailable(): boolean; encrypt(plain: string): Buffer; decrypt(cipher: Buffer): string }`：
  - 生产环境（Electron Main）：绑定 `safeStorage.isEncryptionAvailable` / `encryptString` / `decryptString`（Windows 底层为 DPAPI 当前用户凭据保护）。
  - Vitest 单测环境：注入确定性内存测试加密器，零 Electron 运行时依赖。
- **Fail-Closed 规则**：若生产环境 `isAvailable() === false`，写操作一律抛出安全错误码 `'storage'`，**严禁退化为明文落盘**；读操作失败不崩溃，返回 `{ ok: false, errorCode: 'storage' }`。
- **前端零明文原则**：`voice.getState` / `voice:account-updated` / `voice:state-changed` 仅返回布尔状态与脱敏资料（`hasAccountToken`、`profile`、`hasVoiceApiKey`、`hasLlmDeepSeekKey`、`hasEnvDeepSeekKey`、`effectiveAuthKind`），**任何明文 Token、API Key、PKCE `code_verifier`、`authorize_id`、原始响应正文均严禁跨 IPC 或进入日志**。

### 2.4 Track B 一次性环回 OAuth 服务设计

不同于 `dsh` 依赖常驻 Host WebServer，`superagent` 默认无常驻 HTTP WebServer，因此采用**按需一次性环回 HTTP Server**：

1. 调用 `voice.accountStartSignIn()` 时，主进程调用 `http.createServer()` 并 `listen(0, '127.0.0.1')`，动态获取空闲端口，构造 `redirect_uri = http://127.0.0.1:<port>/oauth/callback`。
2. 仅允许单次尝试（并发调用直接加入当前进行中的尝试并返回快照）。
3. 使用 `shell.openExternal(authorizeUrl)` 在系统默认浏览器打开经同源 + 固定路径 `/dsh/authorize` 校验的授权页。
4. 回调校验与兑换（对齐 `deepseek-account/src/index.ts:595,801-820`）：
   - 先严格校验 `req.headers.host` 解析出的 origin 与本次监听 `http://127.0.0.1:<port>` 一致（防 Host 头欺骗），且路径精确等于 `/oauth/callback`；
   - 若尝试已中止、已收到回调或当前阶段非 `'waiting-browser'`，返回 HTTP **`410`**（`Cache-Control: no-store`）；
   - 对 `GET /oauth/callback?code=...&state=...` 校验单一参数与 `crypto.timingSafeEqual(state)` → 调用 `auth_exchange`（按双层信封解包 `biz_data`）→ 校验 `/dsh/authorized` 并追加 `login_source=desktop` → 加密写入 `SecretStoreService` → 向浏览器写出 `302` 重定向至 `authorized_url`（失败写出 `204`）。
5. **优雅关闭防 TCP `RST`**：写出 `302` / `204` 响应后，**必须先 `await streamPromises.finished(res, { cleanup: true }).catch(() => undefined)`** 等待响应体刷出完成，再执行 `server.closeAllConnections()` + `server.close()`，避免提前断开 TCP 发送 `RST` 导致浏览器收不到 `302` 跳转；无论成功、失败、超时（默认上限 `600_000ms` 且不超过服务端 `expires_in`）、用户取消或 `shell.rebootHost` / `dispose()` 均执行关闭，**零常驻端口残留**。
6. 若初始化后被取消或超时，后台静默发一次 `POST /auth-api/v0/dsh/auth_cancel`。

---

## 3. DeepSeek 官方 ASR API 接入与宿主语音服务架构

### 3.1 端到端进程与服务拓扑

```mermaid
flowchart LR
  subgraph DockWin["#desktop / #overlay (Launchpad)"]
    dockBtn["DeckDockBar 最左侧<br/>VoiceWaveButton"]
  end
  subgraph LauncherWin["#overlay (LauncherPlugin)"]
    spotlight["Spotlight 搜索头栏<br/>自动监听 + 内联波形条 + 敲字取消"]
  end
  subgraph AgentWin["#agent-home / #overlay (AgentPanel)"]
    agentHook["预留扩展口<br/>useVoiceCapture + 光标插入"]
  end
  subgraph Main["Electron Main (Host Cordis)"]
    perm["Session 权限分流闸门<br/>主壳顶层帧 + 按权限白名单"]
    voiceSvc["VoiceService (ctx.voice)<br/>单麦互斥锁 / WAV 校验 / 投递"]
    authMod["DeepSeekAccountClient<br/>一次性 OAuth+PKCE"]
    asrMod["DeepSeekAsrClient<br/>手工 Multipart / 错误分类"]
    secrets["SecretStoreService (ctx.secrets)<br/>Electron safeStorage"]
  end
  subgraph Cloud["DeepSeek 官方云端"]
    platform["platform.deepseek.com<br/>/auth-api/v0/dsh/*"]
    asrApi["api.deepseek.com<br/>POST /v1/tools/asr"]
  end

  dockBtn <-->|"voice.* RPC / voice:*"| voiceSvc
  spotlight <-->|"voice.* RPC / voice:*"| voiceSvc
  agentHook <-.->|"M4 扩展"| voiceSvc
  perm -.->|"拦截 plugin:// 与 video"| dockBtn
  perm -.->|"拦截 plugin:// 与 video"| spotlight
  voiceSvc --> authMod
  voiceSvc --> asrMod
  authMod --> secrets
  asrMod --> secrets
  authMod <-->|"HTTPS"| platform
  asrMod -->|"HTTPS + AbortSignal"| asrApi
```

### 3.2 登录与双触发转写时序

```mermaid
sequenceDiagram
  autonumber
  participant User as 用户
  participant Dock as Dock 波形按钮
  participant Launcher as Spotlight 搜索框
  participant Host as VoiceService (Main)
  participant ASR as DeepSeek /v1/tools/asr

  Note over User,ASR: 场景 A：点击 Dock 最左侧波形按钮
  User->>Dock: 左键单击波形按钮
  Dock->>Host: voice.beginSession({ source: 'dock' })
  Host-->>Dock: { sessionId, allowed: true } (抢占旧会话)
  Dock->>Dock: getUserMedia + AudioWorklet 采集 + 60fps RMS 波形
  User->>Dock: 再次单击停止 (或 VAD 静音停)
  Dock->>Dock: 封装 16kHz mono PCM16 WAV (base64)
  Dock->>Host: voice.transcribe({ sessionId, audioBase64 })
  Host->>Host: 校验 base64 / 字节上限 / WAV 头 / 时长
  Host->>ASR: POST /v1/tools/asr (手工 multipart, redirect: error)
  ASR-->>Host: 200 { text, duration_ms }
  Host->>Host: deliverTranscript -> toggleOverlayView('launcher', { initialQuery: text, skipAutoListen: true, nonce })
  Host-->>Launcher: 展开并填入 text（不触发二次自动开麦）

  Note over User,ASR: 场景 B：打开搜索框自动监听 + 敲字静默取消
  User->>Launcher: Alt+Space 打开 Spotlight
  Launcher->>Host: voice.beginSession({ source: 'launcher-auto' })
  Host-->>Launcher: { sessionId }
  Launcher->>Launcher: 自动开麦 + 内联波形条
  alt 用户开口说话并静音停顿 1.4s
    Launcher->>Host: voice.transcribe({ sessionId, audioBase64 })
    Host->>ASR: POST /v1/tools/asr
    ASR-->>Host: 200 { text }
    Host-->>Launcher: 返回 text 并实时填入 query 触发搜索
  else 用户在输入框敲击任意可打印键 / IME 组字 / 粘贴
    Launcher->>Launcher: 立即中止录音与轨道 (silent: true, 无报错)
    Launcher->>Host: voice.cancelSession(sessionId)
  end
```

### 3.3 Host 模块职责划分

| 拟新建文件 | 所属服务 / 类 | 核心职责 |
| :--- | :--- | :--- |
| `packages/host-kernel/src/services/secret-store.ts` | `SecretStoreService`（`ctx.secrets`） | 封装 Electron `safeStorage` 加密持久化（`userdata/secrets.enc.json`），支持测试注入 `secretCipher` |
| `packages/builtin-plugins/src/plugin-voice/deepseek-account.ts` | `DeepSeekAccountClient` | DSH 同款 OAuth+PKCE、一次性 `127.0.0.1:0` 环回回调、profile/balance 读取、退登指数退避、`auth_cancel`、401/40003 失效清除 |
| `packages/builtin-plugins/src/plugin-voice/asr-deepseek.ts` | `DeepSeekAsrClient` | 规范 WAV 校验、手工字节拼接 `multipart/form-data`、`/v1/tools/asr` 调用、64 KiB 响应体限长、`SpeechFailureCode` 分类与早断连二次探活 |
| `packages/builtin-plugins/src/plugin-voice/host.ts` | `VoiceService`（`ctx.voice`） | 在 `packages/host-kernel/src/services/config-patch.ts`（`DEFAULT_BUNDLE.plugins`，`L47`）增加 `'plugin-voice': { enabled: true }`，在 `packages/builtin-plugins/src/host.ts` `registerBuiltinHostPlugins()` 中使用 `merged.plugins['plugin-voice']?.enabled ?? true` 装配（兼容旧 `userdata/desk.bundle.yml`），并在 `packages/client-shell/src/compositor/shell-slots.ts` 注册 `'voice': 'plugin-voice'`；统一凭据解析、单麦会话互斥、跨窗命令与文本投递、`voice.*` RPC 与 `voice:*` 事件 |

### 3.4 音频规格、Multipart 编码与 `/v1/tools/asr` 契约

- **音频格式硬约束**（与 `dsh` `validateWave()` 对齐）：
  - RIFF / WAVE、PCM（`audioFormat === 1`）、**单声道（`channels === 1`）**、**16,000 Hz**、**16-bit Signed LE**（`byteRate === 32000`、`blockAlign === 2`）；
  - 标准 44 字节头，`riffChunkSize === byteLength - 8`，`dataChunkSize === byteLength - 44` 且为偶数。
- **边界上限**：
  - 最小时长：`0.1s`（`>= 3,244` 字节；**较 `dsh` 原始 `validateWave()` [`speech-to-text/src/wave.ts:11`] 仅要求 `data.length >= 46` 即 1 个采样点主动收紧的防误触下限**；函数保留可选 `minDurationSeconds` 参数，传入 `0` 可退回纯协议 `46B` 边界以便测试）；
  - 最大时长：`120s`（对应 `44 + 120 * 32000 = 3,840,044 B ≈ 3.66 MiB`）；
  - Host IPC 入参上限：`4 MiB`（`4 * 1024 * 1024`），对应规范 base64 字符串长度上限 `Math.ceil(maxAudioBytes / 3) * 4`，并校验 `Buffer.from(encoded, 'base64').toString('base64') === encoded`（参考 `api-speech-to-text/src/index.ts:91-97`）；
  - 上游 DeepSeek 硬上限：`8 MiB`（`8 * 1024 * 1024`）；
  - 响应体读取上限：`64 KiB`（`65_536 B`）。
- **禁止使用 `FormData`（手工字节拼接 Multipart）**：
  - 参照 `E:\Project\deepseek-harness\packages\experimental\speech-to-text-deepseek\src\audio.ts:38-45`，直接用 `Buffer.concat` 拼接 multipart 边界字节体（字段 `name="file"; filename="recording.wav"; Content-Type: audio/wav`），避免 Node/undici 在上传中途被 `AbortSignal` 取消时产生未处理的 Promise rejection。
- **传输策略**：
  - `method: 'POST'`、`redirect: 'error'`（严防重定向泄漏鉴权头）、默认超时 `30_000ms`；
  - `combined = AbortSignal.any([callerSignal, timeoutSignal, revokedSignal])`；
  - **零自动重试**：接口按时长计费且无幂等键；
  - 语言：服务自动检测语言（仅声明 `'auto'`）。

#### HTTP 状态码与 `SpeechFailureCode` 映射表

| 上游结果 | 分类 (`SpeechFailureCode`) | 宿主动作 | UI 恢复提示 |
| :--- | :--- | :--- | :--- |
| `200` + `{ text, duration_ms? }` | 成功 | 返回 `{ text, audioSeconds, inferenceSeconds }` | 空文本提示「未识别到语音」，非空按投递策略填入 |
| `200` 非法 JSON / 缺 `text` | `service-error` | 记录路径与阶段（不记音频/凭据） | 提示服务响应异常，允许重试 |
| `401`（不读响应体即分类） | API Key：`api-key-invalid`<br>账号：`sign-in-required` | 账号态立即清除本地令牌并广播 `voice:account-updated`；不静默跨轨重试 | 引导重新登录或更换 API Key |
| `400` / `413` | `invalid-audio` | 拒绝继续上传 | 提示音频格式或时长超限 |
| `402` | `quota-exceeded` | 保留凭据 | 提示余额不足，附带充值页或切轨道入口 |
| `404` / 传输失败（非取消/超时） | `service-unavailable` | 若为账号态连接早断，异步探活 `users/current` 检测 `401`/`40003` | 提示网络或服务不可用（若探活确权失效则转 `sign-in-required`） |
| `408` / `504` / 本地超时 | `timeout` | 中止请求 | 提示识别超时，允许重试 |
| `429` / `503` | `rate-limited` | 不自动重试 | 提示请求频繁，稍后重试 |
| 响应体 `> 64 KiB` / 其他状态码 | `service-error` | 取消流并释放 | 提示服务错误 |

### 3.5 `voice.*` RPC 与 `voice:*` 事件契约

#### RPC 方法（经 `ctx.gateway.expose()` 注册）

| RPC 方法 | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `voice.getState` | 无 | `VoiceStateSnapshot` | 返回配置、脱敏凭据状态、有效鉴权轨、当前活动会话快照 |
| `voice.getConfig` | 无 | `VoiceConfig` | 读取当前语音配置 |
| `voice.updateConfig` | `Partial<VoiceConfig>` | `VoiceConfig` | Zod 校验后原子写入 `desk.patch.yml` 并广播 |
| `voice.setApiKey` | `apiKey: string` | `VoiceStateSnapshot` | 加密写入 `SecretStoreService`（校验非空/合法 HTTP 头字符） |
| `voice.clearApiKey` | 无 | `VoiceStateSnapshot` | 删除专属语音 Key |
| `voice.accountStartSignIn` | 无 | `DeepSeekAccountState` | 启动一次性环回服务并打开系统浏览器 |
| `voice.accountCancelSignIn` | `attemptId: string` | `DeepSeekAccountState` | 取消登录尝试并后台发送 `auth_cancel` |
| `voice.accountSignOut` | 无 | `DeepSeekAccountState` | 先删本地令牌 + 中止在途请求，再后台退避 `logout` |
| `voice.accountRefreshProfile` | 无 | `DeepSeekAccountState` | 拉取脱敏 `profile` 与 `balance`（遇 401/40003 清除令牌） |
| `voice.beginSession` | `VoiceBeginSessionRequest` | `VoiceBeginSessionResult` | 申请全局单麦采集权；自动向旧持有窗下发 `cancel` |
| `voice.reportSessionState` | `VoiceSessionReport` | `boolean` | 采集窗节流上报阶段与 RMS 电平（~15fps） |
| `voice.transcribe` | `VoiceTranscribeRequest` | `VoiceTranscribeResult` | 校验并转写；支持 `sessionId` 匹配与取消 |
| `voice.cancelSession` | `sessionId: string` | `boolean` | 中止转写 `AbortController` 并广播释放 |
| `voice.deliverTranscript` | `VoiceDeliverRequest` | `{ deliveredTo: string }` | 按触发源与配置展开搜索框或投递至活跃输入目标 |

#### 事件广播（经 `ctx.gateway.broadcast()` 按订阅过滤推送）

- `voice:state-changed`：`VoiceStateSnapshot`（凭据/配置变更时）
- `voice:account-updated`：`DeepSeekAccountState`（登录阶段/资料/过期变更时）
- `voice:session-updated`：`VoiceSessionSnapshot | null`（供各屏 Dock 与浮层同步状态/波形电平）
- `voice:command`：`{ sessionId: string; targetWindowRole: WindowRole; action: 'stop' | 'cancel' }`（跨窗互斥/外部停止）
- `voice:transcript-delivered`：`{ sessionId: string; target: 'launcher' | 'launchpad' | 'agent-composer'; text: string }`

### 3.6 `shell.rebootHost` 热重启、逃生舱与 Vitest 隔离

- **热重启兼容**：参照 `packages/host-kernel/src/bootstrap.ts:4873`（`rebootHost()`），`VoiceService` 全部 RPC 经 `ctx.gateway.expose()`、所有事件/总线订阅与资源清理经 `ctx.effect()` 绑定 Cordis fiber；`dispose()` 时立即：① 中止所有活动转写 `AbortController`；② 通知渲染端取消录音释放麦克风；③ 关闭临时 OAuth 环回 Server；④ 取消后台退登重试定时器。
- **硬件逃生舱**：`activatePanicHatch()` 时联动调用 `ctx.get('voice')?.forceCancelAll()`，立即释放麦克风指示灯与音频轨道。
- **Vitest 测试隔离**：`DeepSeekAsrClient` 与 `DeepSeekAccountClient` 接受可注入 `fetch` 实现与 origin 覆盖（默认仅生产 HTTPS；测试中显式允许 `127.0.0.1` 回环 `serviceDouble`），结合 `HostRuntimeDeps.secretCipher` 注入内存加密器，全程零真实外网请求、遵守 `disableWin32Mutations`。

---

## 4. Dock 最左侧波形语音按钮与搜索框联动体验

### 4.1 落位核查

核实当前源码：
- 统一底栏 Dock 胶囊组件为 **`DeckDockBar`**（`packages/builtin-plugins/src/plugin-deck-hud/DeckHudOverlay.tsx:26-393`），同时被两处复用：
  1. `#desktop` 窗口中的 `DeckHudOverlay`（`packages/client-shell/src/App.tsx:1023`）；
  2. `#overlay` 窗口中的 `LaunchpadPanel`（`packages/builtin-plugins/src/plugin-launchpad/LaunchpadPanel.tsx:551`、`App.tsx:1658`）。
- **按钮唯一落位**：置于 `DeckDockBar` 内部**最左侧**（`{hasPinnedButtons && (` 块，即 `L66` 设置按钮之前），右侧紧接一根 `1px` `--desk-separator` 分隔线。
- **单测兼容与独立选择器**：
  - 语音按钮右侧分隔线必须使用独立属性 **`data-deck-hud-voice-separator="true"`**，**严禁复用** `data-deck-hud-pinned-separator="true"`，以免破坏 `tests/phase24-dock-topbar-codex.test.ts:221-228` 通过 `html.indexOf('data-deck-hud-pinned-separator="true"')` 断言 `sepIdx > filesIdx` 的既有单测；
  - `DeckDockBar` 通过可选 props（如 `voice?: VoiceDockButtonProps`）接入，未传入时不渲染语音按钮与分隔线（保障 `tests/launchpad-navigation.test.ts:276` 无 RPC 静态渲染兼容）；
  - 同步更新 `DeckHudOverlay.tsx:453-462` 的空舞台提前 `return null` 守卫，纳入语音按钮可见条件。
- 尺寸自适应跟随 `getDeckHudMetrics(deckState.deckHudSize)`（`packages/shared/src/deck-layout.ts:57-92`，栏高 32–72px）：按钮直径等于 `hud.itemHeightDip`，波形 SVG 尺寸按 `hud.homeIconSize` 等比缩放。

### 4.2 扁平视觉、6 态反馈与零重排波形动画（严格遵守 `ui-appearance` 与 `docs/18`）

新建轻量共用组件 `packages/builtin-plugins/src/plugin-voice/VoiceWaveButton.tsx`（由 `DeckDockBar` 与 `LauncherPlugin` 共用，遵守 `flat-ui-guard.test.ts` 全 7 条规则）：

| 状态 | 视觉表现（纯 `--desk-*` Token） | 图标/波形行为 | 可达性与提示 |
| :--- | :--- | :--- | :--- |
| **`idle`（已就绪静置）** | 透明底，`--desk-text-secondary`，hover 叠加 `--desk-bg-hover` | 5 根圆端竖条静态波形，比例 `[0.32, 0.68, 1.0, 0.68, 0.32]` | `title`：「点击语音输入（右键取消 / 设置）」 |
| **`unconfigured`（未配置凭据）** | 透明底，`--desk-text-tertiary`，右上角 6px 圆点 `var(--desk-warning)` | 静态波形（点击直达 `agent-settings?tab=voice`） | `aria-label`：「未配置语音识别凭据，点击前往设置」 |
| **`requesting`（申请麦克风）** | 底 `--desk-info-soft`，字 `--desk-info` | 波形轻微低幅呼吸（`opacity`） | `role="status"`：「正在开启麦克风…」 |
| **`recording`（监听中）** | 底 `--desk-info-soft`，描边 `1px solid var(--desk-info)`，前景 `--desk-info` | Dock 5 条 / 搜索框 12 条实时 RMS 驱动 **`transform: scaleY(...)`** | 点击停止并转写；右键取消（`Esc` 按承载窗焦点策略生效） |
| **`transcribing`（转写中）** | 底 `--desk-bg-control`，描边 `1px solid var(--desk-border-strong)`，前景 `--desk-info` | 简洁加载点或静态等高条 + `text-[length:var(--desk-fs-xs)] tabular-nums` 短文案 | 点击取消等待 |
| **`error`（失败提示）** | 底 `--desk-danger-soft`，前景 `--desk-danger` | 静态波形 + 2.5s 自动回退或 hover 查看错误文案 | `sign-in-required` / `api-key-invalid` 点击直达语音设置 |

**硬性合规约束**：
1. 零裸 `#hex` / `rgb()` / `rgba()` / `hsl()`；零渐变；零 `backdrop-filter`；零内联 `boxShadow`；零 `rounded-[Npx]`；零 Tailwind 调色板类。
2. 过渡属性仅限 `transform`、`opacity`、`background-color`、`border-color`、`color`；时长与缓动只用 `--desk-duration-fast` / `--desk-duration-base` / `--desk-ease-out`。
3. 所有字号必须使用 Tailwind v4 合法写法 `text-[length:var(--desk-fs-xs)]`（避免 `docs/18 §9.3` 记载的 `text-[var(--desk-fs-*)]` 解析为 `color` 的静默失效坑）；数字/计时一律 `tabular-nums`。
4. **波形零重排**：通过 `requestAnimationFrame` 直接写 `<rect>`/`<span>` 的 `style.transform = scaleY(...)`（`transform-origin: center`），不改 `height`，不触发 React 重渲染。
5. **`prefers-reduced-motion: reduce`**：冻结波形逐帧跳动，保持清晰的 `--desk-info` 高亮静态波形 + 文本提示以区分监听态。
6. 静置波形图标保持中性色，不滥用 `packages/shared/src/icon-colors.ts` 制造彩色噪音；`flat-light` 与 `flat-dark` 双主题对比度一致。

### 4.3 双触发模式状态机与投递规则

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> unconfigured: 凭据缺失
  unconfigured --> idle: 登录或配置 API Key
  idle --> requesting: 点击 Dock / 打开搜索框(autoListen) / 点击搜索框波形
  requesting --> recording: getUserMedia 成功
  requesting --> error: 权限拒绝 / 无设备
  requesting --> idle: 取消 / 敲字 / 关闭搜索框
  recording --> transcribing: 再次点击 / VAD 静音停 / 达 120s 上限
  recording --> idle: 右键 / Esc / 敲字静默取消 / 关闭搜索框 / 抢占
  transcribing --> idle: 转写成功并投递 / 取消 / 关闭
  transcribing --> error: ASR 失败 / 401 / 超时 / 断网
  error --> idle: 超时自动恢复 / 点击确认
```

#### 模式 ①：点击 Dock 最左侧波形按钮

- **交互与 `WS_EX_NOACTIVATE` 焦点约束**：
  - 鼠标交互：左键单击开始监听 → 再次左键单击停止并转写 → 右键单击取消丢弃。
  - `Esc` 取消策略：在 `deck` 阶段，宿主对 `#desktop` 启用了 Win32 `WS_EX_NOACTIVATE`（`bootstrap.ts:950-961`）且 `DeckDockBar` `onMouseDown` 调用 `e.preventDefault()` 以免抢走外部前台应用焦点，**严禁为语音功能移除 `WS_EX_NOACTIVATE`**。无焦点 `#desktop` Dock 录音期间窗口内 `keydown(Escape)` 不会触发，改为由 Host `VoiceService` **仅在 Dock 语音会话活跃期临时注册全局 `Escape` 取消热键**（会话结束、取消、异常或 `rebootHost` 时立即注销；若全局热键注册失败则平滑降级为鼠标左/右键控制，常态绝不劫持 `Esc`）。持有焦点的 `#overlay`（`LaunchpadPanel` / `LauncherPlugin`）直接由窗口内 `keydown(Escape)` 取消。
- **跨屏与多窗复用**：点击 `#desktop` 底栏或 `LaunchpadPanel` 底栏的波形按钮，均通过 `voice.beginSession({ source: 'dock' | 'launchpad-dock' })` 注册会话。
- **投递策略（配置项 `dockDeliveryMode`，默认 `'launcher-fill'`）**：
  - **`'launcher-fill'`**（默认）：转写完成后由 Host 调用 `toggleOverlayView('launcher', { initialQuery: text, skipAutoListen: true, nonce })` 展开搜索框并填入 `text`；`LauncherPlugin` 按 `initialContext?.nonce` 刷新，保障冷启动、已打开态及 `140ms` 退场动画态（`closing === true`）下均不丢文本。**关键防环**：携带 `skipAutoListen: true` 标志，严禁「展开搜索框 → 触发自动监听 → 死循环」。
  - **`'active-target'`**：若 `agent-home` 或 `agent-panel` 正聚焦，通过 `voice:transcript-delivered` 直接填入智体输入框（不覆盖用户草稿，插入光标处）；否则回落为 `'launcher-fill'`。
  - 若在 `LaunchpadPanel` 内发起，默认回填 Launchpad 搜索框过滤应用，或按配置切至 Spotlight。

#### 模式 ②：打开搜索框（`LauncherPlugin` / Spotlight）自动开始监听

- **默认与开关**：配置项 `autoListenOnLauncherOpen`，**默认 `false`**（保护隐私，避免每次按 `Alt + Space` 意外激活系统麦克风提示灯）；可在「设置 → 语音输入」或搜索框波形按钮的右键快捷菜单中一键切换。
- **启动前提（全部满足才自动开麦）**：
  1. `autoListenOnLauncherOpen === true`；
  2. `mode === 'search'` 且 `!exiting`；
  3. 未收到 `skipAutoListen: true` 且初始 `query` 为空；
  4. 当前凭据状态为就绪（若未配置，静默不弹窗、不报错，仅在波形按钮展示提示角标）。
- **搜索框 UI 落位**：`packages/builtin-plugins/src/plugin-launcher/LauncherPlugin.tsx:515-555` 搜索头栏内，位于输入框与 `Ctrl+↵ 对话` 按钮之间嵌入紧凑内联波形条（12 根竖条）+ 启停按钮，仅在监听/转写/错误态展开波形宽度，静置态只占一个紧凑图标位。
- **绝不抢键盘输入硬规则（优先级最高）**：
  - 监听搜索输入框 `onKeyDown`（任意可打印单字符且非 `Ctrl`/`Meta`/`Alt` 修饰键）、`onCompositionStart`（中文/日文输入法组字启动）、`onPaste` 或 `query` 变为非空 → 立即调用 `cancel({ silent: true })` 中止录音并释放音轨，**零错误提示、零焦点抖动**。
- **VAD 静音自动结束（可选配置）**：
  - `vadEnabled`（默认 `true`）、`vadSpeechThresholdRms`（默认 `0.025`）、`vadSilenceMs`（默认 `1400ms`）。
  - **防误切起音保护**：必须先检测到连续 `>= 180ms` 的有效语音（`RMS >= vadSpeechThresholdRms`）才进入「已开口」态并启用静音倒计时；若打开搜索框后用户思考超过 `10s` 始终未开口，自动静默停止并释放麦克风，避免白占硬件。
- **`Esc` 与关闭语义**：
  - 若本次录音由 **自动监听** 发起，按 `Esc` 直接**取消录音 + 关闭搜索框**（符合按 `Alt + Space` 误开后一下 `Esc` 退出的肌肉记忆）；
  - 若本次录音由用户 **手动点击** 搜索框内波形按钮发起，第一下 `Esc` 仅取消录音并保留搜索框，第二下 `Esc` 关闭搜索框；
  - 点击遮罩、失焦隐藏或 `exiting === true` 时，立即递增 `generation` 序号并中止录音与在途转写，丢弃一切迟到结果。
- **转写结果填入策略**：默认 `launcherAutoSubmit: 'none'`——仅将转写文本填入 `query` 实时触发应用/窗口/文件/安全计算器检索，用户确认后按 `Enter` 启动或按 `Ctrl + Enter`（`LauncherPlugin.tsx:385,542`）派发至默认搜索路由。绝不未经确认自动打开应用或发出 AI 消息。

---

## 5. Electron 多窗口音频采集、权限与安全边界

### 5.1 Renderer 与 Host 职责边界

| 层次 | 负责事项 | 明确禁止 |
| :--- | :--- | :--- |
| **Renderer（受信任主壳）** | `navigator.mediaDevices.getUserMedia`、`AudioWorkletNode` 采集与在线下采样（回退 `MediaRecorder`）、16kHz mono PCM16 WAV 封装、本地 60fps RMS 驱动波形与前端 VAD | 严禁读取或缓存 API Key / 账号 Token；严禁直连 `api.deepseek.com` 或 `platform.deepseek.com` |
| **Host（Electron Main）** | `SecretStoreService`（`safeStorage`）、一次性 OAuth 环回服务、`/v1/tools/asr` HTTPS 请求、全局单麦互斥会话锁、权限闸门、跨窗广播与投递 | 严禁向 `plugin://` 沙箱或远程移动端暴露麦克风控制与语音凭据 RPC |

### 5.2 音频采集管线：`AudioWorkletNode` 主方案 + `MediaRecorder` 回退

对比 `dsh`（Web 浏览器端 `packages/experimental/client-ui-voice-input/src/client/audio.ts:95-147`）采用的 `MediaRecorder + decodeAudioData + OfflineAudioContext` 方案：

- **`superagent` 选择 `AudioWorkletNode` 作为主采集管线**：
  1. 独立高优音频渲染线程运行，在 Electron 多窗或开启 `backgroundThrottling` 时比主线程回调更稳定、无丢帧；
  2. 在线线性重采样至 16kHz mono `Int16` 并分块推送（每帧顺带回传 RMS 电平），停录瞬间直接拼 44B WAV 头即可上传，**零二次编解码延迟**；
  3. 严格控制内存上限（120s 封顶 ≈ 3.84 MB）。
- **回退策略**：若 `AudioWorklet` 加载失败（如异常音频驱动或打包 URL 异常），自动无缝回退至 `MediaRecorder + decodeAudioData + OfflineAudioContext` 管线。
- **构建与 CSP 注意事项**：
  - 在 Vite 8 中对 `.ts` 文件使用裸 `?url` 会按静态资产原样输出未编译的 `.ts`，导致 `audioWorklet.addModule()` 直接解析失败；因此统一使用 Vite 标准编译查询 **`import workletUrl from './pcm-capture.worklet?worker&url'`**，自动将 `.ts` 独立转译为自包含 `.js` 并生成基于 `import.meta.url` 的相对路径，兼容开发态 `http://localhost:*` 与打包态 `app.asar` 内 `file://`，**无需改动 `electron.vite.config.ts` 的 `rollupOptions.input`**。
  - `packages/client-shell/index.html:7` 当前 CSP（`default-src 'self'; script-src 'self' 'unsafe-inline'; ... media-src 'self' data: blob: sa-preview:;`）未声明 `worker-src` 且 `script-src` 不含 `blob:`；须在 `index.html:7` 显式补齐 **`worker-src 'self';`**，并**严禁在未调整 CSP 下使用 `blob:` Worklet**。若特定 `file://` 环境 Worklet 加载异常，自动回退至 `MediaRecorder + OfflineAudioContext`（现有 `media-src` 已允许 `blob:`）。

### 5.3 多窗口独占协调与状态同步

- **全局单麦互斥**：`VoiceService` 仅持有一个 `activeSession`（含 `sessionId`、`ownerWindowRole`、`ownerDisplayId`、`source`、`startedAt`、`phase`）。任何窗口发起 `voice.beginSession()` 时，若已存在旧会话且不属于当前请求，Host 立即向旧持有窗下发 `voice:command: { sessionId: oldId, action: 'cancel' }`，彻底消除「Dock 与搜索框双麦并发抢占」或「副屏幽灵录音」。
- **波形与状态节流**：采集窗内部通过 `rAF` 60fps 直接读取本地 RMS 渲染波形；同步至 Host 再广播给其他窗口/副屏 Dock 时，状态变更立即推送，电平数值节流至 **~15fps（≈66ms）**，且仅在 `recording` 态发送，避免 IPC 抖动。

### 5.4 Electron 权限闸门与沙箱隔离

核实现状：`packages/host-kernel/src/bootstrap.ts` 当前**未注册** `session.defaultSession.setPermissionRequestHandler` / `setPermissionCheckHandler`（Chromium 默认放行本地主壳页面的 `navigator.clipboard.writeText()` 等权限）；一旦注册，`defaultSession` 下全部 45 类 Web 权限均由其接管（见 `electron.d.ts:14421-14438`），**绝不可**采用「仅放行 `media`、其余默认拒绝」的一刀切策略，否则会误杀主壳内 `AgentPanel`/`MarkdownMessage`/`ConversationStream`/`ToolCallDetailsView`/`AgentSettingsPanel`/`RouterViewerPanel`/`RemoteBridgeSettingsTab` 等全部剪贴板写入。

在 `bootstrap.ts` 的 `app.whenReady()`（`L5283` 附近）中新增集中权限分流闸门：

1. **三联受信任顶层帧判定（防御 Tier 1 `plugin://` `iframe` 同 `WebContents.id` 越权）**：
   - **前提**：Tier 2 插件为独立 `WebContentsView`（`webContents.id` 不同），但 Tier 1 插件是以 `<iframe sandbox="allow-scripts" src="plugin://...">` 直接嵌在 `#desktop`、`#agent-home`（L2 详情槽位）和 `#edge-dock` 内的子帧，**其 `webContents.id` 与宿主窗口完全一致**（见 `iframe-slot.tsx:318-327`、`App.tsx:926-936,1966-1983`）。因此必须同时满足三项条件才视为受信任主壳顶层帧：
     1. `webContents != null` 且 `webContents.id` 属于 `getAllWindows()` 登记的主壳 `BrowserWindow` 窗口池（覆盖全部 10 类主壳窗口角色）；
     2. `details.isMainFrame === true`（且 `setPermissionCheckHandler` 下 `details.embeddingOrigin` 为空），拒绝一切嵌套子帧；
     3. `details.requestingUrl`、`requestingOrigin`、`details.securityOrigin` 均**不以 `plugin:` 或 `sa-preview:` 开头**，且严格匹配主壳源（开发态匹配 `new URL(process.env.ELECTRON_RENDERER_URL).origin`；生产态 `requestingUrl` 去除 hash/query 后经 `fileURLToPath` 严格等于 `path.resolve(repoRoot, 'out', 'renderer', 'index.html')`）。
2. **按 `permission` 分流策略**：
   - **非受信任主壳顶层帧**（Tier 1 `plugin://` `iframe`、Tier 2 `WebContentsView`、外部页面、`webContents === null`）：**一律拒绝全部 Web 权限**（沙箱剪贴板/通知走既有 `window.superagent` SDK RPC + `SandboxHostService` 审批）。
   - **受信任主壳顶层帧（全部 10 类 `BrowserWindow`）**：
     - `'clipboard-sanitized-write'`、`'fullscreen'`：**显式放行**（保障既有复制代码/消息/链接与全屏切换零回归）；
     - `'media'`：**仅限语音白名单窗口角色**（`desktop`、`overlay`、`agent-home`、`agent-settings`），并严格区分两个 Electron API 的不同字段名（见 `electron.d.ts:10166` vs `electron.d.ts:24480`）：
       - `setPermissionCheckHandler`：校验 **`details.mediaType === 'audio'`**（拒绝 `'video'` 与 `'unknown'`）；
       - `setPermissionRequestHandler`：校验 **`Array.isArray(details.mediaTypes) && details.mediaTypes.length === 1 && details.mediaTypes[0] === 'audio'`**（拒绝 `'video'`、空数组或混合请求）；
     - `'display-capture'`、`'geolocation'`、`'geolocation-approximate'`、`'hid'`、`'usb'`、`'serial'`、`'midi'`、`'midiSysex'`、`'openExternal'`、`'clipboard-read'`、`'notifications'`、`'fileSystem'` 等高危及未列明权限：**一律拒绝**。
3. **远程连接 ACL 硬黑名单隔离**：在 `packages/builtin-plugins/src/plugin-remote-bridge/acl.ts:34-54` 的 `FORBIDDEN_RPC_PREFIXES` 中显式追加 `'voice.'`，与 `REMOTE_RPC_ALLOWLIST` 构成双重拦截，永不向远程移动端暴露凭据管理、OAuth 登录或本地麦克风会话接口。
4. **拒绝与设备异常降级**：
   - `NotAllowedError` → 提示「麦克风权限被拒绝」，提供按钮调用 `os.launchApp('ms-settings:privacy-microphone')` 打开 Windows 麦克风隐私设置；
   - `NotFoundError` / `OverconstrainedError` → 若指定了非默认 `deviceId`，自动清除绑定并回退系统默认设备提示重试；
   - `track.onended` / `navigator.mediaDevices.ondevicechange`（拔出耳机麦克风）→ 立即安全终止并提示「麦克风已断开」。

### 5.5 零泄漏清理矩阵

| 触发场景 | 清理动作 |
| :--- | :--- |
| `getUserMedia` 弹窗未返回时用户已取消 | Promise settle 后检测 `aborted === true`，立即对所有 `track.stop()`，不建 `AudioContext` |
| 重复调用 `dispose()` | 幂等共享同一 `disposal` Promise：中止信号 → 停 `track` → 断节点 → `audioContext.close()` → 释放缓冲 |
| 页面隐藏 / 切后台（`visibilitychange`） | 若处于 `requesting` / `recording` 且来自自动监听，立即取消释放 |
| 窗口关闭 / `shell.rebootHost` | Host 广播取消并清理 `activeSession`，关闭临时 OAuth 环回 Server |
| 系统锁屏 / 挂起（`powerMonitor`） | 复用 `bootstrap.ts` 现有 `lock-screen` / `suspend` 监听器，强制取消活动语音会话 |
| 逃生舱（`Ctrl + Alt + Shift + Esc`） | `activatePanicHatch()` 调用 `forceCancelAll()`，立即释放所有音轨 |

### 5.6 预留 Agent 输入框扩展口

在 `packages/builtin-plugins/src/plugin-voice/useVoiceCapture.ts` 封装与 UI 解耦的采集 Hook（暴露 `start`、`stop`、`cancel`、`phase`、`levelRef`、`errorCode`）。`AgentPanel.tsx`（`L813` 已存在 `textareaRef`）在 M4 接入时只需：
1. 在录音前捕获光标版本化选区快照 `{ selectionStart, selectionEnd, draftVersion }`；
2. 监听 `voice:transcript-delivered`（`target === 'agent-composer'`）或直接由输入栏麦按钮触发 `useVoiceCapture`；
3. 仅当草稿版本仍有效且输入框未锁定时插入纯文本（冲突时暂存供用户手动点击插入，参考 `dsh` `VoiceInput.tsx:154-155`）。

---

## 6. 数据契约（严格遵守 `@superagent/shared` 双出口规范）

> 依据 `.agents/skills/module-development/SKILL.md` §3.1：Renderer 由 `electron.vite.config.ts` 别名指向 `packages/shared/src/client.ts`，**严禁向 `client.ts` 引入 `zod` 运行时**。

### 6.1 新建 `packages/shared/src/voice.ts`（零 `zod`，从 `client.ts` 与 `index.ts` 双出口导出）

```ts
export const VOICE_SAMPLE_RATE = 16_000
export const VOICE_CHANNELS = 1
export const VOICE_BYTES_PER_SAMPLE = 2
export const VOICE_BYTE_RATE = 32_000
export const VOICE_MIN_DURATION_SECONDS = 0.1
export const VOICE_MAX_DURATION_SECONDS = 120
export const VOICE_DEFAULT_MAX_AUDIO_BYTES = 4 * 1024 * 1024 // Host IPC 接收上限
export const VOICE_UPSTREAM_MAX_BYTES = 8 * 1024 * 1024      // DeepSeek /v1/tools/asr 上限
export const VOICE_MAX_RESPONSE_BYTES = 64 * 1024
export const VOICE_REQUEST_TIMEOUT_MS = 30_000

export type VoiceAuthPreference = 'auto' | 'account' | 'api-key'
export type VoiceAuthKind = 'account' | 'api-key-voice' | 'api-key-llm' | 'api-key-env'
export type VoiceDockDeliveryMode = 'launcher-fill' | 'active-target'
export type VoiceLauncherAutoSubmit = 'none'
export type VoiceTriggerSource = 'dock' | 'launchpad-dock' | 'launcher-auto' | 'launcher-manual' | 'agent-composer'

export type SpeechFailureCode =
  | 'sign-in-required'
  | 'api-key-invalid'
  | 'rate-limited'
  | 'quota-exceeded'
  | 'service-unavailable'
  | 'invalid-audio'
  | 'timeout'
  | 'service-error'
  | 'storage'

export type VoiceSessionPhase = 'idle' | 'requesting' | 'recording' | 'transcribing' | 'error'

export interface VoiceConfig {
  enabled: boolean
  authPreference: VoiceAuthPreference
  autoListenOnLauncherOpen: boolean
  dockDeliveryMode: VoiceDockDeliveryMode
  launcherAutoSubmit: VoiceLauncherAutoSubmit
  vadEnabled: boolean
  vadSpeechThresholdRms: number
  vadSilenceMs: number
  maxDurationSeconds: number
  preferredDeviceId?: string
  platformOrigin?: string
  inferenceOrigin?: string
}

export interface DeepSeekAccountProfileView {
  id: string | null
  name: string | null
  contact: string | null
  avatarUrl?: string | null
}

export interface DeepSeekAccountWalletView {
  currency: 'CNY' | 'USD'
  balance: string
}

export interface DeepSeekAccountAttemptView {
  id: string
  phase: 'initializing' | 'waiting-browser' | 'exchanging' | 'committing' | 'succeeded' | 'cancelled' | 'expired' | 'failed'
  expiresAt?: number
  errorCode?: 'no-response' | 'network' | 'protocol' | 'expired' | 'storage'
}

export interface DeepSeekAccountState {
  status: 'signed-out' | 'signed-in'
  attempt: DeepSeekAccountAttemptView | null
  profile: DeepSeekAccountProfileView | null
  balances: DeepSeekAccountWalletView[]
  bonusBalances: DeepSeekAccountWalletView[]
  usageUrl: string
  topUpUrl: string
}

export interface VoiceCredentialSummary {
  hasAccountToken: boolean
  hasVoiceApiKey: boolean
  hasLlmDeepSeekKey: boolean
  hasEnvDeepSeekKey: boolean
  effectiveAuthKind: VoiceAuthKind | null
  unavailableReason: 'sign-in-required' | null
}

export interface VoiceSessionSnapshot {
  sessionId: string
  ownerWindowRole: string
  ownerDisplayId?: string
  source: VoiceTriggerSource
  phase: VoiceSessionPhase
  level: number
  startedAt: number
  errorCode?: SpeechFailureCode
}

export interface VoiceStateSnapshot {
  config: VoiceConfig
  credentials: VoiceCredentialSummary
  account: DeepSeekAccountState
  activeSession: VoiceSessionSnapshot | null
}

/**
 * 浏览器与 Node 通用的纯 DataView WAV 校验函数（零 Buffer / zod 依赖）。
 * 默认 `minDurationSeconds = 0.1`（>= 3,244 B，较 dsh `46 B` 下限主动收紧防误触）；
 * 传入 `0` 可退回纯协议 `>= 46 B` 边界校验。
 */
export function validateWavePcm16(
  bytes: Uint8Array,
  maxDurationSeconds: number = VOICE_MAX_DURATION_SECONDS,
  minDurationSeconds: number = VOICE_MIN_DURATION_SECONDS
): number
```

> 注：其余配套纯函数 `DEFAULT_VOICE_CONFIG`、`normalizeVoiceConfig()`、`encodeWavePcm16(samples: Float32Array | Int16Array)`、`isValidBase64Audio()` 亦一并放入 `voice.ts`（全部使用 `DataView` / `Uint8Array`，零 Node 专属 API，保障 Renderer 与 Node 单测双向复用）。

### 6.2 `packages/shared/src/schemas.ts`（仅 Main / Preload / Test 消费）

新增：
- **语音配置与 RPC 校验**：
  - `VoiceConfigSchema`（严格限制 `vadSpeechThresholdRms ∈ [0.005, 0.25]`、`vadSilenceMs ∈ [400, 5000]`、`maxDurationSeconds ∈ [5, 120]`、Origin 仅允许 HTTPS 或显式回环 HTTP）；
  - `VoiceBeginSessionRequestSchema`、`VoiceTranscribeRequestSchema`、`VoiceDeliverRequestSchema`、`DeepSeekAsrResponseSchema`；
- **DeepSeek Platform 双层信封与业务 Schema**（对齐 `protocol.ts:81-87,274-293`、`details.ts:6-17`）：
  - `DeepSeekPlatformEnvelopeSchema`（`z.object({ code: z.literal(0), data: z.object({ biz_code: z.number().int(), biz_data: z.unknown() }) })`；先于信封校验捕获 `{ code: 40003 }` 判鉴权失效）；
  - `DeepSeekAuthInitBizDataSchema`（`{ authorize_url, authorize_id, expires_in }`）；
  - `DeepSeekAuthExchangeBizDataSchema`（`{ token: z.string().regex(/^[\x21-\x7e]+$/), authorized_url, user: z.unknown().optional() }`）；
  - `DeepSeekUserCurrentBizDataSchema`（`{ id?, email, mobile?, mobile_number?, id_profile?: { name, picture? } }`）；
  - `DeepSeekUserSummaryBizDataSchema`（`{ normal_wallets, bonus_wallets }`，其中 `balance` 匹配 `/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i`）。

### 6.3 需同步扩展的现有契约与接入文件

| 文件 | 变更内容 |
| :--- | :--- |
| `packages/shared/src/rpc-protocol.ts` | `DeskBundleConfig` / `DeskPatchConfig` / `MergedDeskConfig` 增加 `voice` 字段 |
| `packages/shared/src/agent.ts`（`L1795-L1819`） | `AgentSettingsTab` 增加 `'voice'`；新增 `LauncherOverlayContext { initialQuery?: string; skipAutoListen?: boolean; nonce?: number }` 及 `OverlayViewContext = AgentOverlayContext \| LauncherOverlayContext` |
| `packages/host-kernel/src/types.ts`（`L723-L727`） | 新增 `SecretStoreServiceContract`、`VoiceServiceContract`、`HostRuntimeDeps.secretCipher?`；拓宽 `HostRuntimeDeps.toggleOverlayView` 上下文参数以接受 `OverlayViewContext`；在 `declare module '@deepseek-ai/cordis'` 挂载 `secrets` 与 `voice` |
| `packages/host-kernel/src/bootstrap.ts`（`L371,L514-L522,L2692-L2696,L4473-L4478,L4527-L4532,L5283`） | 拓宽 `activeOverlayContext` / `normalizeOverlayContext` / `toggleOverlayView` / `shell.toggleOverlay` / `shell.getOverlayState` 透传 `LauncherOverlayContext`；注册 `session.defaultSession` 双权限分流处理器（含 `isMainFrame` + 源校验 + `mediaType`/`mediaTypes` 区分） |
| `packages/host-kernel/src/services/config-patch.ts`（`L47-L60`） | `DEFAULT_BUNDLE.plugins` 增加 `'plugin-voice': { enabled: true }`，合并并校验 `voice` 配置段 |
| `packages/builtin-plugins/src/plugin-remote-bridge/acl.ts`（`L34-L54`） | `FORBIDDEN_RPC_PREFIXES` 显式追加 `'voice.'` |
| `packages/client-shell/src/window-hash.ts`（`L29-L38`） | `parseWindowHashParams()` 增加 `rawTab === 'voice'`（避免 `#agent-settings?tab=voice` 冷启动回退到「外观」Tab） |
| `packages/client-shell/src/compositor/shell-slots.ts`（`L9-L28`） | `ShellSlotId` 与 `SHELL_SLOT_PLUGIN_IDS` 增加 `'voice': 'plugin-voice'` |
| `packages/client-shell/src/App.tsx`（`L1436-L1489,L1710-L1793`） | `OverlayApp` 在 `shell.getOverlayState` 与 `overlay:view` 中同步 `launcherContext` 并透传 `<LazyLauncherPlugin initialContext={launcherContext} />` |
| `packages/client-shell/index.html`（`L7`） | CSP 补齐 `worker-src 'self';`（禁止未放开 CSP 使用 `blob:` Worklet） |
| `packages/builtin-plugins/src/plugin-launcher/LauncherPlugin.tsx`（`L46,L154`） | `LauncherPluginProps` 增加 `initialContext?: LauncherOverlayContext \| null`，以 `useEffect([initialContext?.nonce])` 处理冷启动/打开态/退场态投递刷新与 `skipAutoListen` |

---

## 7. 分阶段实施路线（Phase 34 · M1–M4）

| 里程碑 | 范围与涉及文件 | 核心交付与验证门槛 |
| :--- | :--- | :--- |
| **M1 · 底座与 API Key 主轨** | `packages/shared/src/voice.ts`、`client.ts`、`schemas.ts`、`rpc-protocol.ts`、`agent.ts`（`LauncherOverlayContext`）；`packages/host-kernel/src/services/secret-store.ts`、`config-patch.ts`（`DEFAULT_BUNDLE.plugins`）、`types.ts`、`bootstrap.ts`（`safeStorage` + Session 权限分流闸门 + 浮层上下文透传）；`packages/builtin-plugins/src/plugin-remote-bridge/acl.ts`（`'voice.'` 黑名单）；`packages/builtin-plugins/src/plugin-voice/asr-deepseek.ts`、`host.ts`、`packages/builtin-plugins/src/host.ts` | `SecretStoreService` fail-closed 加密存储；按 `permission` 分流的主壳顶层帧权限闸门（保留剪贴板写入与全屏、拦截 Tier 1 `iframe` 与 Tier 2 `WebContentsView`、区分 `mediaType`/`mediaTypes`）；`acl.ts` 硬拦截 `'voice.'`；规范 WAV 校验（默认 `0.1s` / 支持 `0` 退回 `46B`）+ 手工 multipart `/v1/tools/asr` 客户端；复用 `configPatch.getMerged().llmProviders` 的 DeepSeek Key / 环境变量 / 专属 Key；`tests/phase34-voice-asr.test.ts` 全绿 |
| **M2 · DSH 登录轨与设置页** | `packages/builtin-plugins/src/plugin-voice/deepseek-account.ts`；`packages/client-shell/src/window-hash.ts`（`rawTab === 'voice'`）；`packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel.tsx`（新增「语音输入」Tab） | Platform 双层信封解包（`{ code: 0, data: { biz_code, biz_data } }`）与 `40003` 失效判定；`GET /api/v0/users/get_user_summary` 余额读取（兼容科学计数法、`normal_wallets`/`bonus_wallets` 分离）；一次性 `127.0.0.1:0` 环回 OAuth+PKCE（`req.headers.host` 校验、`410` 拒绝重复回调、`finished(res)` 后再关连接）；退登指数退避、`auth_cancel`、早断连二次探活；设置页双轨与 VAD 配置 + `#agent-settings?tab=voice` 冷启动直达；`tests/phase34-deepseek-account.test.ts` 全绿 |
| **M3 · 采集管线、Dock 最左侧波形按钮与搜索框联动** | `packages/client-shell/index.html`（`worker-src 'self';`）、`packages/client-shell/src/compositor/shell-slots.ts`（`'voice': 'plugin-voice'`）；`packages/builtin-plugins/src/plugin-voice/pcm-capture.worklet.ts`（`?worker&url`）、`audio-capture.ts`、`useVoiceCapture.ts`、`VoiceWaveButton.tsx`；`plugin-deck-hud/DeckHudOverlay.tsx`；`plugin-launchpad/LaunchpadPanel.tsx`；`plugin-launcher/LauncherPlugin.tsx`；`packages/client-shell/src/App.tsx` | `AudioWorklet`（`?worker&url` + `worker-src 'self';`）主管线 + `MediaRecorder` 回退；`DeckDockBar` 最左侧波形按钮（可选 props 兼容无 RPC 渲染、独立 `data-deck-hud-voice-separator="true"`、空舞台守卫同步、6 态、零重排 `scaleY`、`prefers-reduced-motion`）；`WS_EX_NOACTIVATE` 保活 + Dock 活跃期临时全局 `Escape`；搜索框自动监听 + 敲字/IME/粘贴静默取消 + VAD + `LauncherOverlayContext.nonce` 全态刷新防环；`tests/phase34-voice-ui-state.test.ts`、`tests/phase24-dock-topbar-codex.test.ts`、`tests/launchpad-navigation.test.ts` 与 `tests/flat-ui-guard.test.ts` 全绿 |
| **M4 · Agent 输入框接入与文档收尾** | `packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx`（`textareaRef` 版本化选区插入）；同步更新 `docs/modules/builtin-plugins.md`、`docs/modules/host-kernel.md`、`docs/modules/shared.md`、`docs/README.md` | Agent 对话框接入同一 `useVoiceCapture`；全量 `pnpm typecheck && pnpm test && pnpm build`；人工浅/深双主题与真机麦克风巡检 |

---

## 8. 风险缓解矩阵与 Vitest 测试验收清单

### 8.1 风险缓解矩阵

| 风险 | 影响 | 缓解措施 |
| :--- | :--- | :--- |
| DSH 第一方 `/auth-api/v0/dsh/*` 协议变更或最低版本拦截 | Track B 登录/识别失效 | Track A API Key 作为长期主轨；UI 标注实验性；失败时引导一键切换 API Key |
| 账号令牌失效时上传大音频被服务端提前断 TCP | 误报网络故障、用户反复重试 | 账号态连接早断时异步探活 `GET /auth-api/v0/users/current`，遇 `401`/`40003` 自动清除令牌并转 `sign-in-required` |
| Windows `safeStorage.isEncryptionAvailable()` 为 `false` | 凭据无法安全落盘 | 严格 fail-closed 返回 `'storage'` 错误，禁止明文写入 `secrets.enc.json` |
| 跨轨静默回退导致意外 API Key 扣费 | 账单风险 | 选定账号轨返回 401 时绝不自动用 API Key 重发，必须由用户显式切换或重试 |
| `plugin://` 沙箱窃麦或权限闸门误杀主壳剪贴板写入 | 隐私漏洞或全局复制失效 | 三联判定（`getAllWindows` + `isMainFrame === true` + 非 `plugin:`/`sa-preview:` 源匹配）；按 `permission` 分流显式放行主壳 `'clipboard-sanitized-write'`/`'fullscreen'`，`'media'` 仅白名单角色且分别校验 `mediaType === 'audio'` / `mediaTypes` 仅含 `'audio'`；`acl.ts` 硬拦截 `'voice.'` |
| `#desktop` `WS_EX_NOACTIVATE` 导致 Dock 无法接收窗口 `Esc` | Dock 录音期间按 `Esc` 无反应 | 保留 `WS_EX_NOACTIVATE` 防抢焦；由 Host 仅在 Dock 语音会话活跃期临时注册全局 `Escape` 取消热键（结束即注销，注册失败降级为鼠标左/右键） |
| 左侧新增语音按钮破坏既有 `DeckDockBar` / `LaunchpadPanel` 单测 | 既有回归红灯 | 可选 props 接入（未传不渲染）、独立分隔线属性 `data-deck-hud-voice-separator="true"` 不撞 `phase24` 的 `indexOf` 断言，并更新 `DeckHudOverlay` 空舞台守卫 |
| Dock 转写完展开搜索框引发二次自动开麦或退场态丢文本 | 无限循环录音或覆盖失效 | 扩展 `LauncherOverlayContext { initialQuery, skipAutoListen, nonce }` 贯通 `types.ts`/`bootstrap.ts`/`App.tsx`/`LauncherPlugin.tsx`，`skipAutoListen: true` 或非空 `query` 绝不自动启动 |
| 打开搜索框自动监听打断中文 IME / 键盘输入 | 核心检索体验劣化 | `autoListenOnLauncherOpen` 默认 `false`；敲击任意可打印键/`compositionstart`/`paste` 立即静默取消，零弹窗 |
| 跨窗口（Dock vs Launcher vs Agent）抢占麦克风 | 双窗同时录音或麦灯常亮 | Host `VoiceService` 维护唯一 `activeSession`，新会话先向旧持有窗下发 `voice:command: cancel` |
| `AudioWorklet` `.ts` 裸 `?url` 未转译或 CSP 拦截 `blob:` | 无法录音 | 统一使用 `?worker&url` 独立编译为 `.js` 并在 `index.html:7` 补齐 `worker-src 'self';`；严禁 `blob:` Worklet，异常自动回退 `MediaRecorder + OfflineAudioContext` |
| 波形动画或新 UI 违反 `docs/18` 扁平化规则 | 守护测试红灯 | 仅用 `--desk-*` Token 与 `scaleY` 变换，`pnpm vitest run tests/flat-ui-guard.test.ts` 门禁校验 |

### 8.2 Vitest 测试验收清单

1. **拟新增 `tests/phase34-voice-asr.test.ts`**：
   - `validateWavePcm16`：合法 16kHz/mono/PCM16、错误采样率/声道/位深、长度与头字段不一致、默认低于 `0.1s`（`3244B`）拒收、`minDurationSeconds: 0` 下 `46B` 纯协议边界放行、超过 `120s` 拒收、非法/非规范 base64；
   - `SecretStoreService`：注入内存 cipher 验证读写/删除/原子写盘、`isAvailable=false` fail-closed 拒绝明文写入；
   - **Session 权限分流闸门单测**：主壳顶层 `'clipboard-sanitized-write'` / `'fullscreen'` 放行；语音白名单角色纯 `'audio'` 放行（分别验证 `setPermissionCheckHandler` 传 `mediaType: 'audio'` 与 `setPermissionRequestHandler` 传 `mediaTypes: ['audio']`）；`'video'` / `'display-capture'` / `'clipboard-read'` 拒绝；同 `WebContents.id` 但 `isMainFrame: false` 或 `plugin://` 子帧拒绝；Tier 2 `WebContentsView` 与非白名单角色（如 `topbar`、`tray-popup`）拒 `'media'`；
   - `acl.ts` 黑名单校验：`FORBIDDEN_RPC_PREFIXES` 拒绝全部 `'voice.*'` 调用；
   - `DeepSeekAsrClient`（本地 `127.0.0.1` `serviceDouble`）：手工 multipart 边界解析完整性、零重定向、`200`/`400`/`401`（账号 vs API Key 不跨轨回退）/`402`/`404`/`408`/`413`/`429`/`503`/`504`/响应超 `64 KiB`/`AbortSignal` 取消不产生 unhandled rejection/账号早断连探活 `users/current` 转 `sign-in-required`；
   - `VoiceService` 凭据解析优先级（`auto` / `account` / `api-key`，验证 Track A-LLM 读取 `configPatch.getMerged().llmProviders` 而非脱敏 `ctx.llm`）、单麦抢占、`shell.rebootHost` 清理与脱敏投影（断言返回值无明文 Key/Token）。
2. **拟新增 `tests/phase34-deepseek-account.test.ts`**：
   - 双层信封 `{ code: 0, data: { biz_code, biz_data } }` 解包、顶层 `code: 40003` 与 HTTP `401` 失效清除、`biz_code !== 0` 拒绝、响应超 `64 KiB` 拒收；
   - `GET /api/v0/users/get_user_summary` 余额解析（验证 `0E-16` 科学计数法保留原串及 `normal_wallets` / `bonus_wallets` 分离）；
   - 一次性环回 Server 启动与关闭（零端口残留）、`req.headers.host` 伪造拒收、重复/过期回调返回 `410`、`finished(res)` 完成后再关连接；
   - `state` 不匹配/重复参数拒收、`timingSafeEqual`、PKCE `S256` `code_challenge` 与 `code_verifier` 匹配、`authorize_url` / `authorized_url` 同源与固定路径校验；
   - 跨平台 `x-client-platform` 映射与东正西负 `x-client-timezone-offset` 符号验证；
   - 登录中途取消/超时发送 `auth_cancel` 并拒绝迟到回调；主动退登先删本地凭据再指数退避 `logout`；`401`/`40003` 并发去重清除凭据且不误清后续新登录令牌。
3. **拟新增 `tests/phase34-voice-ui-state.test.ts`**：
   - `window-hash.ts` 解析 `#agent-settings?tab=voice` 返回 `tab: 'voice'`；
   - `DeckDockBar` 可选 props 缺省时不渲染语音按钮（兼容静态渲染）、传入时使用独立 `data-deck-hud-voice-separator="true"`（不影响 `phase24` 既有 `indexOf` 断言）及空舞台可见性；
   - Dock 点击启动/再点停止/右键取消状态转移与 `WS_EX_NOACTIVATE` 下临时全局 `Escape` 注册/注销；
   - `dockDeliveryMode: 'launcher-fill'` 携带 `{ initialQuery, skipAutoListen: true, nonce }` 防环，覆盖 Spotlight 已打开态与 `closing` 退场态刷新；
   - 搜索框敲字/IME `compositionstart`/`paste` 静默取消、自动监听 `Esc` 一次关闭 vs 手动监听两次关闭；
   - VAD 起音保护（未开口不误切、开口后静音 1.4s 停录、10s 无声静默收起）。
4. **必跑既有守护与回归**：
   - `pnpm vitest run tests/flat-ui-guard.test.ts tests/phase24-dock-topbar-codex.test.ts tests/launchpad-navigation.test.ts`（M3 完成后必绿）
   - `pnpm typecheck` 与 `pnpm test`
   - 人工巡检清单：`flat-light` 与 `flat-dark` 双主题下 Dock 最左侧波形按钮 6 态（含 32/48/72px 三档栏高）、`LaunchpadPanel` 底栏复用、Spotlight 搜索框自动监听波形条、主壳代码/消息/链接复制无回归、Windows 隐私权限拒绝跳转、拔插麦克风耳机及 `prefers-reduced-motion` 模式。

---

## 9. 实施收官记录（Phase 34 M1–M4）

Phase 34 四个里程碑（M1–M4）已按本方案全部落地：

### 9.1 契约与实现偏差说明

- **账号发起登录 RPC 命名**：实际全链路（`VoiceService`、`VoiceServiceContract`、`VoiceSettingsTab`、`tests/phase34-deepseek-account.test.ts`）统一采用 **`voice.accountStartSignIn`**（与 §3.5 表述一致，非 `voice.accountBeginSignIn`）。
- **Zod v4 局部配置补丁**：`VoiceConfigPatchSchema` 拆分为无 `.default()` 的显式 `.optional()` 字段定义，并允许 `preferredDeviceId` / `platformOrigin` / `inferenceOrigin` 传 `null` 或 `''` 清空，避免局部更新重置用户配置。
- **M1–M4 关键模块落地清单**：
  - **M1（底座与 API Key 主轨）**：`packages/shared/src/voice.ts`、`schemas.ts`、`rpc-protocol.ts`、`agent.ts`；`packages/host-kernel/src/services/secret-store.ts`（`safeStorage` fail-closed）、`session-permissions.ts`（三联权限分流闸门）、`config-patch.ts`、`types.ts`、`bootstrap.ts`；`packages/builtin-plugins/src/plugin-remote-bridge/acl.ts`（`'voice.'` 黑名单）；`packages/builtin-plugins/src/plugin-voice/asr-deepseek.ts`、`host.ts`、`packages/builtin-plugins/src/host.ts`；`tests/phase34-voice-asr.test.ts`（20 用例）。
  - **M2（DSH 登录轨与设置页）**：`packages/builtin-plugins/src/plugin-voice/deepseek-account.ts`（双层信封、`get_user_summary` 余额、`127.0.0.1:0` 环回 OAuth+PKCE、取消/退登指数退避、`emitSeq` 单调守卫）；`packages/client-shell/src/window-hash.ts`（`rawTab === 'voice'`）；`packages/builtin-plugins/src/plugin-voice/VoiceSettingsTab.tsx` 与 `plugin-agent/AgentSettingsPanel.tsx`（`'voice'` Tab）；`tests/phase34-deepseek-account.test.ts`（13 用例）。
  - **M3（采集管线、Dock 最左侧波形按钮与搜索框联动）**：`packages/client-shell/index.html`（`worker-src 'self';`）、`shell-slots.ts`（`'voice': 'plugin-voice'`）；`packages/builtin-plugins/src/plugin-voice/pcm-capture.worklet.ts`（`?worker&url`）、`audio-capture.ts`（`VoiceActivityDetector` 起音保护 + Worklet/`MediaRecorder` 回退）、`useVoiceCapture.ts`、`VoiceWaveButton.tsx`；`plugin-deck-hud/DeckHudOverlay.tsx`（独立 `data-deck-hud-voice-separator="true"`、可选 props）；`plugin-launchpad/LaunchpadPanel.tsx`；`plugin-launcher/LauncherPlugin.tsx`（自动监听、敲字/IME/粘贴静默取消含 `transcribing`、1-`Esc` vs 2-`Esc`、退场重开重置）；`App.tsx`；Host `dock` 活跃期临时全局 `Escape` DI 与会话看门狗；`tests/phase34-voice-ui-state.test.ts`（M3 12 用例）。
  - **M4（Agent 输入框接入与文档收尾）**：`useVoiceCapture.ts` 新增纯函数 `insertVoiceTranscriptAtSelection`、`resolveDeliveredAgentTranscriptAction` / `shouldConsumeDeliveredAgentTranscript`、`resolveAgentPanelEscapeAction`；`VoiceWaveButton.tsx` 支持 `disabled`；`plugin-agent/AgentPanel.tsx` 接入版本化选区插入（同会话同版本替换/插入、编辑后版本递增安全追加、跨会话丢弃、绝不自动发送）、切换会话立即静默取消释麦、窄宽 `segmented` `'pane'` 页签插入时自动切回 `'chat'`、捕获+冒泡双层 `Escape` 优先取消语音、`voice:transcript-delivered` 聚焦单消费者接收（聚焦只读会话主动回落 `shell.toggleOverlay('launcher', { initialQuery, skipAutoListen: true, nonce })`）；`session-permissions.ts` 新增 `evaluateCanDeliverToActiveAgentComposer`（校验 `#agent-home` `full` + `deckPhase === 'home'` + `!hasPendingSlideOut` 或 `#overlay(agent)`）并于 `bootstrap.ts` 接真实多屏窗口与 Deck 阶段状态；同步 `docs/modules/{shared,host-kernel,builtin-plugins}.md`（校正 `host-kernel` `29` 个 `src/services/*.ts` / `28` 个导出模块）与 `docs/README.md`；`tests/phase34-voice-ui-state.test.ts` 扩充至 16 用例。

### 9.2 实测验证结果（Phase 34 M4 复核修复收官）

- **`pnpm typecheck`**：通过（`tsconfig.node.json` / `tsconfig.web.json` / `packages/mobile-app/tsconfig.json` 零错误）。
- **`pnpm exec electron-vite build`**：通过；产出 `out/renderer/assets/pcm-capture.worklet-byB-mabB.js`（1,369 B），`out/renderer/assets/` 零 `.ts`/`.tsx` 资产；`index-*.js`、`agent-home-*.js`、`AgentPanel-*.js` 均无 `mermaid` 内部实现、`zod` 或 `electron` 泄露；Mermaid 独立保持在 9 个懒加载 chunk 中。
- **`pnpm build:mobile`**：通过；`packages/mobile-app/dist/assets/` 零 `mermaid`、零 `electron`、零 `builtin-plugins` 泄露。
- **源码边界扫描**：`packages/builtin-plugins/src` 零 `electron` 导入（`0` 命中）。
- **定向回归**：8 个测试文件、**142/142 用例全部通过**（`phase34-voice-asr` 20、`phase34-deepseek-account` 13、`phase34-voice-ui-state` 16、`phase33-session-dynamic-panes` 29、`phase24-dock-topbar-codex` 10、`launchpad-navigation` 10、`phase10-agent-deck` 39、`flat-ui-guard` 5）。
- **全量测试（`pnpm vitest run --maxWorkers=4`）**：**66 个测试文件、681/681 用例全部通过**（耗时 28.28s）。
- **人工巡检说明**：本轮 CLI 环境未执行真机 Electron 桌面浅/深双主题目视巡检及物理麦克风录音/拔插测试，交付后请按 §8.2(4) 清单完成人工复核。

### 9.3 后续优化：搜索框语音入口与声波动效

- **波形按钮位置**：Spotlight 搜索框的波形按钮移到左侧前导位，取代放大镜图标（语音不可用时回落到放大镜）。
- **录音动效跟随真实电平**：`pcm-capture.worklet.ts` 每 20ms 额外上报一次 `{ type: 'level', rms }`（不携带 PCM）；`audio-capture.ts` 用它驱动 `onLevel`，100ms chunk RMS 只喂 VAD（避免把细粒度电平冲成台阶），`MediaRecorder` 回退路径的采样间隔由 50ms 收紧到 40ms；`VoiceWaveButton.tsx` 录音态改为「中心柱 = 当前电平（快起慢落的包络），外侧各圈 = 稍早的电平」的由内向外扩散波形，静音时回落到 `WAVE_FLOOR`；`prefers-reduced-motion` 下仍为静态轮廓。纯函数 `toPerceivedVoiceLevel` / `computeVoiceWaveScales` 有单测。
- **搜索框内开关**：底部提示行新增「打开时自动录音」开关，直接写 `voice.updateConfig.autoListenOnLauncherOpen`（与「设置 → 语音输入 → 触发行为与静音检测」里的开关是同一配置项），只对下次打开生效。
- **静音停录与起音检测自适应改进**（修复「停止说话后一直录音不停」与「停止说话后显示未检测到人声」）：`VoiceActivityDetector` 起音阶段支持音节间短停顿累计（`<= 200ms`，防止辅音/停顿清零）并基于低底噪基线自适应下调安静低增益麦克风的起音门限（含开口即说时的回溯判定）；未开口超时跳过起音进行中的帧。开口后采用有界自适应门限 `max(基础门限, min(受限底噪 × 1.6, 受限底噪 + 0.3 × (语音峰值 − 受限底噪)))`，同时避免 AGC 高底噪不停录与爆音/长句误切。`createAudioCaptureSession` 中 `audioWorklet.addModule()` 在未主动中止时抛出 `AbortError` 会正常回退 `MediaRecorder`，且回退路径将 `analyser`（`fftSize = 2048`）经零增益 `GainNode` 接入 `audioCtx.destination`，避免 Chromium 拉取图优化导致电平恒为 0。
- **静默结果给出提示**：`cancel-no-speech`（10s 未检测到人声）与转写结果为空不再静默结束，波形按钮进入 2.5s 的 `no-speech` 提示（「未检测到人声，已取消录音」/「未识别到文字」），点击即重试。
