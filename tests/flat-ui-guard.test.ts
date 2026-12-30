import fsp from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 扁平化改造的守护规则（docs/18-界面视觉统一与扁平化改造方案.md §6.3）。
 *
 * 目的：防止后续改动重新引入硬编码颜色、渐变、模糊、任意圆角或 Tailwind 调色板类，
 * 让「主题 Token 是唯一真源」这条约束由测试而不是口头约定来保证。
 */

const REPO_ROOT = process.cwd()
const PACKAGES_DIR = path.join(REPO_ROOT, 'packages')
const EXTENSIONS = new Set(['.ts', '.tsx', '.css'])
const SKIP_SEGMENTS = ['node_modules', 'dist', 'out', 'android', '.trajectories', 'build']

/** 允许出现裸颜色的文件：主题真源、代码高亮配色、编辑态网格线、原生窗口底色。 */
const COLOR_WHITELIST = new Set([
  // 主题预设 + 冻结的 legacy token（迁移 diff 用）
  'packages/shared/src/scene-schema.ts',
  // hljs 低饱和配色与 macOS 三色窗口控制点
  'packages/client-shell/src/styles.css',
  'packages/mobile-app/src/styles.css',
  // 编辑态对齐网格线
  'packages/builtin-plugins/src/plugin-wallpaper/WallpaperPlugin.tsx',
  // 原生窗口 / 视图底色与 Win32 常量（非 CSS 样式）
  'packages/host-kernel/src/bootstrap.ts',
  'packages/host-kernel/src/services/os-bridge.ts',
  'packages/host-kernel/src/services/sandbox-host.ts',
  'packages/host-kernel/src/services/edge-dock-manager.ts',
  'packages/host-kernel/src/services/parked-window-manager.ts',
  'packages/mobile-app/capacitor.config.ts',
])

/** 允许出现渐变的文件。 */
const GRADIENT_WHITELIST = new Set([
  // 编辑态对齐网格线
  'packages/builtin-plugins/src/plugin-wallpaper/WallpaperPlugin.tsx',
  // 冻结的 legacy 预设里保留了旧壁纸渐变，仅供迁移逐键 diff
  'packages/shared/src/scene-schema.ts',
])

/** 允许比较旧预设 id 的文件（场景迁移本身）。 */
const LEGACY_PRESET_WHITELIST = new Set(['packages/shared/src/scene-schema.ts'])

interface Violation {
  file: string
  line: number
  rule: string
  text: string
}

async function collectFiles(dir: string, out: string[] = []): Promise<string[]> {
  const entries = await fsp.readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (SKIP_SEGMENTS.includes(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      await collectFiles(full, out)
    } else if (EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full)
    }
  }
  return out
}

function toRepoRelative(file: string): string {
  return path.relative(REPO_ROOT, file).split(path.sep).join('/')
}

