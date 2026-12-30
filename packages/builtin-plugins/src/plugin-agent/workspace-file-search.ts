import { spawn } from 'node:child_process'
import type { Dirent } from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  expandEnvPlaceholders,
  type AgentFileSuggestionEntry,
  type AgentFileSuggestionKind,
  type AgentFileSuggestionsResponse,
} from '@superagent/shared'

/**
 * Workspace file/directory suggestion engine ported from Paseo's `directory-suggestions.ts`,
 * `text-match.ts`, and `path.ts` with zero external dependencies.
 *
 * Host-only (uses `node:*` modules). Do NOT import from renderer/client modules.
 */

export const WORKSPACE_SEARCH_HIDDEN_DIRECTORIES = [
  '.agents',
  '.claude',
  '.codex',
  '.cursor',
  '.gemini',
  '.github',
  '.opencode',
  '.paseo',
  '.vscode',
] as const

export const IGNORED_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  'node_modules',
  'venv',
  '.venv',
  'env',
  'virtualenv',
  'dist',
  'build',
  'target',
  'out',
  'coverage',
  'vendor',
  '__pycache__',
  '.git',
  '.trajectories',
  'appdata',
  '$recycle.bin',
  'system volume information',
])

export const HOME_FALLBACK_IGNORED_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  'appdata',
  'library',
])

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100
const DEFAULT_MAX_DEPTH = 12
const DEFAULT_MAX_ENTRIES_SCANNED = 20_000
const DEFAULT_SEARCH_DEADLINE_MS = 3_000
const GIT_IGNORE_CACHE_TTL_MS = 8_000
const GIT_IGNORE_CACHE_MAX_ENTRIES = 128
const GIT_IGNORE_TIMEOUT_MS = 3_000
const NO_SEGMENT_INDEX = Number.MAX_SAFE_INTEGER
const NO_MATCH_OFFSET = Number.MAX_SAFE_INTEGER
const NO_FUZZY_SCORE = Number.MAX_SAFE_INTEGER
const NO_MATCH_TIER = 5
const MAX_CONFIDENT_FUZZY_SKIPS_PER_CHARACTER = 2

const TIER_EXACT = 0
const TIER_WHOLE_WORD = 1
const TIER_PREFIX = 2
const TIER_WORD_START = 3
const TIER_SUBSTRING = 4
const TIER_SUBSEQUENCE = 5

const WINDOWS_DRIVE_QUERY_RE = /^([a-zA-Z]):[/\\]/
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/

interface MatchScore {
  tier: number
  offset: number
  spread?: number
}

interface RankFields {
  matchTier: number
  segmentIndex: number
  matchOffset: number
  fuzzyScore: number
}

interface RankedEntry extends AgentFileSuggestionEntry, RankFields {
  depth: number
}

interface QueryPlan {
  isPathQuery: boolean
  parentPart: string
  searchTerm: string
  normalizedQuery: string
  allowHiddenMatch: boolean
  browseExactPath?: boolean
}

interface ChildEntry {
  name: string
  resolvedPath: string
  kind: AgentFileSuggestionKind
  viaSymlink: boolean
}

interface WalkStart {
  visiblePath: string
  resolvedPath: string
}

interface TraversedEntry extends ChildEntry {
  visiblePath: string
  depth: number
}

interface GitIgnoreCacheEntry {
  expiresAt: number
  paths: Promise<Set<string>>
}

const gitIgnoredPathsCache = new Map<string, GitIgnoreCacheEntry>()

export interface SearchDirectoryEntriesOptions {
  root: string
  query: string
  pathFormat: 'relative' | 'absolute'
  pathQueryPolicy?: 'rooted' | 'slashes'
  rootAliases?: readonly string[]
  blankQueryBehavior?: 'none' | 'children'
  traversableHiddenDirectoryNames?: readonly string[]
  extraIgnoredDirectoryNames?: readonly string[]
  includeFiles?: boolean
  includeDirectories?: boolean
  limit?: number
  maxDepth?: number
  maxEntriesScanned?: number
  confidentResultScanThreshold?: number
  respectGitIgnore?: boolean
  deadlineMs?: number
}

interface SearchInput {
  root: string
  compareAsWindows: boolean
  plan: QueryPlan
  includeFiles: boolean
  includeDirectories: boolean
  pathFormat: 'relative' | 'absolute'
  pathQueryPolicy: 'rooted' | 'slashes'
  hiddenDirectoryNames: Set<string>
  ignoredDirectoryNames: ReadonlySet<string>
  limit: number
  maxDepth: number
  maxEntriesScanned: number
  confidentResultScanThreshold: number | undefined
  gitIgnoredPaths: Set<string>
  signal: AbortSignal
  found: RankedEntry[]
}

export function expandTilde(inputPath: string): string {
  const homeDir = process.env.HOME || os.homedir()
  if (inputPath === '~') return homeDir
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(homeDir, inputPath.slice(2))
  }
  return inputPath
}

export function looksLikeDefiniteWindowsPath(value: string): boolean {
  return (
    WINDOWS_DRIVE_RE.test(value) ||
    /^[/\\]{2}\?[/\\]/u.test(value) ||
    /^\\{2}[^/\\]+[/\\][^/\\]+/u.test(value)
  )
}

