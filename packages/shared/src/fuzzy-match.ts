export interface FuzzyMatchOptions {
  /** Allow bounded single-typo Damerau-Levenshtein fallback (default: true). */
  allowTypo?: boolean
  /** Require tighter subsequence grouping to avoid noisy matches on secondary fields. */
  strictTightness?: boolean
}

const SEP_RE = /[\s\-_./\\:()\[\]·,]/
const MAX_SUBSEQ_SCAN = 256
const MAX_DP_QUERY = 48

function isUpperAscii(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return code >= 65 && code <= 90
}

function isLowerAscii(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return code >= 97 && code <= 122
}

function isWordBoundary(orig: string, idx: number): boolean {
  if (idx === 0) return true
  const prev = orig[idx - 1]
  if (SEP_RE.test(prev)) return true
  const curr = orig[idx]
  if (isUpperAscii(curr) && isLowerAscii(prev)) return true
  return false
}

function extractSegments(text: string): string[] {
  const segments: string[] = []
  const seen = new Set<string>()
  const push = (seg: string): void => {
    const low = seg.toLowerCase()
    if (low.length === 0 || seen.has(low)) return
    seen.add(low)
    segments.push(low)
  }

  // Extract contiguous ASCII alphanumeric runs, splitting CamelCase inside each run.
  const runRe = /[A-Za-z0-9]+|[\u4e00-\u9fff]+/g
  let m: RegExpExecArray | null
  while ((m = runRe.exec(text)) !== null) {
    const run = m[0]
    if (/[\u4e00-\u9fff]/.test(run)) {
      push(run)
      continue
    }
    const parts = run.match(/[A-Z]+(?=[A-Z][a-z]|\d|$)|[A-Z]?[a-z]+|\d+/g)
    if (parts && parts.length > 1) {
      for (const p of parts) push(p)
    }
    push(run)
  }
  return segments
}

function isAdjacentTransposition(a: string, b: string): boolean {
  if (a.length !== b.length || a.length < 2) return false
  let first = -1
  let second = -1
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      if (first === -1) {
        first = i
      } else if (second === -1) {
        second = i
      } else {
        return false
      }
    }
  }
  return (
    first !== -1 &&
    second === first + 1 &&
    a[first] === b[second] &&
    a[second] === b[first]
  )
}

/**
 * Returns true iff optimal string alignment (restricted Damerau-Levenshtein) distance is exactly 1.
 */
function isDamerauDistanceOne(a: string, b: string): boolean {
  const la = a.length
  const lb = b.length
  const diff = la - lb
  if (diff > 1 || diff < -1) return false

  if (la === lb) {
    let first = -1
    let second = -1
    for (let i = 0; i < la; i++) {
      if (a[i] !== b[i]) {
        if (first === -1) {
          first = i
        } else if (second === -1) {
          second = i
        } else {
          return false
        }
      }
    }
    if (first === -1) return false // distance 0
    if (second === -1) return true // 1 substitution
    // 1 adjacent transposition
    return second === first + 1 && a[first] === b[second] && a[second] === b[first]
  }

  // Insertion / deletion (|la - lb| === 1)
  const shorter = la < lb ? a : b
  const longer = la < lb ? b : a
  let i = 0
  let j = 0
  let skipped = false
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i++
      j++
    } else if (!skipped) {
      skipped = true
      j++
    } else {
      return false
    }
  }
  return true
}