const RULES: Array<{
  name: string
  pattern: RegExp
  whitelistedFiles?: Set<string>
  /** 允许豁免的行（例如 propsSchema 的颜色默认值属于数据而非样式）。 */
  lineExempt?: RegExp
}> = [
  {
    name: 'bare-color',
    pattern: /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/,
    whitelistedFiles: COLOR_WHITELIST,
    // 挂件 propsSchema 的颜色默认值是用户可改的数据，不是界面样式。
    lineExempt: /default:\s*'#[0-9a-fA-F]{3,8}'/,
  },
  {
    name: 'gradient',
    pattern: /linear-gradient\(|radial-gradient\(/,
    whitelistedFiles: GRADIENT_WHITELIST,
  },
  { name: 'backdrop-blur', pattern: /backdrop-filter|backdrop-blur/ },
  { name: 'arbitrary-radius', pattern: /rounded-\[\d+px\]/ },
  {
    name: 'tailwind-palette',
    pattern:
      /\b(bg|text|border|from|to|via|ring)-(slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/,
  },
  { name: 'legacy-preset-check', pattern: /presetId\s*===\s*'(glass|neumorph)-/, whitelistedFiles: LEGACY_PRESET_WHITELIST },
]

describe('扁平化 UI 守护规则', () => {
  it('packages/*/src 下不存在硬编码颜色、渐变、模糊、任意圆角与 Tailwind 调色板类', async () => {
    const files = await collectFiles(PACKAGES_DIR)
    const violations: Violation[] = []

    for (const file of files) {
      const rel = toRepoRelative(file)
      const content = await fsp.readFile(file, 'utf8')
      const lines = content.split(/\r?\n/)

      for (let i = 0; i < lines.length; i++) {
        const text = lines[i]
        for (const rule of RULES) {
          if (rule.whitelistedFiles?.has(rel)) continue
          if (rule.lineExempt?.test(text)) continue
          if (!rule.pattern.test(text)) continue
          violations.push({ file: rel, line: i + 1, rule: rule.name, text: text.trim() })
        }
      }
    }

    const report = violations
      .slice(0, 40)
      .map((v) => `${v.file}:${v.line} [${v.rule}] ${v.text}`)
      .join('\n')

    expect(violations.length, `发现 ${violations.length} 处违规：\n${report}`).toBe(0)
  })

  it('所有 var(--desk-*) 引用都能找到定义（防止圆角/颜色静默失效）', async () => {
    const shared = await import('@superagent/shared')
    const defined = new Set<string>()

    for (const tokens of Object.values(
      shared.THEME_PRESETS as unknown as Record<string, Record<string, string>>
    )) {
      for (const key of Object.keys(tokens)) {
        if (key.startsWith('--desk-')) defined.add(key)
      }
    }
    for (const key of Object.keys(shared.THEME_COMPAT_ALIASES)) defined.add(key)

    const files = await collectFiles(PACKAGES_DIR)
    const contents = new Map<string, string>()
    // 定义来源：CSS `:root` 声明、内联 style 对象键、schema 键、setProperty 字面量。
    const definitionPattern = /(--desk-[a-z0-9-]+)\s*:/g

    for (const file of files) {
      const rel = toRepoRelative(file)
      const content = await fsp.readFile(file, 'utf8')
      contents.set(rel, content)
      for (const match of content.matchAll(definitionPattern)) defined.add(match[1])
    }

    // 引用来源：`var(--desk-x)`；带 fallback 的 `var(--desk-x, …)` 允许未定义。
    const referencePattern = /var\(\s*(--desk-[a-z0-9-]+)\s*([,)])/g
    const missing: string[] = []

    for (const [rel, content] of contents) {
      const lines = content.split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        for (const match of lines[i].matchAll(referencePattern)) {
          const [, name, terminator] = match
          if (terminator === ',') continue
          if (defined.has(name)) continue
          missing.push(`${rel}:${i + 1} 引用了未定义的 ${name}`)
        }
      }
    }

    expect(missing.length, `发现 ${missing.length} 处未定义 token 引用：\n${missing.slice(0, 40).join('\n')}`).toBe(0)
  })

  it('主题预设只剩 flat-light / flat-dark，且不携带新拟物或毛玻璃专用 token', async () => {
    const shared = await import('@superagent/shared')
    const presets = shared.THEME_PRESETS as unknown as Record<string, Record<string, string>>

    expect(Object.keys(presets)).toEqual(['flat-light', 'flat-dark'])
    for (const [id, tokens] of Object.entries(presets)) {
      expect(tokens['--desk-blur'], `${id} 不应携带 --desk-blur`).toBeUndefined()
      expect(tokens['--desk-shadow'], `${id} 不应携带 --desk-shadow`).toBeUndefined()
      expect(tokens['--desk-material'], `${id} 不应携带 --desk-material`).toBeUndefined()
      expect(tokens['--desk-shadow-1'], `${id} 缺少 --desk-shadow-1`).toBeTruthy()
      expect(tokens['--desk-shadow-2'], `${id} 缺少 --desk-shadow-2`).toBeTruthy()
      expect(tokens['--desk-info'], `${id} 缺少 --desk-info`).toBeTruthy()
    }
    expect(shared.isDarkThemePreset('flat-dark')).toBe(true)
    expect(shared.isDarkThemePreset('flat-light')).toBe(false)
    expect(shared.resolveThemePresetForMode('light', true)).toBe('flat-light')
    expect(shared.resolveThemePresetForMode('dark', false)).toBe('flat-dark')
  })

  it('沙箱 HTML 模板的初始 Token 由 shared 预设生成，而不是第二份副本', async () => {
    const protocolSource = await fsp.readFile(
      path.join(REPO_ROOT, 'packages/host-kernel/src/services/protocol.ts'),
      'utf8'
    )
    expect(protocolSource).toContain('THEME_PRESETS')
    expect(protocolSource).toContain('THEME_COMPAT_ALIASES')
    expect(protocolSource).toContain('THEME_STATIC_TOKENS')
    // 模板里不应再硬编码具体色值
    expect(protocolSource).not.toMatch(/--desk-bg-surface:\s*#/)
    expect(protocolSource).not.toMatch(/--desk-accent:\s*#/)
  })

  it('沙箱 :root 注入了静态 Token（排版 / 间距 / 动效），且与桌面样式表取值一致', async () => {
    const shared = await import('@superagent/shared')
    const staticTokens = shared.THEME_STATIC_TOKENS as Record<string, string>

    // 沙箱拿不到宿主样式表：缺了这些 token，AI 生成的挂件引用时会静默失效。
    for (const prefix of ['--desk-fs-', '--desk-space-', '--desk-duration-', '--desk-ease-']) {
      expect(
        Object.keys(staticTokens).some((key) => key.startsWith(prefix)),
        `THEME_STATIC_TOKENS 缺少 ${prefix}*`
      ).toBe(true)
    }

    const css = await fsp.readFile(
      path.join(REPO_ROOT, 'packages/client-shell/src/styles.css'),
      'utf8'
    )
    const declared = new Map<string, string>()
    for (const match of css.matchAll(/^\s*(--desk-[a-z0-9-]+):\s*(.+?);\s*$/gm)) {
      declared.set(match[1], match[2].trim())
    }

    const drift: string[] = []
    for (const [key, value] of Object.entries(staticTokens)) {
      const cssValue = declared.get(key)
      if (cssValue === undefined) drift.push(`${key} 在桌面 styles.css 的 :root 中未声明`)
      else if (cssValue !== value) drift.push(`${key} 取值漂移：shared=${value} / css=${cssValue}`)
    }

    expect(drift.length, `发现 ${drift.length} 处静态 Token 漂移：\n${drift.join('\n')}`).toBe(0)
  })
})
