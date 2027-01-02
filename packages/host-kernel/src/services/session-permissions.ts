import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OverlayDrawerPhase, WindowRole } from '@superagent/shared'

export const VOICE_ALLOWED_WINDOW_ROLES: ReadonlySet<WindowRole> = new Set<WindowRole>([
  'desktop',
  'overlay',
  'overlay-dock',
  'agent-home',
  'agent-settings',
])

export const SHELL_ALWAYS_ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set<string>([
  'clipboard-sanitized-write',
  'fullscreen',
])

export interface ShellPermissionOriginEnv {
  devRendererUrl?: string
  rendererHtmlPath: string
  platform?: NodeJS.Platform
  resolveWindowRole: (webContentsId: number) => WindowRole | null
}

export interface PermissionCheckEvaluationInput {
  webContentsId: number | null
  webContentsUrl?: string
  permission: string
  requestingOrigin?: string
  details: {
    isMainFrame: boolean
    requestingUrl?: string
    embeddingOrigin?: string
    securityOrigin?: string
    mediaType?: 'video' | 'audio' | 'unknown'
  }
}

export interface PermissionRequestEvaluationInput {
  webContentsId: number | null
  webContentsUrl?: string
  permission: string
  details: {
    isMainFrame: boolean
    requestingUrl?: string
    securityOrigin?: string
    mediaTypes?: Array<'video' | 'audio'>
  }
}

export function normalizeFsPathForCompare(
  filePath: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    return path.win32.resolve(filePath).toLowerCase()
  }
  return path.posix.resolve(filePath)
}

function isForbiddenOriginScheme(raw?: string): boolean {
  if (!raw) return false
  const lower = raw.trim().toLowerCase()
  return lower.startsWith('plugin:') || lower.startsWith('sa-preview:')
}

export function isTrustedShellFrameUrl(
  rawUrl: string | undefined,
  env: Pick<ShellPermissionOriginEnv, 'devRendererUrl' | 'rendererHtmlPath' | 'platform'>
): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (!trimmed || isForbiddenOriginScheme(trimmed)) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  const platform = env.platform ?? process.platform
  if (env.devRendererUrl) {
    try {
      const devOrigin = new URL(env.devRendererUrl).origin
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === devOrigin
    } catch {
      return false
    }
  }
  if (parsed.protocol !== 'file:') return false
  try {
    parsed.hash = ''
    parsed.search = ''
    const actualPath = fileURLToPath(parsed, { windows: platform === 'win32' })
    return (
      normalizeFsPathForCompare(actualPath, platform) ===
      normalizeFsPathForCompare(env.rendererHtmlPath, platform)
    )
  } catch {
    return false
  }
}

function resolveTrustedTopFrameRole(
  webContentsId: number | null,
  isMainFrame: boolean,
  effectiveUrl: string | undefined,
  env: ShellPermissionOriginEnv,
  originsToReject: Array<string | undefined>
): WindowRole | null {
  if (webContentsId === null || !Number.isInteger(webContentsId)) return null
  const role = env.resolveWindowRole(webContentsId)
  if (!role) return null
  if (!isMainFrame) return null
  for (const origin of originsToReject) {
    if (isForbiddenOriginScheme(origin)) return null
  }
  if (!isTrustedShellFrameUrl(effectiveUrl, env)) return null
  return role
}

export function evaluatePermissionCheck(
  input: PermissionCheckEvaluationInput,
  env: ShellPermissionOriginEnv
): boolean {
  if (input.details.embeddingOrigin && input.details.embeddingOrigin.trim().length > 0) {
    return false
  }
  const effectiveUrl = input.details.isMainFrame
    ? input.details.requestingUrl || input.webContentsUrl
    : input.details.requestingUrl
  const role = resolveTrustedTopFrameRole(
    input.webContentsId,
    input.details.isMainFrame,
    effectiveUrl,
    env,
    [input.requestingOrigin, input.details.securityOrigin]
  )
  if (!role) return false
  if (SHELL_ALWAYS_ALLOWED_PERMISSIONS.has(input.permission)) {
    return true
  }
  if (input.permission === 'media') {
    if (!VOICE_ALLOWED_WINDOW_ROLES.has(role)) return false
    return input.details.mediaType === 'audio'
  }
  return false
}

