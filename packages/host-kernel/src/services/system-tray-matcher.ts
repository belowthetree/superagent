import type {
  SystemTrayItem,
  SystemTraySystemKind,
} from '@superagent/shared'

export interface RawTrayBridgeItem {
  source: 'pinned' | 'overflow' | 'system'
  index: number
  kind: 'app' | 'system'
  className?: string
  name?: string
  glyph?: string
}

export interface RawTrayRegistryEntry {
  key: string
  executablePath?: string
  initialTooltip?: string
  iconGuid?: string
  isPromoted?: number
  iconPngBase64?: string
}

export interface RawTrayBridgePayload {
  ok: boolean
  items?: RawTrayBridgeItem[]
  registry?: RawTrayRegistryEntry[]
  runningProcs?: string[]
  error?: string
}

interface NormalizedRegistryEntry {
  key: string
  exeBaseName: string
  iconGuid: string
  initialTooltip: string
  normalizedTooltip: string
  isPromoted: number
  iconDataUrl?: string
  isRunning: boolean
}

const KNOWN_WINDOWS_GUID_MATCHERS: Array<{ guid: string; namePatterns: RegExp[] }> = [
  {
    guid: '{BA82E2DC-F405-47AD-B032-CF0FAA0E3933}',
    namePatterns: [/安全中心/i, /windows security/i, /defender/i],
  },
  {
    guid: '{6DA68F06-00F1-4E6E-8158-7F1FFD4F9DB9}',
    namePatterns: [/蓝牙/i, /bluetooth/i],
  },
  {
    guid: '{7820AE83-23E3-4229-82C1-E41CB67D5B9C}',
    namePatterns: [/蓝牙/i, /bluetooth/i],
  },
  {
    guid: '{7820AE78-23E3-4229-82C1-E41CB67D5B9C}',
    namePatterns: [/安全删除硬件/i, /safely remove hardware/i, /弹出媒体/i, /eject/i],
  },
  {
    guid: '{7820AE81-23E3-4229-82C1-E41CB67D5B9C}',
    namePatterns: [/windows 更新/i, /windows update/i, /重启以完成更新/i],
  },
]

const PROXY_NAME_MATCHERS: Array<{ namePattern: RegExp; exePrefixes: string[] }> = [
  { namePattern: /\b(vmess|vless|trojan|shadowsocks|v2ray|ss:|ssr:)\b/i, exePrefixes: ['v2rayn', 'v2ray'] },
  { namePattern: /\bclash\b/i, exePrefixes: ['clash'] },
]

function stripExeBaseName(rawPathOrName: string | undefined): string {
  if (!rawPathOrName) return ''
  const trimmed = rawPathOrName.trim()
  if (!trimmed) return ''
  const slashIdx = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  const file = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed
  return (file.toLowerCase().endsWith('.exe') ? file.slice(0, -4) : file).toLowerCase()
}

function normalizeMatchText(text: string): string {
  return text
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function extractFirstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return ''
}

function truncateLabel(text: string, maxLen = 28): string {
  const clean = text.trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

function commonPrefixLength(a: string, b: string): number {
  const len = Math.min(a.length, b.length)
  let i = 0
  while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) i++
  return i
}

function isSelfTrayName(name: string): boolean {
  const norm = normalizeMatchText(name)
  return norm.includes('superagent')
}

function hasGlyphCode(glyph: string | undefined, code: number): boolean {
  if (!glyph) return false
  for (let i = 0; i < glyph.length; i++) {
    if (glyph.charCodeAt(i) === code) return true
  }
  return false
}

