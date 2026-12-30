---
name: UI Appearance
description: 改动 superagent 界面外观时使用——颜色与主题 token、圆角 / 阴影 / 描边、排版与动效、图标配色、desk-* 与 m-* 组件类、深浅色、移动端与桌面端一致性、沙箱插件样式。提供设计语言硬规则、单一真源位置、禁止清单、常见坑与验证流程。
---

# UI 外观改动指引

本仓库的界面外观由**一套扁平化设计语言 + 主题 token 单一真源**约束，并由守护测试强制。
动手前先确认改动属于哪一类（token / 组件类 / 图标 / 排版动效 / 沙箱），再按下面对应配方做。

## 1. 真源地图

| 想知道 / 要改什么 | 读这里 |
| :--- | :--- |
| 设计语言、色板、组件规格、验收标准 | `docs/18-界面视觉统一与扁平化改造方案.md`（§3 设计语言、§6 验收） |
| 实际落地结果与**与方案的偏差** | 同一文档 **§9 实施记录**（§1–§8 是方案原文，代码以 §9 + 源码为准） |
| 外观 token（表面 / 描边 / 文字 / 语义色 / 阴影 / 圆角 / 字体） | `packages/shared/src/scene-schema.ts`：`THEME_PRESETS`（仅 `flat-light` / `flat-dark`，`ThemeTokens` 42 键）、`THEME_COMPAT_ALIASES` |
| 与外观无关的静态 token（字号 / 行高 / 字重 / 间距 / 动效 / 焦点环） | 同上：`THEME_STATIC_TOKENS` |
| token 的 zod 校验与场景迁移 | `packages/shared/src/schemas.ts`、`scene-schema.ts`（`SCENE_VERSION` 7 + `upgradeToFlatTheme()`） |
| 图标配色 | `packages/shared/src/icon-colors.ts`：`ICON_COLOR_CSS` / `ICON_COLOR_CLASSES` |
| 桌面样式与组件类 | `packages/client-shell/src/styles.css`（`@theme` 圆角桥接 + `@layer components` 内的 `desk-*`） |
| 桌面 token 注入 | `packages/client-shell/src/compositor/theme-engine.ts`（`applyThemeToDocument` 写 token，并注入图标配色） |
| 移动端样式与组件类 | `packages/mobile-app/src/styles.css`、`packages/mobile-app/src/theme.ts`（`applyMobileTheme`） |
| 沙箱插件（Tier 1/2 iframe）可用变量 | `packages/host-kernel/src/services/protocol.ts`：`buildPluginIndexHtml()` |
| 守护规则 | `tests/flat-ui-guard.test.ts`（7 条规则 + 3 条断言）、`tests/scene-migration-backup.test.ts` |

## 2. 六条硬规则（docs/18 §3.1）

1. **表面**：纯色不透明。无渐变、无模糊、无内高光、无浮雕；层级只靠「底色差 + 1px 描边」。
2. **阴影**：只给真正悬浮的东西，共 3 档（none / `--desk-shadow-1` / `--desk-shadow-2`）；禁彩色光晕、禁双光源、禁 3 层及以上叠加。
3. **色彩**：90% 界面无彩色；单一强调色（石墨）；语义色只以「soft 底 + 深字」出现，不做实心大色块。
4. **圆角**：4 档 —— 控件 6 / 输入·按钮 8 / 卡片·面板 10 / 浮层 14；`999px` 仅限 chip、开关、头像、状态点。
5. **排版**：字号五档、正文 13px（桌面）/ 14px（移动）、行高 1.5；字重仅 400 / 500 / 600；数字一律 `tabular-nums`。
6. **动效**：只动 `opacity` / `transform`（及颜色类属性）；时长 120 / 180 / 260ms 三档；无弹跳、无位移回弹。

## 3. 禁止清单（守护测试会直接红）

