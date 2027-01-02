import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Code2, Copy, Eye, Minus, PanelRight, Plus, RotateCcw } from 'lucide-react'
import {
  MAX_PANE_MERMAID_CHARS,
  MAX_PANE_MERMAID_CHARS_UNTRUSTED,
  THEME_PRESETS,
  isDarkThemePreset,
  type ThemePresetId,
} from '@superagent/shared'
import { useI18n } from '../../i18n'

/** Minimal DOMParser interface so Node unit tests can inject an XML/SVG parser shim. */
export interface SvgDomNodeLike {
  nodeType: number
  nodeName: string
  nodeValue: string | null
  childNodes: ArrayLike<SvgDomNodeLike>
  attributes?: ArrayLike<{ name: string; value: string }>
}

export interface SvgDomDocumentLike {
  documentElement: SvgDomNodeLike | null
}

export interface SvgDomParserLike {
  parseFromString(input: string, mimeType: string): SvgDomDocumentLike
}

const ALLOWED_SVG_TAGS = new Set<string>([
  'svg',
  'g',
  'defs',
  'symbol',
  'use',
  'title',
  'desc',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'textPath',
  'marker',
  'clipPath',
  'mask',
  'pattern',
  'linearGradient',
  'radialGradient',
  'stop',
  'style',
])

const BLOCKED_SVG_TAGS = new Set<string>([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'image',
  'a',
  'animate',
  'animatetransform',
  'animatemotion',
  'set',
  'feimage',
])

const ALLOWED_SVG_TAG_BY_LOWER = new Map<string, string>(
  Array.from(ALLOWED_SVG_TAGS).map((tag) => [tag.toLowerCase(), tag])
)

const ALLOWED_SVG_ATTRS = new Set<string>([
  'id',
  'class',
  'viewBox',
  'width',
  'height',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'dx',
  'dy',
  'd',
  'points',
  'transform',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'opacity',
  'clip-path',
  'clip-rule',
  'mask',
  'marker-start',
  'marker-mid',
  'marker-end',
  'markerWidth',
  'markerHeight',
  'markerUnits',
  'refX',
  'refY',
  'orient',
  'overflow',
  'preserveAspectRatio',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'alignment-baseline',
  'letter-spacing',
  'word-spacing',
  'offset',
  'stop-color',
  'stop-opacity',
  'gradientUnits',
  'gradientTransform',
  'patternUnits',
  'patternTransform',
  'spreadMethod',
  'xmlns',
  'role',
  'aria-label',
  'aria-labelledby',
  'aria-roledescription',
  'aria-hidden',
  'tabIndex',
  'style',
  'href',
  'xlink:href',
])

const ATTR_NAME_TO_REACT: Record<string, string> = {
  class: 'className',
  'fill-opacity': 'fillOpacity',
  'fill-rule': 'fillRule',
  'stroke-width': 'strokeWidth',
  'stroke-opacity': 'strokeOpacity',
  'stroke-dasharray': 'strokeDasharray',
  'stroke-dashoffset': 'strokeDashoffset',
  'stroke-linecap': 'strokeLinecap',
  'stroke-linejoin': 'strokeLinejoin',
  'clip-path': 'clipPath',
  'clip-rule': 'clipRule',
  'marker-start': 'markerStart',
  'marker-mid': 'markerMid',
  'marker-end': 'markerEnd',
  'font-family': 'fontFamily',
  'font-size': 'fontSize',
  'font-weight': 'fontWeight',
  'font-style': 'fontStyle',
  'text-anchor': 'textAnchor',
  'dominant-baseline': 'dominantBaseline',
  'alignment-baseline': 'alignmentBaseline',
  'letter-spacing': 'letterSpacing',
  'word-spacing': 'wordSpacing',
  'stop-color': 'stopColor',
  'stop-opacity': 'stopOpacity',
  'xlink:href': 'xlinkHref',
  tabindex: 'tabIndex',
  viewbox: 'viewBox',
  preserveaspectratio: 'preserveAspectRatio',
  markerwidth: 'markerWidth',
  markerheight: 'markerHeight',
  markerunits: 'markerUnits',
  refx: 'refX',
  refy: 'refY',
  gradientunits: 'gradientUnits',
  gradienttransform: 'gradientTransform',
  patternunits: 'patternUnits',
  patterntransform: 'patternTransform',
  spreadmethod: 'spreadMethod',
}