function stripWindowsNamespacePrefix(value: string): string {
  const driveMatch = value.match(/^[/\\]{2}\?[/\\]([a-zA-Z]:)[/\\](.*)$/u)
  if (driveMatch?.[1]) {
    return `${driveMatch[1]}\\${driveMatch[2] ?? ''}`
  }
  const uncMatch = value.match(/^[/\\]{2}\?[/\\]UNC[/\\]([^/\\]+)[/\\]([^/\\]+)(?:[/\\](.*))?$/iu)
  if (uncMatch?.[1] && uncMatch?.[2]) {
    const rest = uncMatch[3]
    return `\\\\${uncMatch[1]}\\${uncMatch[2]}${rest !== undefined ? `\\${rest}` : ''}`
  }
  return value
}

function stripTrailingSeparators(value: string, root: string, compareAsWindows: boolean): string {
  const sepRe = compareAsWindows ? /[\\/]/u : /\//u
  let result = value
  while (result.length > root.length && sepRe.test(result[result.length - 1] ?? '')) {
    result = result.slice(0, -1)
  }
  return result
}

function normalizePathPreservingCase(value: string, compareAsWindows: boolean): string {
  const platformPath = compareAsWindows ? path.win32 : path.posix
  const cleaned = compareAsWindows ? stripWindowsNamespacePrefix(value) : value
  const normalized = platformPath.normalize(cleaned)
  return stripTrailingSeparators(normalized, platformPath.parse(normalized).root, compareAsWindows)
}

export function normalizePathForComparison(value: string, compareAsWindows: boolean): string {
  const normalized = normalizePathPreservingCase(value, compareAsWindows)
  return compareAsWindows ? normalized.toLowerCase() : normalized
}

export function isPathInsideRoot(root: string, candidate: string): boolean {
  const compareAsWindows =
    looksLikeDefiniteWindowsPath(root) || looksLikeDefiniteWindowsPath(candidate)
  const platformPath = compareAsWindows ? path.win32 : path.posix
  const normRoot = normalizePathForComparison(root, compareAsWindows)
  const normCandidate = normalizePathForComparison(candidate, compareAsWindows)
  const rel = platformPath.relative(normRoot, normCandidate)
  if (rel === '..' || rel.startsWith(`..${platformPath.sep}`) || platformPath.isAbsolute(rel)) {
    return false
  }
  return true
}

function formatOutputPath(
  root: string,
  absolutePath: string,
  format: 'relative' | 'absolute'
): string {
  if (format === 'absolute') {
    return absolutePath.split(path.sep).join('/')
  }
  const rel = path.relative(root, absolutePath)
  return rel ? rel.split(path.sep).join('/') : '.'
}

function normalizeRelativePath(root: string, absolutePath: string): string {
  const rel = path.relative(root, absolutePath)
  return rel ? rel.split(path.sep).join('/') : '.'
}

function isFilesystemRoot(inputPath: string): boolean {
  return path.relative(path.parse(inputPath).root, inputPath) === ''
}

function isWordBoundaryChar(ch: string | undefined): boolean {
  if (ch === undefined) return true
  return !/[a-z0-9]/.test(ch)
}

function scoreSubstringMatch(query: string, text: string): MatchScore | null {
  let best: MatchScore | null = null
  let pos = 0
  while (pos <= text.length - query.length) {
    const found = text.indexOf(query, pos)
    if (found === -1) break
    const before = found > 0 ? text[found - 1] : undefined
    const after = text[found + query.length]
    const startsAtBoundary = found === 0 || isWordBoundaryChar(before)
    const endsAtBoundary = after === undefined || isWordBoundaryChar(after)
    let tier: number
    if (startsAtBoundary && endsAtBoundary) tier = TIER_WHOLE_WORD
    else if (found === 0) tier = TIER_PREFIX
    else if (startsAtBoundary) tier = TIER_WORD_START
    else tier = TIER_SUBSTRING
    if (!best || tier < best.tier || (tier === best.tier && found < best.offset)) {
      best = { tier, offset: found }
    }
    pos = found + 1
  }
  return best
}

function scoreSubsequenceMatch(query: string, text: string): MatchScore | null {
  let qi = 0
  let first = -1
  let last = -1
  for (let ti = 0; ti < text.length && qi < query.length; ti += 1) {
    if (/\s/u.test(text[ti])) {
      qi = 0
      first = -1
      last = -1
      continue
    }
    if (text[ti] !== query[qi]) continue
    if (first === -1) first = ti
    last = ti
    qi += 1
  }
  if (qi !== query.length || first === -1) return null
  return { tier: TIER_SUBSEQUENCE, offset: first, spread: last - first + 1 }
}

function scoreMatch(query: string, text: string): MatchScore | null {
  if (!query) return { tier: TIER_EXACT, offset: 0 }
  const q = query.toLowerCase()
  const t = text.toLowerCase()
  if (t === q) return { tier: TIER_EXACT, offset: 0 }
  return scoreSubstringMatch(q, t) ?? scoreSubsequenceMatch(q, t)
}

function compactText(value: string): { value: string; offsets: number[] } {
  let compact = ''
  const offsets: number[] = []
  for (let i = 0; i < value.length; i += 1) {
    if (!/[a-z0-9]/i.test(value[i])) continue
    compact += value[i].toLowerCase()
    offsets.push(i)
  }
  return { value: compact, offsets }
}