function classifySystemItem(item: RawTrayBridgeItem): {
  systemKind: SystemTraySystemKind
  shortLabel: string
} {
  const name = (item.name ?? '').trim()
  const norm = normalizeMatchText(name)
  const cls = item.className ?? ''

  if (
    norm.includes('托盘输入指示器') ||
    norm.includes('input indicator') ||
    norm.includes('输入模式')
  ) {
    if (
      norm.includes('中文模式') ||
      norm.includes('英语模式') ||
      norm.includes('english mode') ||
      norm.includes('chinese mode') ||
      hasGlyphCode(item.glyph, 0xe982) ||
      hasGlyphCode(item.glyph, 0xe983)
    ) {
      if (norm.includes('中文') || norm.includes('chinese') || hasGlyphCode(item.glyph, 0xe982)) {
        return { systemKind: 'ime-mode', shortLabel: '中' }
      }
      if (norm.includes('英') || norm.includes('english') || hasGlyphCode(item.glyph, 0xe983)) {
        return { systemKind: 'ime-mode', shortLabel: '英' }
      }
      return { systemKind: 'ime-mode', shortLabel: '中/英' }
    }
    if (norm.includes('拼音') || norm.includes('pinyin') || norm.includes('微软')) {
      return { systemKind: 'ime-layout', shortLabel: '拼' }
    }
    const line = extractFirstLine(name).replace(/^托盘输入指示器\s*/i, '')
    return { systemKind: 'ime-layout', shortLabel: line ? line.slice(0, 2) : 'IME' }
  }

  if (
    norm.includes('音量') ||
    norm.includes('扬声器') ||
    norm.includes('静音') ||
    norm.includes('volume') ||
    norm.includes('speakers') ||
    norm.includes('muted') ||
    hasGlyphCode(item.glyph, 0xe74f) ||
    hasGlyphCode(item.glyph, 0xe994) ||
    hasGlyphCode(item.glyph, 0xebc5)
  ) {
    if (norm.includes('静音') || norm.includes('muted') || hasGlyphCode(item.glyph, 0xe74f)) {
      return { systemKind: 'volume', shortLabel: '静音' }
    }
    const pct = name.match(/(\d{1,3}%)/)
    return { systemKind: 'volume', shortLabel: pct ? pct[1] : '音量' }
  }

  if (
    cls === 'SystemTray.AccentButton' ||
    norm.includes('网络') ||
    norm.includes('internet') ||
    norm.includes('wi-fi') ||
    norm.includes('wifi') ||
    norm.includes('ethernet') ||
    norm.includes('以太网') ||
    hasGlyphCode(item.glyph, 0xe839)
  ) {
    const first = extractFirstLine(name)
      .replace(/^网络\s*/i, '')
      .replace(/^network\s*/i, '')
      .trim()
    return {
      systemKind: 'network',
      shortLabel: first ? truncateLabel(first, 16) : '网络',
    }
  }

  if (
    norm.includes('通知') ||
    norm.includes('notification') ||
    hasGlyphCode(item.glyph, 0xf2a8) ||
    hasGlyphCode(item.glyph, 0xea8f) ||
    hasGlyphCode(item.glyph, 0xe7e7)
  ) {
    const match = name.match(
      /(\d+)\s*(?:个新通知|条新通知|个通知|条通知|new notification|notification)/i
    )
    const count = match ? Number.parseInt(match[1], 10) : 0
    return {
      systemKind: 'notifications',
      shortLabel: count > 0 ? String(count) : '通知',
    }
  }

  if (norm.includes('电池') || norm.includes('battery')) {
    const pct = name.match(/(\d{1,3}%)/)
    return { systemKind: 'battery', shortLabel: pct ? pct[1] : '电池' }
  }

  const first = extractFirstLine(name)
  return {
    systemKind: 'other',
    shortLabel: first ? truncateLabel(first, 10) : '系统',
  }
}

function tokenizeAlphaNum(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5]+/)
    .filter((t) => t.length >= 3)
}