const INTERNAL_FRAGMENT_RE = /^#[a-zA-Z0-9._:-]+$/

function hasUnsafeUrlReference(value: string): boolean {
  if (/javascript\s*:/i.test(value) || /vbscript\s*:/i.test(value) || /data\s*:/i.test(value)) {
    return true
  }
  if (/@import\b/i.test(value) || /expression\s*\(/i.test(value)) {
    return true
  }
  const urlMatches = value.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)
  for (const m of urlMatches) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim()
    if (!INTERNAL_FRAGMENT_RE.test(raw)) return true
  }
  return false
}

function sanitizeSvgStyleText(cssText: string): string {
  if (!cssText) return ''
  let next = cssText
    .replace(/@import\b[^;]*;?/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/javascript\s*:[^;}]*/gi, '')
    .replace(/vbscript\s*:[^;}]*/gi, '')
    .replace(/data\s*:[^;}]*/gi, '')
  next = next.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi, (full, q1, q2, bare) => {
    const target = String(q1 ?? q2 ?? bare ?? '').trim()
    return INTERNAL_FRAGMENT_RE.test(target) ? full : 'none'
  })
  return next
}

function parseInlineStyleToReact(styleText: string): React.CSSProperties | undefined {
  const cleaned = sanitizeSvgStyleText(styleText)
  if (!cleaned.trim()) return undefined
  const out: Record<string, string> = {}
  for (const decl of cleaned.split(';')) {
    const colon = decl.indexOf(':')
    if (colon <= 0) continue
    const rawProp = decl.slice(0, colon).trim()
    const isCustomProp = rawProp.startsWith('--')
    const lowerProp = rawProp.toLowerCase()
    const val = decl.slice(colon + 1).trim()
    if (!rawProp || !val) continue
    if (lowerProp.startsWith('behavior') || lowerProp.startsWith('-moz-binding')) continue
    if (hasUnsafeUrlReference(val)) continue
    const reactProp = isCustomProp
      ? rawProp
      : lowerProp.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
    out[reactProp] = val
  }
  return Object.keys(out).length > 0 ? (out as React.CSSProperties) : undefined
}

function mapSvgNodeToReact(node: SvgDomNodeLike, key: string): React.ReactNode {
  if (node.nodeType === 3) {
    return node.nodeValue ?? ''
  }
  if (node.nodeType !== 1) return null

  const lowerName = node.nodeName.toLowerCase()
  if (BLOCKED_SVG_TAGS.has(lowerName)) return null
  const canonicalTag = ALLOWED_SVG_TAG_BY_LOWER.get(lowerName)
  if (!canonicalTag) return null

  if (canonicalTag === 'style') {
    let rawCss = ''
    for (let i = 0; i < node.childNodes.length; i += 1) {
      const child = node.childNodes[i]
      if (child.nodeType === 3 && child.nodeValue) rawCss += child.nodeValue
    }
    const safeCss = sanitizeSvgStyleText(rawCss).trim()
    if (!safeCss) return null
    return React.createElement('style', { key }, safeCss)
  }

  const props: Record<string, unknown> = { key }
  const attrs = node.attributes
  if (attrs) {
    for (let i = 0; i < attrs.length; i += 1) {
      const attr: { name: string; value: string } = attrs[i]
      const rawName: string = attr.name
      const lowerAttr: string = rawName.toLowerCase()
      if (lowerAttr.startsWith('on')) continue
      if (lowerAttr === 'srcdoc') continue
      if (!ALLOWED_SVG_ATTRS.has(rawName) && !ALLOWED_SVG_ATTRS.has(lowerAttr)) continue

      const value = attr.value
      if (lowerAttr === 'href' || lowerAttr === 'xlink:href') {
        if (!INTERNAL_FRAGMENT_RE.test(value.trim())) continue
        props[lowerAttr === 'xlink:href' ? 'xlinkHref' : 'href'] = value.trim()
        continue
      }
      if (lowerAttr === 'style') {
        const parsedStyle = parseInlineStyleToReact(value)
        if (parsedStyle) props.style = parsedStyle
        continue
      }
      if (hasUnsafeUrlReference(value)) continue
      const reactName = ATTR_NAME_TO_REACT[lowerAttr] ?? rawName
      props[reactName] = value
    }
  }

  if (canonicalTag === 'svg') {
    const existingStyle = (props.style ?? {}) as React.CSSProperties
    props.style = {
      ...existingStyle,
      maxWidth: '100%',
      height: 'auto',
      display: 'block',
    }
  }

  const children: React.ReactNode[] = []
  for (let i = 0; i < node.childNodes.length; i += 1) {
    const mapped = mapSvgNodeToReact(node.childNodes[i], `${key}-${i}`)
    if (mapped !== null) children.push(mapped)
  }
  return React.createElement(canonicalTag, props, ...children)
}