function scorePathMatch(query: string, candidatePath: string): MatchScore | null {
  const direct = scoreMatch(query, candidatePath)
  if (direct) return direct
  const cq = compactText(query)
  const cp = compactText(candidatePath)
  if (!cq.value || !cp.value) return null
  const cs = scoreMatch(cq.value, cp.value)
  if (!cs) return null
  return { ...cs, offset: cp.offsets[cs.offset] ?? cs.offset }
}

function scoreFuzzySubsequence(query: string, candidate: string): number | null {
  let qi = 0
  let first = -1
  let prev = -1
  let gaps = 0
  for (let i = 0; i < candidate.length && qi < query.length; i += 1) {
    if (candidate[i] !== query[qi]) continue
    if (first < 0) first = i
    if (prev >= 0) gaps += i - prev - 1
    prev = i
    qi += 1
  }
  return qi === query.length && first >= 0 ? first + gaps : null
}

function rankSegmentMatch(
  query: string,
  segments: readonly string[],
  offset: number,
  fuzzyScore: number | null
): RankFields | null {
  const matchOffset = offset >= 0 ? offset : NO_MATCH_OFFSET
  const exact = segments.findIndex((seg) => seg === query)
  if (exact >= 0) {
    return {
      matchTier: 0,
      segmentIndex: exact,
      matchOffset,
      fuzzyScore: fuzzyScore ?? NO_FUZZY_SCORE,
    }
  }
  const prefix = segments.findIndex((seg) => seg.startsWith(query))
  if (prefix >= 0) {
    return {
      matchTier: 1,
      segmentIndex: prefix,
      matchOffset,
      fuzzyScore: fuzzyScore ?? NO_FUZZY_SCORE,
    }
  }
  const substring = segments.findIndex((seg) => seg.includes(query))
  if (substring >= 0) {
    return {
      matchTier: 2,
      segmentIndex: substring,
      matchOffset,
      fuzzyScore: fuzzyScore ?? NO_FUZZY_SCORE,
    }
  }
  return null
}

function rankEntry(entry: TraversedEntry, input: SearchInput): RankedEntry {
  const relPath = normalizeRelativePath(input.root, entry.visiblePath)
  const lowerPath = relPath.toLowerCase()
  const query = (
    input.plan.isPathQuery ? input.plan.normalizedQuery : input.plan.searchTerm
  ).toLowerCase()
  const segments = lowerPath === '.' ? [] : lowerPath.split('/')
  const pathScore = query ? scorePathMatch(query, relPath) : null

  let fields: RankFields
  if (input.plan.isPathQuery && query) {
    fields = {
      matchTier: pathScore ? Math.min(pathScore.tier, 4) : NO_MATCH_TIER,
      segmentIndex: NO_SEGMENT_INDEX,
      matchOffset: pathScore?.offset ?? NO_MATCH_OFFSET,
      fuzzyScore: pathScore?.spread ?? NO_FUZZY_SCORE,
    }
  } else if (!query) {
    fields = {
      matchTier: 3,
      segmentIndex: NO_SEGMENT_INDEX,
      matchOffset: NO_MATCH_OFFSET,
      fuzzyScore: NO_FUZZY_SCORE,
    }
  } else {
    const offset = lowerPath.indexOf(query)
    const lastSeg = segments.length > 0 ? segments[segments.length - 1] : ''
    const fuzzyScore = scoreFuzzySubsequence(query, lastSeg)
    const segRank = rankSegmentMatch(query, segments, offset, fuzzyScore)
    if (segRank) {
      fields = segRank
    } else if (input.pathFormat === 'relative' ? lowerPath.startsWith(query) : offset >= 0) {
      fields = {
        matchTier: 3,
        segmentIndex: NO_SEGMENT_INDEX,
        matchOffset: offset,
        fuzzyScore: fuzzyScore ?? NO_FUZZY_SCORE,
      }
    } else if (fuzzyScore !== null) {
      fields = {
        matchTier: 4,
        segmentIndex: NO_SEGMENT_INDEX,
        matchOffset: offset >= 0 ? offset : NO_MATCH_OFFSET,
        fuzzyScore,
      }
    } else {
      fields = {
        matchTier: pathScore ? Math.min(pathScore.tier, 4) : NO_MATCH_TIER,
        segmentIndex: NO_SEGMENT_INDEX,
        matchOffset: pathScore?.offset ?? NO_MATCH_OFFSET,
        fuzzyScore: pathScore?.spread ?? NO_FUZZY_SCORE,
      }
    }
  }

  return {
    path: entry.visiblePath,
    kind: entry.kind,
    ...fields,
    depth: relPath === '.' ? 0 : segments.length,
  }
}

function compareRank(left: RankedEntry, right: RankedEntry): number {
  return (
    left.matchTier - right.matchTier ||
    left.segmentIndex - right.segmentIndex ||
    left.matchOffset - right.matchOffset ||
    left.fuzzyScore - right.fuzzyScore ||
    left.depth - right.depth ||
    (left.kind === right.kind ? 0 : left.kind === 'directory' ? -1 : 1) ||
    left.path.localeCompare(right.path)
  )
}