function scoreAppToRegistry(
  item: RawTrayBridgeItem,
  reg: NormalizedRegistryEntry
): number {
  const rawName = (item.name ?? '').trim()
  const normName = normalizeMatchText(rawName)
  const firstLineNorm = normalizeMatchText(extractFirstLine(rawName))
  const isPinned = item.source === 'pinned'
  let score = 0

  // Pass 0: self, known Windows GUIDs, proxy/VPN heuristics
  if (isSelfTrayName(rawName) && reg.exeBaseName.startsWith('superagent')) {
    score = Math.max(score, 6000)
  }
  for (const g of KNOWN_WINDOWS_GUID_MATCHERS) {
    if (reg.iconGuid === g.guid && g.namePatterns.some((re) => re.test(rawName))) {
      score = Math.max(score, 5800)
    }
  }
  for (const pm of PROXY_NAME_MATCHERS) {
    if (
      pm.namePattern.test(rawName) &&
      pm.exePrefixes.some((p) => reg.exeBaseName.startsWith(p))
    ) {
      score = Math.max(score, 5200)
    }
  }

  // Pass 1: normalized initialTooltip matching
  if (reg.normalizedTooltip && normName) {
    if (reg.normalizedTooltip === normName || reg.normalizedTooltip === firstLineNorm) {
      score = Math.max(score, 5000)
    } else if (
      reg.normalizedTooltip.length >= 3 &&
      (normName.includes(reg.normalizedTooltip) || reg.normalizedTooltip.includes(firstLineNorm)) &&
      firstLineNorm.length >= 3
    ) {
      score = Math.max(score, 3000)
    } else if (commonPrefixLength(reg.normalizedTooltip, normName) >= 6) {
      score = Math.max(score, 2500)
    }
  }

  // Pass 2: exeBaseName matching
  if (reg.exeBaseName.length >= 3 && normName) {
    const compactName = normName.replace(/[\s_-]+/g, '')
    const compactExe = reg.exeBaseName.replace(/[\s_-]+/g, '')
    if (normName.includes(reg.exeBaseName) || compactName.includes(compactExe)) {
      score = Math.max(score, 1800)
    } else {
      const nameTokens = tokenizeAlphaNum(normName)
      const exeTokens = tokenizeAlphaNum(reg.exeBaseName)
      if (
        nameTokens.some((nt) =>
          exeTokens.some((et) => et.includes(nt) || nt.includes(et))
        )
      ) {
        score = Math.max(score, 1200)
      }
    }
  }

  if (score <= 0) return 0

  if (reg.isRunning) score += 1000
  const bucketMatches =
    (isPinned && reg.isPromoted === 1) || (!isPinned && reg.isPromoted !== 1)
  if (bucketMatches) score += 400
  if (reg.iconDataUrl) score += 200
  return score
}

