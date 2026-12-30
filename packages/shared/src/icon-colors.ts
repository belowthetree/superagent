/**
 * 图标语义配色（单一真源）。
 *
 * lucide-react v1 渲染为 `<svg class="lucide lucide-<kebab>" stroke="currentColor">`，
 * 因此按 class 上色即可，无需在每个 JSX 调用点写内联 style；
 * 桌面端（`theme-engine`）、移动端（`theme.ts`）与沙箱模板（`protocol.ts`）都注入这同一份 CSS，
 * 不在各处维护副本。
 *
 * 只给**带语义**的图标上色（危险 / 警告 / 成功 / 信息）；
 * 纯结构性字形（箭头、折叠、关闭 `X`、加减、更多、拖动等）保持中性，避免界面变成彩色噪音。
 * 全部复用现有语义 token，不引入任何新的色值。
 */

/** class 名取自 lucide-react v1.96 的实际渲染输出（含历史别名，保证升级前后都能命中）。 */
const ICON_COLOR_GROUPS = {
  /** 破坏性操作、错误、退出、防护失效。 */
  danger: [
    'lucide-trash',
    'lucide-trash-2',
    'lucide-circle-x',
    'lucide-x-circle',
    'lucide-octagon-exclamation-point',
    'lucide-alert-octagon',
    'lucide-octagon-alert',
    'lucide-shield-exclamation-point',
    'lucide-shield-alert',
    'lucide-shield-off',
    'lucide-power',
  ],
  /** 需要注意的状态：警告、断开、未附着、重启、密钥、提示。 */
  warning: [
    'lucide-triangle-exclamation-point',
    'lucide-alert-triangle',
    'lucide-triangle-alert',
    'lucide-message-square-exclamation-point',
    'lucide-message-square-warning',
    'lucide-message-square-alert',
    'lucide-zap-off',
    'lucide-pin-off',
    'lucide-key-round',
    'lucide-lightbulb',
    'lucide-rotate-ccw',
    'lucide-monitor-off',
    'lucide-sun',
  ],
  /** 完成、健康、已连接、运行中。 */
  success: [
    'lucide-check',
    'lucide-check-check',
    'lucide-circle-check',
    'lucide-check-circle-2',
    'lucide-shield-check',
    'lucide-package-check',
    'lucide-list-checks',
    'lucide-battery-charging',
    'lucide-plug',
    'lucide-play',
  ],
  /** 信息、网络 / 设备 / 存储、智体与创作类图标。 */
  info: [
    'lucide-info',
    'lucide-circle-question-mark',
    'lucide-help-circle',
    'lucide-circle-help',
    'lucide-globe',
    'lucide-network',
    'lucide-route',
    'lucide-server',
    'lucide-wifi',
    'lucide-usb',
    'lucide-webhook',
    'lucide-mail',
    'lucide-send',
    'lucide-at-sign',
    'lucide-qr-code',
    'lucide-smartphone',
    'lucide-monitor',
    'lucide-cpu',
    'lucide-hard-drive',
    'lucide-terminal',
    'lucide-file-code-corner',
    'lucide-file-code-2',
    'lucide-git-branch',
    'lucide-folder-git-2',
    'lucide-external-link',
    'lucide-download',
    'lucide-upload',
    'lucide-sparkles',
    'lucide-stars',
    'lucide-bot',
    'lucide-brain',
    'lucide-wand-sparkles',
    'lucide-wand-2',
    'lucide-zap',
    'lucide-bell',
    'lucide-clock',
    'lucide-rotate-ccw-clock',
    'lucide-history',
    'lucide-activity',
    'lucide-search',
    'lucide-refresh-cw',
    'lucide-moon',
    'lucide-camera',
    'lucide-palette',
  ],
} as const

type IconColorGroup = keyof typeof ICON_COLOR_GROUPS

const ICON_COLOR_TOKENS: Record<IconColorGroup, string> = {
  danger: '--desk-danger',
  warning: '--desk-warning',
  success: '--desk-success',
  info: '--desk-info',
}

/**
 * 图标配色 CSS 文本（按语义分组，每组一条规则）。
 * 由各端在启动时注入一次即可，规则只依赖主题 token，切换主题时无需重新注入。
 */
export const ICON_COLOR_CSS: string = (Object.keys(ICON_COLOR_GROUPS) as IconColorGroup[])
  .map((group) => {
    const selector = ICON_COLOR_GROUPS[group].map((cls) => `.${cls}`).join(', ')
    return `${selector} { color: var(${ICON_COLOR_TOKENS[group]}); }`
  })
  .join('\n')

/** 供需要按组挑色的调用方使用（例如状态栏要在熔断时临时覆盖为 danger）。 */
export const ICON_COLOR_CLASSES: Record<IconColorGroup, readonly string[]> = ICON_COLOR_GROUPS