function hasConfidentResult(entries: readonly RankedEntry[], query: string): boolean {
  const maxFuzzyScore = query.length * MAX_CONFIDENT_FUZZY_SKIPS_PER_CHARACTER
  return entries.some(
    (e) => e.matchTier < 4 || (e.matchTier === 4 && e.fuzzyScore <= maxFuzzyScore)
  )
}

function queryRequestsHidden(normalized: string): boolean {
  return normalized.split('/').some((seg) => seg.startsWith('.') && seg.length > 0 && seg !== '.')
}

function normalizeQueryInput(input: {
  query: string
  root: string
  configuredRoot: string
  aliases: readonly string[]
}): { typed: string; normalized: string; rooted: boolean; isAbsolute: boolean } | null {
  const typed = input.query.trim().replace(/\\/g, '/')
  let normalized = typed
  let rooted = false
  let isAbsolute = false

  for (const alias of input.aliases) {
    if (normalized === alias || normalized.startsWith(`${alias}/`)) {
      rooted = true
      normalized = normalized.slice(alias.length).replace(/^\/+/, '')
      break
    }
  }

  if (path.isAbsolute(normalized) || WINDOWS_DRIVE_RE.test(normalized)) {
    isAbsolute = true
    const browseAbsoluteDirectory = normalized.endsWith('/')
    const absPath = path.resolve(normalized)
    let queryRoot: string | null = null
    if (isPathInsideRoot(input.root, absPath)) {
      queryRoot = input.root
    } else if (isPathInsideRoot(input.configuredRoot, absPath)) {
      queryRoot = input.configuredRoot
    }
    if (!queryRoot) return null
    rooted = true
    normalized = normalizeRelativePath(queryRoot, absPath)
    if (browseAbsoluteDirectory && normalized !== '.') {
      normalized = `${normalized}/`
    }
  }

  if (normalized.startsWith('./')) {
    rooted = true
  }
  normalized = normalized.replace(/^\.\/+/, '').replace(/\/{2,}/g, '/')
  if (normalized === '.' && (rooted || typed === '.')) {
    normalized = ''
  }
  return { typed, normalized, rooted, isAbsolute }
}

function parseQuery(input: {
  query: string
  root: string
  configuredRoot: string
  policy: 'rooted' | 'slashes'
  aliases: readonly string[]
  blankBehavior: 'none' | 'children'
}): QueryPlan | null {
  const norm = normalizeQueryInput(input)
  if (!norm) return null

  const { typed, normalized, rooted, isAbsolute } = norm
  if (!normalized) {
    const explicitlyBrowseRoot = rooted || typed === '.'
    if (!explicitlyBrowseRoot && input.blankBehavior !== 'children') return null
    return {
      isPathQuery: true,
      parentPart: '',
      searchTerm: '',
      normalizedQuery: '',
      allowHiddenMatch: false,
    }
  }

  const allowHiddenMatch = queryRequestsHidden(normalized)
  if (isAbsolute && isFilesystemRoot(input.root) && !normalized.includes('/')) {
    return {
      isPathQuery: true,
      parentPart: normalized,
      searchTerm: '',
      normalizedQuery: normalized,
      allowHiddenMatch,
      browseExactPath: true,
    }
  }

  const isPathQuery = rooted || (input.policy === 'slashes' && normalized.includes('/'))
  const slash = normalized.lastIndexOf('/')
  const browseExactPath =
    input.policy === 'rooted' && normalized.endsWith('/') && slash >= 0
  return {
    isPathQuery,
    parentPart: isPathQuery && slash >= 0 ? normalized.slice(0, slash) : '',
    searchTerm: isPathQuery && slash >= 0 ? normalized.slice(slash + 1) : normalized,
    normalizedQuery: normalized,
    allowHiddenMatch,
    ...(browseExactPath ? { browseExactPath: true } : {}),
  }
}

function pruneGitIgnoredPathsCache(now: number): void {
  if (gitIgnoredPathsCache.size <= GIT_IGNORE_CACHE_MAX_ENTRIES) return
  for (const [key, entry] of gitIgnoredPathsCache) {
    if (entry.expiresAt <= now) gitIgnoredPathsCache.delete(key)
  }
  while (gitIgnoredPathsCache.size > GIT_IGNORE_CACHE_MAX_ENTRIES) {
    const oldest = gitIgnoredPathsCache.keys().next().value
    if (!oldest) return
    gitIgnoredPathsCache.delete(oldest)
  }
}

