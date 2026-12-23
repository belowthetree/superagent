export interface SpotlightMathResult {
  expression: string
  result: string
}

const MATH_CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E,
}

const MATH_FUNCTIONS: Record<string, (x: number) => number> = {
  sqrt: Math.sqrt,
  abs: Math.abs,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  log: Math.log10,
  ln: Math.log,
}

type Token =
  | { kind: 'num'; value: number }
  | { kind: 'ident'; value: string }
  | { kind: 'op'; value: string }
  | { kind: 'lparen' }
  | { kind: 'rparen' }

function tokenize(input: string): Token[] | null {
  const tokens: Token[] = []
  let i = 0
  while (i < input.length) {
    const ch = input[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      let end = i
      let seenDot = false
      while (end < input.length) {
        const c = input[end]
        if (c >= '0' && c <= '9') {
          end++
        } else if (c === '.' && !seenDot) {
          seenDot = true
          end++
        } else {
          break
        }
      }
      const raw = input.slice(i, end)
      if (raw === '.') return null
      const value = Number(raw)
      if (!Number.isFinite(value)) return null
      tokens.push({ kind: 'num', value })
      i = end
      continue
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
      let end = i
      while (
        end < input.length &&
        ((input[end] >= 'a' && input[end] <= 'z') || (input[end] >= 'A' && input[end] <= 'Z'))
      ) {
        end++
      }
      tokens.push({ kind: 'ident', value: input.slice(i, end).toLowerCase() })
      i = end
      continue
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen' })
      i++
      continue
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen' })
      i++
      continue
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' || ch === '^') {
      tokens.push({ kind: 'op', value: ch })
      i++
      continue
    }
    return null
  }
  return tokens
}

function formatNumber(n: number): string {
  if (Math.abs(n) < 1e-12) return '0'
  const cleaned = Number(n.toPrecision(12))
  if (Object.is(cleaned, -0)) return '0'
  return String(cleaned)
}

/**
 * Pure safe recursive-descent math evaluator for Spotlight instant calculation.
 * Never uses eval or new Function.
 */
export function evaluateSpotlightMath(input: string): SpotlightMathResult | null {
  const normalized = input
    .trim()
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')

  if (!normalized || normalized.length > 120) return null

  const tokens = tokenize(normalized)
  if (!tokens || tokens.length === 0) return null

  // Require at least one operator or function call so plain numbers like "2026" don't trigger math mode
  const hasOpOrFn = tokens.some(
    (t) => t.kind === 'op' || (t.kind === 'ident' && Object.prototype.hasOwnProperty.call(MATH_FUNCTIONS, t.value))
  )
  if (!hasOpOrFn) return null

  let pos = 0

  const peek = (): Token | undefined => tokens[pos]
  const consume = (): Token => tokens[pos++]

  const parseExpression = (): number | null => {
    let left = parseTerm()
    if (left === null) return null
    while (true) {
      const tok = peek()
      if (tok?.kind === 'op' && (tok.value === '+' || tok.value === '-')) {
        consume()
        const right = parseTerm()
        if (right === null) return null
        left = tok.value === '+' ? left + right : left - right
      } else {
        break
      }
    }
    return left
  }

  const parseTerm = (): number | null => {
    let left = parsePower()
    if (left === null) return null
    while (true) {
      const tok = peek()
      if (tok?.kind === 'op' && (tok.value === '*' || tok.value === '/')) {
        consume()
        const right = parsePower()
        if (right === null) return null
        if (tok.value === '/') {
          if (right === 0) return null
          left = left / right
        } else {
          left = left * right
        }
      } else if (tok?.kind === 'op' && tok.value === '%') {
        // Distinguish binary modulo (`10 % 3`) from postfix percent (`15% * 200` or trailing `15%`)
        const next = tokens[pos + 1]
        const isBinaryMod =
          next !== undefined && (next.kind === 'num' || next.kind === 'ident' || next.kind === 'lparen')
        if (!isBinaryMod) break
        consume()
        const right = parsePower()
        if (right === null || right === 0) return null
        left = left % right
      } else {
        break
      }
    }
    return left
  }

  const parsePower = (): number | null => {
    const base = parseUnary()
    if (base === null) return null
    const tok = peek()
    if (tok?.kind === 'op' && tok.value === '^') {
      consume()
      const exp = parsePower()
      if (exp === null) return null
      return Math.pow(base, exp)
    }
    return base
  }

  const parseUnary = (): number | null => {
    const tok = peek()
    if (tok?.kind === 'op' && (tok.value === '+' || tok.value === '-')) {
      consume()
      const val = parseUnary()
      if (val === null) return null
      return tok.value === '-' ? -val : val
    }
    return parsePostfix()
  }

  const parsePostfix = (): number | null => {
    let val = parsePrimary()
    if (val === null) return null
    while (true) {
      const tok = peek()
      if (tok?.kind === 'op' && tok.value === '%') {
        const next = tokens[pos + 1]
        const isBinaryMod =
          next !== undefined && (next.kind === 'num' || next.kind === 'ident' || next.kind === 'lparen')
        if (isBinaryMod) break
        consume()
        val = val / 100
      } else {
        break
      }
    }
    return val
  }

  const parsePrimary = (): number | null => {
    const tok = peek()
    if (!tok) return null
    if (tok.kind === 'num') {
      consume()
      return tok.value
    }
    if (tok.kind === 'lparen') {
      consume()
      const val = parseExpression()
      if (val === null) return null
      const close = peek()
      if (close?.kind !== 'rparen') return null
      consume()
      return val
    }
    if (tok.kind === 'ident') {
      consume()
      if (Object.prototype.hasOwnProperty.call(MATH_CONSTANTS, tok.value)) {
        return MATH_CONSTANTS[tok.value]
      }
      if (Object.prototype.hasOwnProperty.call(MATH_FUNCTIONS, tok.value)) {
        const open = peek()
        if (open?.kind !== 'lparen') return null
        consume()
        const arg = parseExpression()
        if (arg === null) return null
        const close = peek()
        if (close?.kind !== 'rparen') return null
        consume()
        return MATH_FUNCTIONS[tok.value](arg)
      }
      return null
    }
    return null
  }

  const val = parseExpression()
  if (val === null || pos !== tokens.length || !Number.isFinite(val)) return null
  return {
    expression: normalized,
    result: formatNumber(val),
  }
}