| 禁止 | 替代做法 |
| :--- | :--- |
| 裸 `#hex` / `rgb()` / `rgba()` / `hsl()` | 一律 `var(--desk-*)`；确需新色值时加到 shared 预设 |
| `linear-gradient` / `radial-gradient` | 纯色表面；仅壁纸实现有白名单 |
| `backdrop-filter` / `backdrop-blur-*` | 全仓禁用 |
| 组件内联 `boxShadow` | `desk-popover` / `desk-modal` 或 `--desk-shadow-*` |
| 任意值 `rounded-[Npx]` | `rounded-[var(--desk-radius-*)]` 或桥接后的 `rounded-*` 档位 |
| Tailwind 调色板类（`bg-slate-*` `text-sky-*` …） | `--desk-*` token |
| `presetId === 'glass-*' / 'neumorph-*'` 明暗硬判 | `isDarkThemePreset()` 或 CSS 变量 |
| 硬编码 `transition` 时长 / 缓动 | `--desk-duration-*` / `--desk-ease-*` |

白名单只覆盖：`shared` 预设与冻结 legacy、两份 `styles.css` 的 hljs 配色、壁纸编辑态网格线、`host-kernel` 原生窗口底色与 Win32 常量、`capacitor.config.ts`、propsSchema 的 `default: '#xxxxxx'`。
**不要为了绕过测试往白名单里加文件** —— 先问清是否真的需要例外。

## 4. 改动配方

### 4.1 改或加主题 token

1. 只在 `packages/shared/src/scene-schema.ts` 改（`THEME_PRESETS` 两套都要同步），需要校验就同步 `schemas.ts` 的 `ThemeTokensSchema`。
2. 桌面 / 移动 / 沙箱三处注入都是自动的（`theme-engine` / `theme.ts` / `protocol.ts`），**不要在别处再写一份副本**。
3. 静态 token（字号 / 间距 / 动效等）改 `THEME_STATIC_TOKENS`，并同步桌面 `styles.css` 的 `:root` —— 守护断言要求两者逐键同值。
4. 动效 / 排版 token 有意不进 `ThemeTokens`：切主题时不应改变它们。

### 4.2 组件外观：优先用组件类

桌面可用类（以 `styles.css` 为准，列表可能滞后，用
`Select-String -Path packages/client-shell/src/styles.css -Pattern '^\s*\.(desk-[a-z0-9-]+)'` 复核）：

`desk-btn` `desk-btn-primary` `desk-btn-ghost` `desk-btn-danger` `desk-btn-danger-ghost` `desk-btn-subtle` `desk-btn-sm` `desk-btn-icon` `desk-btn-pill` · `desk-icon-btn` `-sm` `-xs` · `desk-field` · `desk-card` · `desk-list-row` `desk-item` · `desk-popover` `desk-modal` `desk-scrim` · `desk-panel-header` `desk-section-label` `desk-divider` · `desk-chip`（+ `-accent` `-danger` `-info` `-success` `-warning`） · `desk-badge`（+ 语义变体） · `desk-segmented` `desk-segmented-item` · `desk-switch` · `desk-empty` · `desk-kbd` `desk-label` `desk-title` · `desk-menu-item` `desk-menu-icon` · `desk-pressable` · `desk-light(s)` · `desk-scroll` `desk-reply-scroll` · `desk-enter-*` / `desk-exit-*` · `desk-md*` · `desk-user-bubble` `desk-chat-selectable`

移动端对应 `m-*`（`m-btn` `m-card` `m-chip` `m-field` `m-list-row` `m-popover` `m-segmented` `m-notice` `m-code` `m-option` `m-tabbar` `m-bubble-user` 等），语义与桌面对齐但字号档位更大。

### 4.3 圆角（Tailwind 桥接后的**真实**像素）

`@theme` 把 Tailwind 圆角档位整体挪了一档，别按 Tailwind 默认印象猜：

| 类 | 实际值 |
| :--- | :--- |
| `rounded-xs` / `rounded-sm` | 6px（`--desk-radius-xs`） |
| `rounded-md` | 8px（`--desk-radius-sm`） |
| `rounded-lg` | 10px（`--desk-radius`，卡片档） |
| `rounded-xl` / `2xl` / `3xl` / `4xl` | 14px（`--desk-radius-lg`） |
| `rounded-full` | 999px（仅 chip / 开关 / 头像 / 状态点） |

### 4.4 字号（Tailwind v4 的坑）