function loadGitIgnoredPaths(root: string, compareAsWindows: boolean): Promise<Set<string>> {
  const now = Date.now()
  const cacheKey = normalizePathForComparison(root, compareAsWindows)
  const cached = gitIgnoredPathsCache.get(cacheKey)
  if (cached && cached.expiresAt > now) return cached.paths

  const promise = new Promise<Set<string>>((resolve) => {
    const out = new Set<string>()
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(out)
    }

    let child: ReturnType<typeof spawn> | null = null
    const timer = setTimeout(() => {
      try {
        child?.kill()
      } catch {
        // ignore
      }
      done()
    }, GIT_IGNORE_TIMEOUT_MS)
    timer.unref?.()

    try {
      child = spawn(
        'git',
        ['ls-files', '-o', '-i', '--directory', '--exclude-standard', '-z'],
        {
          cwd: root,
          windowsHide: true,
          env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
          stdio: ['ignore', 'pipe', 'ignore'],
        }
      )
      const chunks: Buffer[] = []
      let totalBytes = 0
      const MAX_BYTES = 4 * 1024 * 1024
      child.stdout?.on('data', (chunk: Buffer) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        totalBytes += buf.byteLength
        if (totalBytes <= MAX_BYTES) {
          chunks.push(buf)
        }
      })
      child.once('error', () => done())
      child.once('close', (code) => {
        if (code === 0 && chunks.length > 0) {
          const text = Buffer.concat(chunks).toString('utf8')
          for (const rel of text.split('\0')) {
            if (!rel) continue
            const abs = path.resolve(root, rel.replace(/\/$/, ''))
            out.add(normalizePathForComparison(abs, compareAsWindows))
          }
        }
        done()
      })
    } catch {
      done()
    }
  })

  gitIgnoredPathsCache.set(cacheKey, {
    expiresAt: now + GIT_IGNORE_CACHE_TTL_MS,
    paths: promise,
  })
  pruneGitIgnoredPathsCache(now)
  return promise
}

function isGitIgnoredPath(absPath: string, input: SearchInput): boolean {
  if (input.gitIgnoredPaths.size === 0) return false
  const normRoot = normalizePathForComparison(input.root, input.compareAsWindows)
  let candidate = absPath
  while (isPathInsideRoot(input.root, candidate)) {
    const norm = normalizePathForComparison(candidate, input.compareAsWindows)
    if (norm === normRoot) break
    if (input.gitIgnoredPaths.has(norm)) return true
    const parent = path.dirname(candidate)
    if (parent === candidate) break
    candidate = parent
  }
  return false
}

function isNewlyGitIgnored(entry: ChildEntry, input: SearchInput): boolean {
  if (input.gitIgnoredPaths.size === 0) return false
  if (entry.viaSymlink) return isGitIgnoredPath(entry.resolvedPath, input)
  return input.gitIgnoredPaths.has(
    normalizePathForComparison(entry.resolvedPath, input.compareAsWindows)
  )
}

function shouldDiscover(entry: ChildEntry, input: SearchInput): boolean {
  if (isNewlyGitIgnored(entry, input)) return false
  if (entry.kind === 'file') {
    if (!input.includeFiles) return false
    return !entry.name.startsWith('.') || input.plan.allowHiddenMatch
  }
  if (input.ignoredDirectoryNames.has(entry.name.toLowerCase())) return false
  if (!entry.name.startsWith('.')) return true
  return input.hiddenDirectoryNames.has(entry.name) || input.plan.allowHiddenMatch
}

function shouldSuggest(entry: TraversedEntry, input: SearchInput): boolean {
  if (entry.name.startsWith('.') && !input.plan.allowHiddenMatch) return false
  if (entry.kind === 'directory' && !input.includeDirectories) return false
  if (entry.kind === 'file' && !input.includeFiles) return false
  if (!input.plan.normalizedQuery || (input.plan.browseExactPath && !input.plan.searchTerm)) {
    return true
  }
  return rankEntry(entry, input).matchTier !== NO_MATCH_TIER
}

async function resolveChild(directory: string, dirent: Dirent): Promise<ChildEntry | null> {
  const visiblePath = path.join(directory, dirent.name)
  if (dirent.isDirectory()) {
    return { name: dirent.name, resolvedPath: visiblePath, kind: 'directory', viaSymlink: false }
  }
  if (dirent.isFile()) {
    return { name: dirent.name, resolvedPath: visiblePath, kind: 'file', viaSymlink: false }
  }
  if (!dirent.isSymbolicLink()) return null
  const resolved = await fsp.realpath(visiblePath).catch(() => null)
  if (!resolved) return null
  const st = await fsp.stat(resolved).catch(() => null)
  if (!st) return null
  if (st.isDirectory()) {
    return { name: dirent.name, resolvedPath: resolved, kind: 'directory', viaSymlink: true }
  }
  if (st.isFile()) {
    return { name: dirent.name, resolvedPath: resolved, kind: 'file', viaSymlink: true }
  }
  return null
}

const DIR_CHILDREN_CACHE_TTL_MS = 8_000
const DIR_CHILDREN_CACHE_MAX = 2_048
const childNameCollator = new Intl.Collator(undefined, { numeric: false, sensitivity: 'variant' })
const dirChildrenCache = new Map<
  string,
  { expiresAt: number; entries: ChildEntry[] | Promise<ChildEntry[]> }
>()
const resolvedDirCache = new Map<string, { expiresAt: number; resolved: string | null }>()

function pruneDirChildrenCache(now: number): void {
  if (dirChildrenCache.size <= DIR_CHILDREN_CACHE_MAX) return
  for (const [k, v] of dirChildrenCache) {
    if (v.expiresAt <= now || dirChildrenCache.size > DIR_CHILDREN_CACHE_MAX) {
      dirChildrenCache.delete(k)
    }
    if (dirChildrenCache.size <= DIR_CHILDREN_CACHE_MAX) break
  }
}