/**
 * 零外部依赖 SVG 白名单清洗器：
 * 通过 DOMParser 解析 XML/SVG 并递归映射为纯 React SVG 元素（无外部清洗库、无原始 HTML 注入）。
 */
export function sanitizeMermaidSvgToReact(
  svgString: string,
  parser?: SvgDomParserLike
): React.ReactElement | null {
  if (!svgString || !svgString.trim()) return null
  const activeParser =
    parser ?? (typeof DOMParser !== 'undefined' ? new DOMParser() : undefined)
  if (!activeParser) return null
  let doc: SvgDomDocumentLike
  try {
    doc = activeParser.parseFromString(svgString, 'image/svg+xml')
  } catch {
    return null
  }
  const root = doc.documentElement
  if (!root || root.nodeType !== 1 || root.nodeName.toLowerCase() !== 'svg') return null
  const result = mapSvgNodeToReact(root, 'mermaid-root')
  return React.isValidElement(result) ? result : null
}

function readCurrentThemePresetId(): ThemePresetId {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement?.getAttribute('data-desk-theme')
    if (attr === 'flat-dark' || attr === 'flat-light') return attr
  }
  return 'flat-light'
}

export function buildMermaidThemeConfig(presetId?: ThemePresetId): {
  presetId: ThemePresetId
  darkMode: boolean
  themeVariables: Record<string, unknown>
} {
  const resolvedPreset = presetId ?? readCurrentThemePresetId()
  const preset = THEME_PRESETS[resolvedPreset]
  const readVar = (token: keyof typeof THEME_PRESETS['flat-light']): string => {
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      const val = window.getComputedStyle(document.documentElement).getPropertyValue(token).trim()
      if (val) return val
    }
    return preset[token]
  }

  const bgSurface = readVar('--desk-bg-surface')
  const bgControl = readVar('--desk-bg-control')
  const bgSunken = readVar('--desk-bg-sunken')
  const borderStrong = readVar('--desk-border-strong')
  const textPrimary = readVar('--desk-text-primary')
  const textSecondary = readVar('--desk-text-secondary')
  const accent = readVar('--desk-accent')
  const accentSoft = readVar('--desk-accent-soft')
  const info = readVar('--desk-info')
  const infoSoft = readVar('--desk-info-soft')
  const success = readVar('--desk-success')
  const successSoft = readVar('--desk-success-soft')
  const warning = readVar('--desk-warning')
  const warningSoft = readVar('--desk-warning-soft')
  const danger = readVar('--desk-danger')
  const dangerSoft = readVar('--desk-danger-soft')
  const fontFamily = readVar('--desk-font-family')

  return {
    presetId: resolvedPreset,
    darkMode: isDarkThemePreset(resolvedPreset),
    themeVariables: {
      fontFamily,
      background: bgSurface,
      primaryColor: bgControl,
      primaryTextColor: textPrimary,
      primaryBorderColor: borderStrong,
      secondaryColor: bgSunken,
      secondaryTextColor: textPrimary,
      secondaryBorderColor: borderStrong,
      tertiaryColor: infoSoft,
      tertiaryTextColor: textPrimary,
      tertiaryBorderColor: info,
      lineColor: textSecondary,
      textColor: textPrimary,
      mainBkg: bgControl,
      nodeBorder: borderStrong,
      clusterBkg: bgSunken,
      clusterBorder: borderStrong,
      edgeLabelBackground: bgSurface,
      actorBkg: bgControl,
      actorBorder: borderStrong,
      actorTextColor: textPrimary,
      signalColor: textSecondary,
      signalTextColor: textPrimary,
      noteBkgColor: warningSoft,
      noteTextColor: textPrimary,
      noteBorderColor: borderStrong,
      accentColor: accent,
      pie1: infoSoft,
      pie2: successSoft,
      pie3: warningSoft,
      pie4: dangerSoft,
      pie5: accentSoft,
      pie6: bgControl,
      pieStrokeColor: borderStrong,
      pieOuterStrokeColor: borderStrong,
      pieSectionTextColor: textPrimary,
      pieTitleTextColor: textPrimary,
      pieLegendTextColor: textPrimary,
      xyChart: {
        backgroundColor: bgSurface,
        titleColor: textPrimary,
        xAxisTitleColor: textPrimary,
        xAxisLabelColor: textSecondary,
        xAxisTickColor: borderStrong,
        xAxisLineColor: borderStrong,
        yAxisTitleColor: textPrimary,
        yAxisLabelColor: textSecondary,
        yAxisTickColor: borderStrong,
        yAxisLineColor: borderStrong,
        plotColorPalette: [info, success, warning, danger, accent].join(','),
      },
    },
  }
}