必须写 `text-[length:var(--desk-fs-xs)]`；裸 `text-[var(--desk-fs-xs)]` 会被解析成 `color:`，**字号静默丢失**。
桌面档位 10.5 / 11.5 / 12.5 / 13.5 / 15 / 18（`--desk-fs-code` 11.5），移动端 11 / 12 / 13 / 14 / 15 / 18（code 12），都乘 `--desk-font-scale`。

### 4.5 图标颜色

lucide-react v1 渲染为 `<svg class="lucide lucide-<kebab>" stroke="currentColor">`，因此**按 class 集中上色**，不要在 JSX 里写内联色：

- 配色单一真源是 `packages/shared/src/icon-colors.ts`（danger / warning / success / info 四组，只用现有语义 token），由桌面 `theme-engine`、移动 `theme.ts`、沙箱 `protocol.ts` 三处注入同一份 CSS。
- 要给某个图标上色：把它的 class（**用实际渲染出的 class，含历史别名**）加进对应分组；不要新增色值、不要新起一份映射。
- 纯结构性字形（箭头 / 折叠 / 关闭 `X` / 加减 / 更多 / 拖动）保持中性，不要为了「更彩色」全量上色。
- 状态覆盖（如熔断时转 danger）用内联 `style` 覆盖单个图标即可，内联优先级高于注入的 CSS。

### 4.6 移动端

- `m-*` 组件类**必须包在 `@layer components` 内**：未分层 CSS 优先级高于 Tailwind 的 `@layer utilities`，会导致 `m-btn h-9` 这类工具类覆盖静默失效（桌面 `desk-*` 本来就在分层内）。
- token 由 `src/theme.ts` 运行时注入 shared 预设，样式表里不维护第二份预设副本。

### 4.7 沙箱插件（Tier 1 / Tier 2 iframe）

- 沙箱拿不到宿主 `styles.css`：**不能用 `desk-*` 组件类**，只能用 `:root` 变量 + 内联 style。
- 可用变量 = `THEME_PRESETS` + `THEME_STATIC_TOKENS` + `THEME_COMPAT_ALIASES`（由 `protocol.ts` 注入），外加图标配色 CSS；`sandbox:theme` 运行时只覆盖外观 token。
- 新增 token 后若沙箱插件要用，确认它落在上述三个来源里，否则会**静默失效**（不报错）。

## 5. 已知偏差与坑（docs/18 §9.3）

- **没有 `--desk-radius-md`**：方案 §3.3 设想它作为 `--desk-radius` 的别名，实际只保留 `--desk-radius`（10px 卡片档），避免两份可被分别改写的值。写 `var(--desk-radius-md)` 会让圆角静默归零。
- 移动端 `m-*` 未分层会被工具类覆盖（见 4.6）。
- Tailwind v4 字号任意值必须带 `length:`（见 4.4）。
- 沙箱不能用 `desk-*` 组件类（见 4.7）。
- 主题预设只有 `flat-light` / `flat-dark`；明暗判定一律 `isDarkThemePreset()`。
- 语义色不做装饰（头像、图标底、渐变、发光都不行）；「运行中 / 进行中」统一 `--desk-info`。
- 扁平化改造**不禁止图标语义色**（见 4.5），但仍禁止裸色值与彩色阴影。

## 6. 验证

```sh
pnpm typecheck
pnpm test                                            # 全量
pnpm vitest run tests/flat-ui-guard.test.ts         # 只跑外观守护
```

- 守护测试扫描 `packages/*/src/**/*.{ts,tsx,css}`：7 条禁止规则 + 3 条断言（预设只有 2 套且不含新拟物 token、沙箱模板由 shared 生成、静态 token 与桌面样式表逐键同值）。
- 改了 token / 组件类后，人工巡检**浅色 + 深色各一遍**，清单见 docs/18 §6.2（桌面 19 项、移动端 9 项）。
- 视觉回归很难靠测试发现：涉及颜色、圆角、阴影、层级的改动，交付时要说明「未做人工巡检」或列出已巡检的界面。

## 7. 反模式

- 为了让测试过而往守护白名单加文件。
- 在组件、样式表、沙箱模板里新建第二份 token / 配色副本。
- 用 Tailwind 调色板类或裸色值「临时」实现，最后忘了收敛。
- 把外观改动和无关逻辑混在同一个提交里（仓库习惯按功能线拆提交，每条线单独可编译、可回滚）。