async function loadDirectoryChildren(directory: string): Promise<ChildEntry[]> {
  const now = Date.now()
  const cached = dirChildrenCache.get(directory)
  if (cached && cached.expiresAt > now) {
    return cached.entries
  }
  const loadPromise = (async (): Promise<ChildEntry[]> => {
    let dirents: Dirent[]
    try {
      dirents = await fsp.readdir(directory, { withFileTypes: true })
    } catch {
      return []
    }
    dirents.sort((a, b) => childNameCollator.compare(a.name, b.name))
    const resolvedList: ChildEntry[] = []
    for (const dirent of dirents) {
      const child = await resolveChild(directory, dirent)
      if (child) resolvedList.push(child)
    }
    dirChildrenCache.set(directory, {
      expiresAt: Date.now() + DIR_CHILDREN_CACHE_TTL_MS,
      entries: resolvedList,
    })
    pruneDirChildrenCache(Date.now())
    return resolvedList
  })()
  dirChildrenCache.set(directory, {
    expiresAt: now + DIR_CHILDREN_CACHE_TTL_MS,
    entries: loadPromise,
  })
  return loadPromise
}

async function* readChildren(directory: string, input: SearchInput): AsyncGenerator<ChildEntry> {
  if (input.signal.aborted) return
  const children = await loadDirectoryChildren(directory)
  for (const child of children) {
    if (input.signal.aborted) return
    yield child
  }
}

async function* roundRobin<T>(branches: AsyncIterable<AsyncGenerator<T>>): AsyncGenerator<T> {
  let active: AsyncIterable<AsyncGenerator<T>> | Array<AsyncGenerator<T>> = branches
  while (true) {
    const nextRound: Array<AsyncGenerator<T>> = []
    for await (const branch of active) {
      const next = await branch.next()
      if (!next.done) {
        nextRound.push(branch)
        yield next.value
      }
    }
    if (nextRound.length === 0) return
    active = nextRound
  }
}

async function* walkBranch(
  entry: TraversedEntry,
  input: SearchInput,
  visited: Set<string>
): AsyncGenerator<TraversedEntry> {
  yield entry
  if (entry.kind !== 'directory' || entry.depth >= input.maxDepth) return
  const visitKey = normalizePathForComparison(entry.resolvedPath, input.compareAsWindows)
  if (visited.has(visitKey)) return
  visited.add(visitKey)
  yield* roundRobin(walkChildren(entry, entry.depth + 1, input, visited))
}

async function* walkChildren(
  parent: WalkStart,
  depth: number,
  input: SearchInput,
  visited: Set<string>
): AsyncGenerator<AsyncGenerator<TraversedEntry>> {
  for await (const child of readChildren(parent.resolvedPath, input)) {
    if (input.signal.aborted) return
    if (child.viaSymlink && !isPathInsideRoot(input.root, child.resolvedPath)) continue
    if (!shouldDiscover(child, input)) continue
    yield walkBranch(
      { ...child, visiblePath: path.join(parent.visiblePath, child.name), depth },
      input,
      visited
    )
  }
}

async function searchChildren(input: SearchInput): Promise<void> {
  const typedParent = path.resolve(input.root, input.plan.parentPart || '.')
  const parent = await fsp.realpath(typedParent).catch(() => null)
  if (!parent || !isPathInsideRoot(input.root, parent)) return
  if (isGitIgnoredPath(parent, input)) return
  for await (const entry of readChildren(parent, input)) {
    if (input.signal.aborted) break
    if (entry.viaSymlink && !isPathInsideRoot(input.root, entry.resolvedPath)) continue
    if (!shouldDiscover(entry, input)) continue
    const candidate: TraversedEntry = {
      ...entry,
      visiblePath: path.join(parent, entry.name),
      depth: 1,
    }
    if (shouldSuggest(candidate, input)) {
      input.found.push(rankEntry(candidate, input))
    }
  }
}

async function searchTree(
  input: SearchInput,
  start: WalkStart = { visiblePath: input.root, resolvedPath: input.root }
): Promise<void> {
  if (!(input.maxEntriesScanned > 0)) return
  const visited = new Set<string>([
    normalizePathForComparison(start.resolvedPath, input.compareAsWindows),
  ])
  const branches = walkChildren(start, 1, input, visited)
  let scanned = 0
  const threshold = input.confidentResultScanThreshold
  for await (const entry of roundRobin(branches)) {
    scanned += 1
    if (shouldSuggest(entry, input)) {
      input.found.push(rankEntry(entry, input))
    }
    if (
      input.signal.aborted ||
      scanned >= input.maxEntriesScanned ||
      (threshold &&
        scanned >= threshold &&
        hasConfidentResult(input.found, input.plan.normalizedQuery || input.plan.searchTerm))
    ) {
      break
    }
  }
}

async function findExactEntry(input: SearchInput): Promise<AgentFileSuggestionEntry | null> {
  if (!input.plan.normalizedQuery) return null
  const cleanRel = input.plan.normalizedQuery.replace(/\/+$/, '')
  if (!cleanRel) return null
  const visiblePath = path.resolve(input.root, cleanRel)
  const resolvedPath = await fsp.realpath(visiblePath).catch(() => null)
  if (!resolvedPath || !isPathInsideRoot(input.root, resolvedPath)) return null
  const st = await fsp.stat(resolvedPath).catch(() => null)
  if (!st) return null
  const kind: AgentFileSuggestionKind | null = st.isDirectory()
    ? 'directory'
    : st.isFile()
      ? 'file'
      : null
  if (!kind) return null
  if (kind === 'directory' && !input.includeDirectories) return null
  if (kind === 'file' && !input.includeFiles) return null
  return {
    path: formatOutputPath(input.root, resolvedPath, input.pathFormat),
    kind,
  }
}