export function evaluatePermissionRequest(
  input: PermissionRequestEvaluationInput,
  env: ShellPermissionOriginEnv
): boolean {
  const effectiveUrl = input.details.isMainFrame
    ? input.details.requestingUrl || input.webContentsUrl
    : input.details.requestingUrl
  const role = resolveTrustedTopFrameRole(
    input.webContentsId,
    input.details.isMainFrame,
    effectiveUrl,
    env,
    [input.details.securityOrigin]
  )
  if (!role) return false
  if (SHELL_ALWAYS_ALLOWED_PERMISSIONS.has(input.permission)) {
    return true
  }
  if (input.permission === 'media') {
    if (!VOICE_ALLOWED_WINDOW_ROLES.has(role)) return false
    return (
      Array.isArray(input.details.mediaTypes) &&
      input.details.mediaTypes.length === 1 &&
      input.details.mediaTypes[0] === 'audio'
    )
  }
  return false
}

export interface FocusableWindowLike {
  isDestroyed: () => boolean
  isMinimized: () => boolean
  isFocused: () => boolean
  isVisible?: () => boolean
}

export interface SmartOverlayComposerDrawerLike {
  active: boolean
  phase: OverlayDrawerPhase | null
  window?: FocusableWindowLike | null
  boundsMode?: 'hidden' | 'full' | 'peek' | 'thin-handle'
  hasPendingSlideOut?: boolean
}

export interface AgentComposerFocusBundleLike {
  agentHomeWindow?: FocusableWindowLike | null
  overlayWindow?: FocusableWindowLike | null
  agentHomeBoundsMode?: 'hidden' | 'full' | 'peek' | 'thin-handle'
  deckPhase?: string | null
  overlayDrawerActive?: boolean
  overlayDrawerPhase?: OverlayDrawerPhase | null
  hasPendingSlideOut?: boolean
}

export interface ActiveAgentComposerProbeInput {
  activeOverlayView: string | null
  smartOverlayDrawer?: SmartOverlayComposerDrawerLike | null
  bundles: ReadonlyArray<AgentComposerFocusBundleLike>
}

function isAliveFocusedWindow(win: FocusableWindowLike | null | undefined): boolean {
  if (!win) return false
  try {
    if (win.isDestroyed()) return false
    if (win.isMinimized()) return false
    if (typeof win.isVisible === 'function' && !win.isVisible()) return false
    return Boolean(win.isFocused())
  } catch {
    return false
  }
}

export function evaluateCanDeliverToActiveAgentComposer(
  input: ActiveAgentComposerProbeInput
): boolean {
  const globalOverlayActive = Boolean(input.smartOverlayDrawer?.active)
  if (globalOverlayActive) {
    const d = input.smartOverlayDrawer!
    if (
      (d.boundsMode === undefined || d.boundsMode === 'full') &&
      d.phase === 'home' &&
      !d.hasPendingSlideOut &&
      isAliveFocusedWindow(d.window)
    ) {
      return true
    }
  }
  for (const bundle of input.bundles) {
    if (!globalOverlayActive) {
      const useOverlayDrawer =
        bundle.overlayDrawerActive !== undefined
          ? bundle.overlayDrawerActive
          : bundle.overlayDrawerPhase !== undefined
      const phaseReady = useOverlayDrawer
        ? bundle.overlayDrawerPhase === 'home'
        : bundle.deckPhase === undefined || bundle.deckPhase === 'home'
      if (
        (bundle.agentHomeBoundsMode === undefined || bundle.agentHomeBoundsMode === 'full') &&
        phaseReady &&
        !bundle.hasPendingSlideOut &&
        isAliveFocusedWindow(bundle.agentHomeWindow)
      ) {
        return true
      }
    }
    if (
      input.activeOverlayView === 'agent' &&
      isAliveFocusedWindow(bundle.overlayWindow)
    ) {
      return true
    }
  }
  return false
}