export function matchAndNormalizeTrayItems(
  payload: RawTrayBridgePayload,
  opts?: { ownTrayIconDataUrl?: string }
): SystemTrayItem[] {
  const rawItems = Array.isArray(payload.items) ? payload.items : []
  const rawRegistry = Array.isArray(payload.registry) ? payload.registry : []
  const runningSet = new Set(
    (payload.runningProcs ?? [])
      .map((p) => stripExeBaseName(p))
      .filter(Boolean)
  )

  const registry: NormalizedRegistryEntry[] = rawRegistry.map((r) => {
    const exeBaseName = stripExeBaseName(r.executablePath)
    const initialTooltip = (r.initialTooltip ?? '').trim()
    return {
      key: r.key,
      exeBaseName,
      iconGuid: (r.iconGuid ?? '').trim().toUpperCase(),
      initialTooltip,
      normalizedTooltip: normalizeMatchText(initialTooltip),
      isPromoted: typeof r.isPromoted === 'number' ? r.isPromoted : -1,
      iconDataUrl: r.iconPngBase64 ? `data:image/png;base64,${r.iconPngBase64}` : undefined,
      isRunning: exeBaseName ? runningSet.has(exeBaseName) : false,
    }
  })

  const appEntries: Array<{ raw: RawTrayBridgeItem; item: SystemTrayItem }> = []
  const sysEntries: SystemTrayItem[] = []

  for (const raw of rawItems) {
    const name = (raw.name ?? '').trim()
    const id = `${raw.source}:${raw.index}:${extractFirstLine(name).slice(0, 24) || 'item'}`
    if (raw.kind === 'system' || raw.source === 'system') {
      const { systemKind, shortLabel } = classifySystemItem(raw)
      sysEntries.push({
        id,
        source: 'system',
        index: raw.index,
        kind: 'system',
        systemKind,
        name,
        shortLabel,
        ...(raw.glyph ? { glyph: raw.glyph } : {}),
      })
      continue
    }
    const isSelf = isSelfTrayName(name)
    const firstLine = extractFirstLine(name)
    appEntries.push({
      raw,
      item: {
        id,
        source: raw.source,
        index: raw.index,
        kind: 'app',
        name,
        shortLabel: firstLine ? truncateLabel(firstLine, 28) : '应用',
        ...(raw.glyph ? { glyph: raw.glyph } : {}),
        ...(isSelf ? { isSelf: true } : {}),
        ...(isSelf && opts?.ownTrayIconDataUrl ? { iconDataUrl: opts.ownTrayIconDataUrl } : {}),
      },
    })
  }

  // Greedy best-score assignment across app items
  const candidates: Array<{ appIdx: number; regIdx: number; score: number }> = []
  for (let ai = 0; ai < appEntries.length; ai++) {
    const app = appEntries[ai]
    for (let ri = 0; ri < registry.length; ri++) {
      const score = scoreAppToRegistry(app.raw, registry[ri])
      if (score >= 1200) {
        candidates.push({ appIdx: ai, regIdx: ri, score })
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score)

  const assignedApps = new Set<number>()
  const usedRegKeys = new Set<string>()
  const usedRegIndices = new Set<number>()

  for (const c of candidates) {
    if (assignedApps.has(c.appIdx)) continue
    if (usedRegIndices.has(c.regIdx)) continue
    const reg = registry[c.regIdx]
    const app = appEntries[c.appIdx]
    assignedApps.add(c.appIdx)
    usedRegIndices.add(c.regIdx)
    usedRegKeys.add(reg.key)
    if (!app.item.iconDataUrl && reg.iconDataUrl) {
      app.item.iconDataUrl = reg.iconDataUrl
    }
  }

  // Second pass allowing same-exe registry reuse for still-unmatched icons
  for (const c of candidates) {
    if (assignedApps.has(c.appIdx)) continue
    const reg = registry[c.regIdx]
    const app = appEntries[c.appIdx]
    if (!reg.iconDataUrl || app.item.iconDataUrl) continue
    assignedApps.add(c.appIdx)
    app.item.iconDataUrl = reg.iconDataUrl
  }

  // Pass 3 (residual): match remaining app items without icon against unused running-proc entries
  // with empty initialTooltip, non-explorer exe, matching promotion bucket, and valid PNG snapshot.
  const unmatchedAppIndices = appEntries
    .map((entry, idx) => ({ entry, idx }))
    .filter(({ entry }) => !entry.item.iconDataUrl)

  for (const { entry, idx } of unmatchedAppIndices) {
    const isPinned = entry.raw.source === 'pinned'
    const fallbackIdx = registry.findIndex(
      (reg, rIdx) =>
        !usedRegIndices.has(rIdx) &&
        !usedRegKeys.has(reg.key) &&
        reg.isRunning &&
        !reg.normalizedTooltip &&
        reg.exeBaseName !== '' &&
        reg.exeBaseName !== 'explorer' &&
        Boolean(reg.iconDataUrl) &&
        ((isPinned && reg.isPromoted === 1) || (!isPinned && reg.isPromoted !== 1))
    )
    if (fallbackIdx >= 0) {
      const reg = registry[fallbackIdx]
      usedRegIndices.add(fallbackIdx)
      usedRegKeys.add(reg.key)
      assignedApps.add(idx)
      entry.item.iconDataUrl = reg.iconDataUrl
    }
  }

  return [...appEntries.map((e) => e.item), ...sysEntries]
}

const TRAY_TILE_STEP = 26
const TRAY_SEP_STEP = 11
const TRAY_CHROME_W = 36
const TRAY_SINGLE_ROW_H = 54

export function computeTrayPopupDimensions(
  items: readonly SystemTrayItem[],
  maxDisplayWidthDip = 1920
): { w: number; h: number } {
  const maxWindowWidth = Math.max(240, Math.floor(maxDisplayWidthDip - 24))
  if (items.length === 0) {
    const contentWidth = 190
    return {
      w: Math.min(maxWindowWidth, Math.max(180, Math.ceil(contentWidth + TRAY_CHROME_W))),
      h: TRAY_SINGLE_ROW_H,
    }
  }

  let pinnedCount = 0
  let overflowCount = 0
  let systemCount = 0
  let systemWidth = 0

  for (const item of items) {
    if (item.kind === 'app') {
      if (item.source === 'pinned') pinnedCount += 1
      else overflowCount += 1
      continue
    }
    systemCount += 1
    if (item.systemKind === 'notifications' && /^\d+$/.test(item.shortLabel)) {
      systemWidth += 40
    } else if (item.systemKind === 'other') {
      systemWidth += Math.min(84, Math.max(28, item.shortLabel.length * 9 + 12)) + 2
    } else {
      systemWidth += TRAY_TILE_STEP
    }
  }

  const appCount = pinnedCount + overflowCount
  let contentWidth = pinnedCount * TRAY_TILE_STEP + overflowCount * TRAY_TILE_STEP + systemWidth
  if (pinnedCount > 0 && overflowCount > 0) contentWidth += TRAY_SEP_STEP
  if (appCount > 0 && systemCount > 0) contentWidth += TRAY_SEP_STEP
  // Trailing separator + compact refresh button
  contentWidth += TRAY_SEP_STEP + TRAY_TILE_STEP

  return {
    w: Math.min(maxWindowWidth, Math.max(180, Math.ceil(contentWidth + TRAY_CHROME_W))),
    h: TRAY_SINGLE_ROW_H,
  }
}