export interface MermaidBlockViewProps {
  code: string
  unclosed?: boolean
  untrusted?: boolean
  onCopyText?: (text: string) => Promise<void> | void
  onOpenInPane?: () => void
}

const MERMAID_SVG_CACHE_MAX = 64
const mermaidSvgCache = new Map<string, string>()
let mermaidRenderQueue: Promise<unknown> = Promise.resolve()
let mermaidSeq = 0

function getCachedMermaidSvg(cacheKey: string): string | undefined {
  const hit = mermaidSvgCache.get(cacheKey)
  if (hit === undefined) return undefined
  mermaidSvgCache.delete(cacheKey)
  mermaidSvgCache.set(cacheKey, hit)
  return hit
}

function setCachedMermaidSvg(cacheKey: string, svg: string): void {
  if (!svg) return
  if (mermaidSvgCache.has(cacheKey)) {
    mermaidSvgCache.delete(cacheKey)
  } else if (mermaidSvgCache.size >= MERMAID_SVG_CACHE_MAX) {
    const oldestKey = mermaidSvgCache.keys().next().value
    if (oldestKey !== undefined) mermaidSvgCache.delete(oldestKey)
  }
  mermaidSvgCache.set(cacheKey, svg)
}

function enqueueMermaidRender<T>(task: () => Promise<T>): Promise<T> {
  const result = mermaidRenderQueue.then(task, task)
  mermaidRenderQueue = result.then(
    () => undefined,
    () => undefined
  )
  return result
}

export function clearMermaidSvgCacheForTesting(): void {
  mermaidSvgCache.clear()
}