function scoreSubsequence(
  orig: string,
  lower: string,
  token: string,
  strictTightness: boolean,
): number {
  const m = token.length
  const n = Math.min(lower.length, MAX_SUBSEQ_SCAN)
  if (m < 2 || m > n || m > MAX_DP_QUERY) return -1

  // O(n) zero-allocation greedy subsequence pre-screen.
  let checkIdx = 0
  for (let j = 0; j < m; j++) {
    const found = lower.indexOf(token[j], checkIdx)
    if (found === -1 || found >= n) return -1
    checkIdx = found + 1
  }

  // Precompute whether indices align with word/CamelCase boundaries.
  const canIndexOrig = orig.length === lower.length
  const boundary = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    boundary[i] = isWordBoundary(canIndexOrig ? orig : lower, i) ? 1 : 0
  }

  const INF = 1e9
  const stride = n
  const dp = new Float64Array(m * n)
  const parent = new Int32Array(m * n)
  const pos = new Int32Array(m)

  const runDp = (boundaryOnlyNonConsec: boolean): number => {
    dp.fill(INF)
    parent.fill(-1)

    const ch0 = token[0]
    for (let i = 0; i < n; i++) {
      if (lower[i] === ch0 && (!boundaryOnlyNonConsec || boundary[i] === 1)) {
        dp[i] = (boundary[i] ? 0 : 2) + i * 0.02
      }
    }

    for (let j = 1; j < m; j++) {
      const ch = token[j]
      const prevBase = (j - 1) * stride
      const currBase = j * stride
      let bestNonConsec = INF
      let bestNonConsecIdx = -1

      for (let i = 0; i < n; i++) {
        // Incorporate k = i - 2 into the running non-consecutive minimum.
        if (i >= 2) {
          const k = i - 2
          const prevVal = dp[prevBase + k]
          if (prevVal < INF) {
            const adj = prevVal - k * 0.4
            if (adj < bestNonConsec) {
              bestNonConsec = adj
              bestNonConsecIdx = k
            }
          }
        }

        if (lower[i] !== ch) continue

        let bestCost = INF
        let bestPrev = -1

        // Consecutive match (k = i - 1): zero gap cost, counts toward boundaryOrConsec.
        if (i >= 1) {
          const consecVal = dp[prevBase + i - 1]
          if (consecVal < INF && consecVal < bestCost) {
            bestCost = consecVal
            bestPrev = i - 1
          }
        }

        // Non-consecutive match (k <= i - 2).
        if (bestNonConsecIdx !== -1 && (!boundaryOnlyNonConsec || boundary[i] === 1)) {
          const gapCost = (i - 1) * 0.4 + bestNonConsec
          const nonConsecCost = gapCost + (boundary[i] ? 0 : 2)
          if (nonConsecCost < bestCost) {
            bestCost = nonConsecCost
            bestPrev = bestNonConsecIdx
          }
        }

        if (bestPrev !== -1) {
          dp[currBase + i] = bestCost
          parent[currBase + i] = bestPrev
        }
      }
    }

    const lastBase = (m - 1) * stride
    let bestEndCost = INF
    let bestEndIdx = -1
    for (let i = m - 1; i < n; i++) {
      if (dp[lastBase + i] < bestEndCost) {
        bestEndCost = dp[lastBase + i]
        bestEndIdx = i
      }
    }
    return bestEndIdx
  }

  const scoreAlignment = (endIdx: number): number => {
    if (endIdx === -1) return -1
    let cur = endIdx
    for (let j = m - 1; j >= 0; j--) {
      pos[j] = cur
      cur = parent[j * stride + cur]
    }

    let gaps = 0
    let boundaryOrConsec = boundary[pos[0]] ? 1 : 0
    for (let j = 1; j < m; j++) {
      const gap = pos[j] - pos[j - 1] - 1
      gaps += gap
      if (gap === 0 || boundary[pos[j]] === 1) {
        boundaryOrConsec++
      }
    }

    if (m === 2) {
      const maxGaps = strictTightness ? 1 : 2
      if (boundaryOrConsec !== 2 && gaps > maxGaps) return -1
    } else if (strictTightness) {
      const tightOk =
        boundaryOrConsec === m ||
        (boundaryOrConsec >= Math.ceil(m * 0.7) && gaps <= Math.max(6, m * 3))
      if (!tightOk) return -1
    } else {
      const normalOk = boundaryOrConsec >= Math.ceil(m * 0.5) || gaps <= Math.max(4, m * 2)
      if (!normalOk) return -1
    }

    const penalty = Math.min(35, gaps * 0.4 + (m - boundaryOrConsec) * 2 + pos[0] * 0.02)
    return 10 + penalty
  }

  const mainEndIdx = runDp(false)
  if (mainEndIdx === -1) return -1

  const mainScore = scoreAlignment(mainEndIdx)
  if (mainScore >= 0) return mainScore

  // Fallback: retry restricted to boundary-or-consecutive transitions to avoid missing
  // long-gap acronyms when gap penalty outweighs non-boundary cost in the unconstrained DP.
  const boundaryEndIdx = runDp(true)
  return scoreAlignment(boundaryEndIdx)
}

