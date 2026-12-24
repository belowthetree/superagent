import { z } from 'zod'
import {
  DeskPluginManifestSchema,
  PluginEnginesSchema,
  type DeskPluginManifest,
  type NativeAddonDeclaration,
  type PluginBuildMode,
  type PluginEngines,
} from './manifest'
import type { DeskpPackage } from './rpc-protocol'

export const SAFE_TIER2_HOST_BUILTINS: readonly string[] = [
  'buffer',
  'events',
  'stream',
  'string_decoder',
  'url',
  'util',
  'crypto',
  'zlib',
  'querystring',
  'path',
] as const

export const DeskpSignatureSchema = z.object({
  alg: z.literal('ed25519'),
  keyId: z.string().min(1).max(120),
  sig: z.string().min(1),
})

export type DeskpSignature = z.infer<typeof DeskpSignatureSchema>

export const DeskpBundleV2ManifestSchema = DeskPluginManifestSchema.extend({
  buildMode: z.enum(['source-jit', 'prebuilt-bundle']),
  engines: PluginEnginesSchema,
})

export const DeskpBundleV2Schema = z.object({
  format: z.literal('superagent-deskp-v2'),
  exportedAt: z.number(),
  manifest: DeskpBundleV2ManifestSchema,
  bundleJs: z.string().min(1),
  hostCjs: z.string().optional(),
  assets: z.record(z.string(), z.string()).optional(),
  sourceTsx: z.string().optional(),
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/, 'sha256 must be 64 hex chars'),
  signature: DeskpSignatureSchema.optional(),
})

export interface DeskpBundleV2 {
  format: 'superagent-deskp-v2'
  exportedAt: number
  manifest: DeskPluginManifest & {
    buildMode: PluginBuildMode
    engines: PluginEngines
    nativeAddons?: NativeAddonDeclaration[]
  }
  bundleJs: string
  hostCjs?: string
  assets?: Record<string, string>
  sourceTsx?: string
  sha256: string
  signature?: DeskpSignature
}

export type DeskpAnyPackage = DeskpPackage | DeskpBundleV2

/**
 * Deterministic sorted-key JSON serialization (browser-safe, zero Node imports).
 */
export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalStringify(item))).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(',')}}`
}

/**
 * Canonical SHA-256 preimage for `.deskp` v2 bundles.
 * Must be hashed identically by `scripts/superagent-pack.mjs` and `SandboxHostService`.
 */
export function buildDeskpV2HashInput(pkg: {
  manifest: unknown
  bundleJs: string
  hostCjs?: string
  assets?: Record<string, string>
  sourceTsx?: string
}): string {
  const normalizedAssets: Record<string, string> = {}
  if (pkg.assets) {
    for (const key of Object.keys(pkg.assets).sort()) {
      const normKey = normalizeAssetRelPath(key)
      if (Object.prototype.hasOwnProperty.call(normalizedAssets, normKey)) {
        throw new Error(`.deskp v2 安全拦截：存在重复的静态资源路径 "${normKey}"`)
      }
      normalizedAssets[normKey] = pkg.assets[key]
    }
  }
  return canonicalStringify({
    manifest: pkg.manifest,
    bundleJs: pkg.bundleJs,
    hostCjs: pkg.hostCjs ?? '',
    sourceTsx: pkg.sourceTsx ?? '',
    assets: normalizedAssets,
  })
}

const RESERVED_ROOT_ASSET_NAMES = new Set([
  'manifest.json',
  'bundle.js',
  'host.js',
  'host.cjs',
  'source.tsx',
  'index.html',
])

export function normalizeAssetRelPath(rawPath: string): string {
  let cleaned = rawPath.trim()
  if (cleaned.startsWith('assets/')) {
    cleaned = cleaned.slice('assets/'.length)
  }
  return cleaned
}

export function isValidAssetRelPath(relPath: string): boolean {
  if (!relPath || relPath.includes('\0') || relPath.includes('\\') || relPath.startsWith('/')) {
    return false
  }
  const segments = relPath.split('/')
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return false
  }
  if (segments.length === 1 && RESERVED_ROOT_ASSET_NAMES.has(segments[0].toLowerCase())) {
    return false
  }
  return true
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, '').split('-')[0].split('+')[0]
  const m = cleaned.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/)
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: m[2] !== undefined ? Number(m[2]) : 0,
    patch: m[3] !== undefined ? Number(m[3]) : 0,
  }
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

function matchesSingleComparator(version: ParsedSemver, token: string): boolean {
  const t = token.trim()
  if (!t || t === '*') return true

  if (t.startsWith('>=')) {
    const rhs = parseSemver(t.slice(2))
    return rhs !== null && compareSemver(version, rhs) >= 0
  }
  if (t.startsWith('<=')) {
    const rhs = parseSemver(t.slice(2))
    return rhs !== null && compareSemver(version, rhs) <= 0
  }
  if (t.startsWith('>')) {
    const rhs = parseSemver(t.slice(1))
    return rhs !== null && compareSemver(version, rhs) > 0
  }
  if (t.startsWith('<')) {
    const rhs = parseSemver(t.slice(1))
    return rhs !== null && compareSemver(version, rhs) < 0
  }
  if (t.startsWith('=')) {
    const rhs = parseSemver(t.slice(1))
    return rhs !== null && compareSemver(version, rhs) === 0
  }
  if (t.startsWith('^')) {
    const rhs = parseSemver(t.slice(1))
    if (!rhs || compareSemver(version, rhs) < 0) return false
    const upper: ParsedSemver =
      rhs.major > 0
        ? { major: rhs.major + 1, minor: 0, patch: 0 }
        : rhs.minor > 0
          ? { major: 0, minor: rhs.minor + 1, patch: 0 }
          : { major: 0, minor: 0, patch: rhs.patch + 1 }
    return compareSemver(version, upper) < 0
  }
  if (t.startsWith('~')) {
    const rhs = parseSemver(t.slice(1))
    if (!rhs || compareSemver(version, rhs) < 0) return false
    const upper: ParsedSemver = { major: rhs.major, minor: rhs.minor + 1, patch: 0 }
    return compareSemver(version, upper) < 0
  }

  const exact = parseSemver(t)
  return exact !== null && compareSemver(version, exact) === 0
}

/**
 * Lightweight browser-safe SemVer range matcher supporting `*`, exact, `=`,
 * `>=`, `<=`, `>`, `<`, `^`, `~`, space-separated AND comparators, and `||` OR groups.
 */
export function satisfiesSemverRange(version: string, range: string): boolean {
  const parsed = parseSemver(version)
  if (!parsed) return false
  const trimmedRange = range.trim()
  if (!trimmedRange || trimmedRange === '*') return true

  const orGroups = trimmedRange.split('||').map((g) => g.trim()).filter(Boolean)
  if (orGroups.length === 0) return false

  return orGroups.some((group) => {
    // Allow forms like ">= 0.1.0" as well as ">=0.1.0"
    const normalized = group.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
    const tokens = normalized.split(/\s+/).filter(Boolean)
    return tokens.every((tok) => matchesSingleComparator(parsed, tok))
  })
}