export const MermaidBlockView: React.FC<MermaidBlockViewProps> = ({
  code,
  unclosed = false,
  untrusted = false,
  onCopyText,
  onOpenInPane,
}) => {
  const { l, t } = useI18n()
  const [svgNode, setSvgNode] = useState<React.ReactElement | null>(null)
  const [renderError, setRenderError] = useState<string | null>(null)
  const [errorExpanded, setErrorExpanded] = useState(false)
  const [showSource, setShowSource] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [copied, setCopied] = useState(false)
  const [themeRevision, setThemeRevision] = useState(0)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const maxChars = untrusted ? MAX_PANE_MERMAID_CHARS_UNTRUSTED : MAX_PANE_MERMAID_CHARS
  const oversize = code.length > maxChars
  const sourceLines = useMemo(() => code.split('\n'), [code])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const target = document.documentElement
    const observer = new MutationObserver(() => {
      setThemeRevision((n) => n + 1)
    })
    observer.observe(target, { attributes: true, attributeFilter: ['data-desk-theme'] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (unclosed || oversize || !code.trim()) {
      setSvgNode(null)
      setRenderError(null)
      return
    }
    const currentPreset = readCurrentThemePresetId()
    const cacheKey = `${currentPreset}\0${code}`
    const cachedSvg = getCachedMermaidSvg(cacheKey)
    if (cachedSvg) {
      const safeElement = sanitizeMermaidSvgToReact(cachedSvg)
      if (safeElement) {
        setSvgNode(safeElement)
        setRenderError(null)
        return
      }
      mermaidSvgCache.delete(cacheKey)
    }
    let cancelled = false
    const run = async () => {
      try {
        const svg = await enqueueMermaidRender(async () => {
          if (cancelled) return ''
          const queuedHit = getCachedMermaidSvg(cacheKey)
          if (queuedHit) return queuedHit
          const mod = await import('mermaid')
          const mermaid = mod.default
          if (cancelled) return ''
          const { darkMode, themeVariables } = buildMermaidThemeConfig(currentPreset)
          // Mermaid v13 已移除 htmlLabels 选项并默认纯 SVG 渲染（仍叠加 DOMParser 白名单防线）
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            suppressErrorRendering: true,
            theme: 'base',
            darkMode,
            themeVariables,
          })
          mermaidSeq += 1
          const renderId = `sa-mermaid-${Date.now().toString(36)}-${mermaidSeq}`
          const rendered = await mermaid.render(renderId, code)
          if (rendered.svg) {
            setCachedMermaidSvg(cacheKey, rendered.svg)
          }
          return rendered.svg
        })
        if (cancelled || !svg) return
        const safeElement = sanitizeMermaidSvgToReact(svg)
        if (!safeElement) {
          setSvgNode(null)
          setRenderError(l('图表 SVG 清洗后为空', 'Sanitized SVG output is empty'))
          return
        }
        setSvgNode(safeElement)
        setRenderError(null)
      } catch (err) {
        if (cancelled) return
        setSvgNode(null)
        setRenderError(err instanceof Error ? err.message : String(err))
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [code, unclosed, oversize, themeRevision, l])

  const handleCopy = () => {
    const doCopy = async () => {
      if (onCopyText) {
        await onCopyText(code)
        return
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code)
      }
    }
    void doCopy()
      .then(() => {
        setCopied(true)
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => setCopied(false), 1400)
      })
      .catch(() => undefined)
  }

  const degraded = unclosed || oversize || Boolean(renderError) || !svgNode
  const displaySource = showSource || degraded

  return (
    <div
      data-mermaid-block="true"
      className="rounded-lg overflow-hidden min-w-0 max-w-full"
      style={{
        background: 'var(--desk-bg-surface)',
        border: '1px solid var(--desk-border)',
      }}
    >
      <div
        className="select-none flex items-center justify-between gap-2 px-2.5 py-1.5"
        style={{
          background: 'var(--desk-bg-control)',
          borderBottom: '1px solid var(--desk-separator)',
          color: 'var(--desk-text-secondary)',
          fontSize: 'var(--desk-fs-xs)',
        }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="font-mono uppercase tracking-wider">mermaid</span>
          {unclosed && (
            <span className="desk-chip desk-chip-info text-[length:var(--desk-fs-xs)]">
              {l('流式生成中', 'Streaming')}
            </span>
          )}
          {oversize && (
            <span className="desk-chip desk-chip-warning text-[length:var(--desk-fs-xs)] tabular-nums">
              {l('超过上限 {max}', 'Exceeds {max}', { max: maxChars })}
            </span>
          )}
          {!unclosed && !oversize && renderError && (
            <button
              type="button"
              onClick={() => setErrorExpanded((v) => !v)}
              className="desk-chip desk-chip-warning text-[length:var(--desk-fs-xs)] cursor-pointer"
            >
              {l('语法降级', 'Source fallback')}
            </button>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {!degraded && !displaySource && (
            <>
              <button
                type="button"
                className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}
                aria-label={l('缩小图表', 'Zoom out')}
              >
                <Minus size={12} />
              </button>
              <button
                type="button"
                className="px-1 rounded-xs cursor-pointer tabular-nums hover:opacity-80"
                onClick={() => setZoom(1)}
                title={l('重置缩放', 'Reset zoom')}
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                onClick={() => setZoom((z) => Math.min(2.5, Number((z + 0.15).toFixed(2))))}
                aria-label={l('放大图表', 'Zoom in')}
              >
                <Plus size={12} />
              </button>
              <button
                type="button"
                className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                onClick={() => setZoom(1)}
                aria-label={l('适应视图', 'Fit diagram')}
              >
                <RotateCcw size={11} />
              </button>
            </>
          )}
          {onOpenInPane && (
            <button
              type="button"
              data-code-open-pane="true"
              onClick={onOpenInPane}
              aria-label={l('在分栏中打开图表', 'Open diagram in pane')}
              title={l('在分栏中打开', 'Open in pane')}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-xs cursor-pointer hover:opacity-80"
            >
              <PanelRight size={11} />
              <span>{l('分栏', 'Pane')}</span>
            </button>
          )}
          {!degraded && (
            <button
              type="button"
              onClick={() => setShowSource((v) => !v)}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-xs cursor-pointer hover:opacity-80"
              style={
                showSource
                  ? { background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }
                  : undefined
              }
            >
              {showSource ? <Eye size={11} /> : <Code2 size={11} />}
              <span>{showSource ? l('图表', 'Diagram') : l('源码', 'Source')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-xs cursor-pointer hover:opacity-80"
            aria-label={l('复制 Mermaid 源码', 'Copy Mermaid source')}
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? t('common.copied') : t('common.copy')}</span>
          </button>
        </div>
      </div>

      {errorExpanded && renderError && (
        <div
          className="px-3 py-2 text-[length:var(--desk-fs-xs)] font-mono whitespace-pre-wrap break-words"
          style={{
            background: 'var(--desk-warning-soft)',
            color: 'var(--desk-warning)',
            borderBottom: '1px solid var(--desk-separator)',
          }}
        >
          {renderError}
        </div>
      )}

      {displaySource ? (
        <div
          className="desk-chat-selectable select-text cursor-text overflow-x-auto p-2.5 font-mono leading-snug"
          style={{
            background: 'var(--desk-code-bg)',
            fontSize: 'var(--desk-fs-code)',
            color: 'var(--desk-text-primary)',
          }}
        >
          {sourceLines.map((line, idx) => (
            <div key={idx} className="flex gap-3 min-w-max">
              <span
                className="select-none text-right w-7 shrink-0 tabular-nums"
                style={{ color: 'var(--desk-text-tertiary)' }}
              >
                {idx + 1}
              </span>
              <span className="whitespace-pre">{line || ' '}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="p-3 overflow-auto flex justify-center">
          <div
            style={{
              transform: zoom === 1 ? undefined : `scale(${zoom})`,
              transformOrigin: 'top center',
              maxWidth: zoom <= 1 ? '100%' : undefined,
            }}
          >
            {svgNode}
          </div>
        </div>
      )}
    </div>
  )
}

export default MermaidBlockView