function scoreTypo(orig: string, token: string): number {
  const len = token.length
  if (len < 3 || /\s/.test(token)) return -1
  const segments = extractSegments(orig)
  let best = -1

  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx]
    const candidates: Array<{ value: string; isPrefix: boolean }> = [{ value: seg, isPrefix: false }]
    if (seg.length > len) {
      candidates.push({ value: seg.slice(0, len), isPrefix: true })
      if (len >= 4 && seg.length > len + 1) {
        candidates.push({ value: seg.slice(0, len + 1), isPrefix: true })
      }
    }

    for (const cand of candidates) {
      const matched =
        len === 3
          ? isAdjacentTransposition(token, cand.value)
          : isDamerauDistanceOne(token, cand.value)
      if (!matched) continue
      const score = 50 + (cand.isPrefix ? 2 : 0) + segIdx * 0.05
      if (best < 0 || score < best) best = score
    }
  }

  return best
}

function scoreSingleToken(
  orig: string,
  lower: string,
  token: string,
  opts?: FuzzyMatchOptions,
): number {
  if (lower === token) return 0
  if (lower.startsWith(token)) return 1

  const canIndexOrig = orig.length === lower.length
  let from = 0
  let firstIdx = -1
  while (from <= lower.length - token.length) {
    const idx = lower.indexOf(token, from)
    if (idx === -1) break
    if (firstIdx === -1) firstIdx = idx
    if (isWordBoundary(canIndexOrig ? orig : lower, idx)) {
      return 2 + idx * 0.001
    }
    from = idx + 1
  }
  if (firstIdx !== -1) {
    return 3 + firstIdx * 0.001
  }

  const subScore = scoreSubsequence(orig, lower, token, Boolean(opts?.strictTightness))
  if (subScore >= 0) return subScore

  if (opts?.allowTypo !== false) {
    return scoreTypo(orig, token)
  }
  return -1
}

/**
 * Computes a fuzzy match score where `-1` means no match and smaller values >= 0 rank higher.
 */
export function fuzzyMatchScore(
  text: string,
  query: string,
  opts?: FuzzyMatchOptions,
): number {
  const q = query.trim().toLowerCase()
  if (!q) return 0
  if (!text) return -1

  const lower = text.toLowerCase()
  const tokens = q.split(/\s+/).filter(Boolean)
  if (tokens.length <= 1) {
    return scoreSingleToken(text, lower, q, opts)
  }

  const fullScore = scoreSingleToken(text, lower, q, opts)
  let tokenSum = 0
  let andOk = true
  for (const tok of tokens) {
    const s = scoreSingleToken(text, lower, tok, opts)
    if (s < 0) {
      andOk = false
      break
    }
    tokenSum += s
  }
  const andScore = andOk ? tokenSum / tokens.length + 0.5 : -1

  if (fullScore < 0) return andScore
  if (andScore < 0) return fullScore
  return Math.min(fullScore, andScore)
}

export function fuzzyMatchBestScore(
  candidates: ReadonlyArray<string | null | undefined>,
  query: string,
  opts?: FuzzyMatchOptions,
): number {
  let best = -1
  for (const candidate of candidates) {
    if (!candidate) continue
    const s = fuzzyMatchScore(candidate, query, opts)
    if (s >= 0 && (best < 0 || s < best)) {
      best = s
    }
  }
  return best
}

export function fuzzyMatches(
  text: string,
  query: string,
  opts?: FuzzyMatchOptions,
): boolean {
  return fuzzyMatchScore(text, query, opts) >= 0
}