function collectResults(
  input: SearchInput | null,
  exact: AgentFileSuggestionEntry | null
): AgentFileSuggestionEntry[] {
  if (!input) return []
  const unique = new Map<string, RankedEntry>()
  for (const entry of input.found) {
    const key = `${entry.kind}:${normalizePathForComparison(entry.path, input.compareAsWindows)}`
    const existing = unique.get(key)
    if (!existing || compareRank(entry, existing) < 0) {
      unique.set(key, entry)
    }
  }
  const sorted = Array.from(unique.values())
    .sort(compareRank)
    .map((entry) => ({
      path: formatOutputPath(input.root, entry.path, input.pathFormat),
      kind: entry.kind,
    }))
    .slice(0, input.limit)

  if (!exact) return sorted
  return [
    exact,
    ...sorted.filter((e) => !(e.kind === exact.kind && e.path === exact.path)),
  ].slice(0, input.limit)
}

function normalizeLimit(limit: number | undefined): number {
  const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.trunc(limit) : DEFAULT_LIMIT
  return Math.max(1, Math.min(MAX_LIMIT, n))
}

async function resolveDirectory(inputPath: string): Promise<string | null> {
  const key = path.resolve(inputPath)
  const now = Date.now()
  const hit = resolvedDirCache.get(key)
  if (hit && hit.expiresAt > now) {
    return hit.resolved
  }
  const resolved = await fsp.realpath(key).catch(() => null)
  if (!resolved) {
    resolvedDirCache.set(key, { expiresAt: now + 2_000, resolved: null })
    return null
  }
  const st = await fsp.stat(resolved).catch(() => null)
  const val = st?.isDirectory() ? resolved : null
  if (resolvedDirCache.size >= 256) {
    const oldest = resolvedDirCache.keys().next().value
    if (oldest !== undefined) resolvedDirCache.delete(oldest)
  }
  resolvedDirCache.set(key, { expiresAt: now + DIR_CHILDREN_CACHE_TTL_MS, resolved: val })
  return val
}

/**
 * Searches files and directories under `options.root` with fair round-robin traversal,
 * `.gitignore` filtering, exact retrieval, and Paseo-style tiered ranking.
 */
export async function searchDirectoryEntries(
  options: SearchDirectoryEntriesOptions & { signal?: AbortSignal }
): Promise<AgentFileSuggestionEntry[]> {
  const deadline = new AbortController()
  const onExternalAbort = () => deadline.abort()
  if (options.signal) {
    if (options.signal.aborted) return []
    options.signal.addEventListener('abort', onExternalAbort, { once: true })
  }
  const deadlineTimer = setTimeout(
    () => deadline.abort(),
    options.deadlineMs ?? DEFAULT_SEARCH_DEADLINE_MS
  )
  deadlineTimer.unref?.()

  let activeInput: SearchInput | null = null
  let exactEntry: AgentFileSuggestionEntry | null = null

  const run = async (): Promise<AgentFileSuggestionEntry[]> => {
    const includeDirectories = options.includeDirectories ?? true
    const includeFiles = options.includeFiles ?? true
    if (!includeDirectories && !includeFiles) return []

    const resolvedRoot = await resolveDirectory(options.root)
    if (!resolvedRoot) return []

    const compareAsWindows =
      process.platform === 'win32' || looksLikeDefiniteWindowsPath(resolvedRoot)
    const policy = options.pathQueryPolicy ?? 'slashes'
    const plan = parseQuery({
      query: options.query,
      root: resolvedRoot,
      configuredRoot: path.resolve(options.root),
      policy,
      aliases: options.rootAliases ?? [],
      blankBehavior: options.blankQueryBehavior ?? 'children',
    })
    if (!plan) return []

    const gitIgnoredPaths = options.respectGitIgnore
      ? await loadGitIgnoredPaths(resolvedRoot, compareAsWindows)
      : new Set<string>()

    const input: SearchInput = {
      root: resolvedRoot,
      compareAsWindows,
      plan,
      includeFiles,
      includeDirectories,
      pathFormat: options.pathFormat,
      pathQueryPolicy: policy,
      hiddenDirectoryNames: new Set(options.traversableHiddenDirectoryNames ?? []),
      ignoredDirectoryNames:
        options.extraIgnoredDirectoryNames && options.extraIgnoredDirectoryNames.length > 0
          ? new Set([
              ...IGNORED_DIRECTORY_NAMES,
              ...options.extraIgnoredDirectoryNames.map((n) => n.toLowerCase()),
            ])
          : IGNORED_DIRECTORY_NAMES,
      limit: normalizeLimit(options.limit),
      maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
      maxEntriesScanned: options.maxEntriesScanned ?? DEFAULT_MAX_ENTRIES_SCANNED,
      confidentResultScanThreshold: options.confidentResultScanThreshold,
      gitIgnoredPaths,
      signal: deadline.signal,
      found: [],
    }
    activeInput = input

    const resolvesTypedPath = policy === 'rooted' && plan.isPathQuery
    if (plan.browseExactPath || (plan.isPathQuery && resolvesTypedPath)) {
      exactEntry = await findExactEntry(input)
      if (exactEntry && input.limit === 1) return [exactEntry]
    } else if (plan.isPathQuery && !plan.normalizedQuery.endsWith('/')) {
      exactEntry = await findExactEntry(input)
      if (exactEntry && input.limit === 1) return [exactEntry]
    } else if (plan.normalizedQuery && !plan.normalizedQuery.endsWith('/')) {
      exactEntry = await findExactEntry(input)
    }

    const browsesRoot = plan.isPathQuery && !plan.normalizedQuery
    if (browsesRoot || plan.browseExactPath) {
      await searchChildren(input)
    } else if (resolvesTypedPath && plan.parentPart) {
      const visibleParent = path.resolve(input.root, plan.parentPart)
      const resolvedParent = await fsp.realpath(visibleParent).catch(() => null)
      if (resolvedParent && isPathInsideRoot(input.root, resolvedParent)) {
        const st = await fsp.stat(resolvedParent).catch(() => null)
        if (st?.isDirectory()) {
          await searchTree(input, { visiblePath: resolvedParent, resolvedPath: resolvedParent })
        } else {
          await searchTree(input)
        }
      } else {
        await searchTree(input)
      }
    } else {
      await searchTree(input)
    }

    return collectResults(input, exactEntry)
  }

  const expired = new Promise<null>((resolve) => {
    deadline.signal.addEventListener('abort', () => resolve(null), { once: true })
  })
  const searchPromise = run()

  try {
    return (await Promise.race([searchPromise, expired])) ?? collectResults(activeInput, exactEntry)
  } finally {
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort)
    }
    clearTimeout(deadlineTimer)
    deadline.abort()
    searchPromise.catch(() => undefined)
  }
}

/**
 * High-level workspace-aware file suggestion helper used by `AgentService.suggestFiles`.
 */
export async function searchWorkspaceFileSuggestions(input: {
  cwd?: string
  query: string
  limit?: number
  includeFiles?: boolean
  includeDirectories?: boolean
  deadlineMs?: number
  signal?: AbortSignal
}): Promise<AgentFileSuggestionsResponse> {
  const trimmedCwd = input.cwd?.trim()
  const envExpandedCwd = trimmedCwd ? expandEnvPlaceholders(trimmedCwd, process.env).trim() : ''
  const rawQuery = input.query ?? ''

  if (envExpandedCwd) {
    const expandedCwd = expandTilde(envExpandedCwd)
    const resolvedRoot = (await resolveDirectory(expandedCwd)) ?? path.resolve(expandedCwd)
    try {
      const entries = await searchDirectoryEntries({
        root: expandedCwd,
        query: rawQuery,
        pathFormat: 'relative',
        pathQueryPolicy: 'slashes',
        blankQueryBehavior: 'children',
        traversableHiddenDirectoryNames: WORKSPACE_SEARCH_HIDDEN_DIRECTORIES,
        respectGitIgnore: true,
        includeFiles: input.includeFiles ?? true,
        includeDirectories: input.includeDirectories ?? true,
        limit: input.limit,
        deadlineMs: input.deadlineMs,
        signal: input.signal,
      })
      return {
        entries,
        rootPath: formatOutputPath(resolvedRoot, resolvedRoot, 'absolute'),
        pathFormat: 'relative',
      }
    } catch (err) {
      return {
        entries: [],
        rootPath: formatOutputPath(resolvedRoot, resolvedRoot, 'absolute'),
        pathFormat: 'relative',
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  const driveMatch = rawQuery.trim().match(WINDOWS_DRIVE_QUERY_RE)
  const fallbackRoot = driveMatch ? `${driveMatch[1].toUpperCase()}:\\` : os.homedir()
  const resolvedRoot = (await resolveDirectory(fallbackRoot)) ?? path.resolve(fallbackRoot)
  try {
    const entries = await searchDirectoryEntries({
      root: fallbackRoot,
      query: rawQuery,
      pathFormat: 'absolute',
      pathQueryPolicy: 'rooted',
      rootAliases: driveMatch ? [] : ['~'],
      blankQueryBehavior: 'children',
      traversableHiddenDirectoryNames: [],
      extraIgnoredDirectoryNames: Array.from(HOME_FALLBACK_IGNORED_DIRECTORY_NAMES),
      respectGitIgnore: false,
      maxDepth: driveMatch ? 6 : 5,
      maxEntriesScanned: 8_000,
      confidentResultScanThreshold: 4_000,
      includeFiles: input.includeFiles ?? true,
      includeDirectories: input.includeDirectories ?? true,
      limit: input.limit,
      deadlineMs: input.deadlineMs,
      signal: input.signal,
    })
    return {
      entries,
      rootPath: formatOutputPath(resolvedRoot, resolvedRoot, 'absolute'),
      pathFormat: 'absolute',
    }
  } catch (err) {
    return {
      entries: [],
      rootPath: formatOutputPath(resolvedRoot, resolvedRoot, 'absolute'),
      pathFormat: 'absolute',
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
