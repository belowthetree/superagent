import { SAFE_TIER2_HOST_BUILTINS } from '@superagent/shared'

const SAFE_HOST_BUILTINS_SET = new Set<string>(SAFE_TIER2_HOST_BUILTINS)

const FORBIDDEN_HOST_CJS_MODULES = new Set([
  'fs',
  'fs/promises',
  'child_process',
  'net',
  'dgram',
  'tls',
  'http',
  'https',
  'worker_threads',
  'vm',
  'inspector',
  'module',
  'electron',
  'koffi',
])

const FORBIDDEN_BUNDLE_JS_MODULES = new Set([
  ...FORBIDDEN_HOST_CJS_MODULES,
  'path',
  'os',
  'crypto',
  'zlib',
  'stream',
  'buffer',
  'events',
  'util',
  'url',
])

type TokenKind = 'ident' | 'string' | 'template' | 'number' | 'punct'

interface Token {
  kind: TokenKind
  value: string
  hasExpr?: boolean
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'yield',
  'await',
  'in',
  'instanceof',
  'of',
  'new',
  'else',
  'do',
])

const COND_KEYWORDS = new Set(['if', 'while', 'for', 'with'])

const NON_CALL_PREFIX_KEYWORDS = new Set(['function', 'class', 'var', 'let', 'const'])

function isIdentStart(ch: string): boolean {
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    ch === '$'
  )
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9')
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9'
}

function decodeEscape(ch: string): string {
  switch (ch) {
    case 'n':
      return '\n'
    case 'r':
      return '\r'
    case 't':
      return '\t'
    case '0':
      return '\0'
    default:
      return ch
  }
}

interface TokenizeResult {
  tokens: Token[]
  nested: Token[][]
}

function canStartRegex(prev: Token | undefined, parenIsCond: boolean): boolean {
  if (!prev) return true
  if (prev.kind === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prev.value)
  if (prev.kind === 'string' || prev.kind === 'template' || prev.kind === 'number') return false
  if (prev.value === ')') return parenIsCond
  if (prev.value === ']' || prev.value === '++' || prev.value === '--') return false
  return true
}

/**
 * 轻量级、零依赖的 JS/ESM 词法分析器：跳过注释与正则字面量，
 * 解码字符串/模板字面量，并递归分词 `${...}` 模板表达式。
 */
function tokenizeJs(source: string): TokenizeResult {
  const tokens: Token[] = []
  const nested: Token[][] = []
  const parenStack: boolean[] = []
  const len = source.length
  let i = 0
  let lastClosedParenWasCond = false

  while (i < len) {
    const ch = source[i]

    // 空白字符
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      i += 1
      continue
    }

    // 注释
    if (ch === '/' && source[i + 1] === '/') {
      i += 2
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i += 1
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1
      i += 2
      continue
    }

    // 正则字面量
    if (ch === '/') {
      const prev = tokens[tokens.length - 1]
      if (canStartRegex(prev, lastClosedParenWasCond)) {
        let j = i + 1
        let inClass = false
        let valid = false
        while (j < len) {
          const rch = source[j]
          if (rch === '\n' || rch === '\r') break
          if (rch === '\\') {
            j += 2
            continue
          }
          if (rch === '[') {
            inClass = true
          } else if (rch === ']') {
            inClass = false
          } else if (rch === '/' && !inClass) {
            j += 1
            while (j < len && isIdentPart(source[j])) j += 1
            valid = true
            break
          }
          j += 1
        }
        if (valid) {
          tokens.push({ kind: 'punct', value: 'regex' })
          lastClosedParenWasCond = false
          i = j
          continue
        }
      }
      tokens.push({ kind: 'punct', value: '/' })
      lastClosedParenWasCond = false
      i += 1
      continue
    }

    // 字符串字面量（按连续切片拼接，避免逐字符字符串拷贝）
    if (ch === "'" || ch === '"') {
      const quote = ch
      i += 1
      let val = ''
      let runStart = i
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < len) {
          if (i > runStart) val += source.slice(runStart, i)
          val += decodeEscape(source[i + 1])
          i += 2
          runStart = i
        } else {
          i += 1
        }
      }
      if (i > runStart) val += source.slice(runStart, i)
      if (i < len) i += 1
      tokens.push({ kind: 'string', value: val })
      lastClosedParenWasCond = false
      continue
    }

    // 模板字面量
    if (ch === '`') {
      i += 1
      let val = ''
      let hasExpr = false
      let runStart = i
      while (i < len && source[i] !== '`') {
        if (source[i] === '\\' && i + 1 < len) {
          if (i > runStart) val += source.slice(runStart, i)
          val += decodeEscape(source[i + 1])
          i += 2
          runStart = i
          continue
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          if (i > runStart) val += source.slice(runStart, i)
          hasExpr = true
          i += 2
          const exprStart = i
          let depth = 1
          while (i < len && depth > 0) {
            const ech = source[i]
            if (ech === "'" || ech === '"') {
              const q = ech
              i += 1
              while (i < len && source[i] !== q) {
                i += source[i] === '\\' ? 2 : 1
              }
              if (i < len) i += 1
              continue
            }
            if (ech === '`') {
              // 通过跟踪转义和结束反引号，简单跳过嵌套模板字面量
              i += 1
              while (i < len && source[i] !== '`') {
                if (source[i] === '\\') {
                  i += 2
                } else if (source[i] === '$' && source[i + 1] === '{') {
                  depth += 1
                  i += 2
                } else {
                  i += 1
                }
              }
              if (i < len) i += 1
              continue
            }
            if (ech === '/' && source[i + 1] === '/') {
              i += 2
              while (i < len && source[i] !== '\n' && source[i] !== '\r') i += 1
              continue
            }
            if (ech === '/' && source[i + 1] === '*') {
              i += 2
              while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1
              i += 2
              continue
            }
            if (ech === '{') depth += 1
            else if (ech === '}') depth -= 1
            if (depth > 0) i += 1
          }
          const exprSrc = source.slice(exprStart, i)
          if (i < len) i += 1 // 消耗 '}'
          runStart = i
          const sub = tokenizeJs(exprSrc)
          nested.push(sub.tokens, ...sub.nested)
          continue
        }
        i += 1
      }
      if (i > runStart) val += source.slice(runStart, i)
      if (i < len) i += 1
      tokens.push({ kind: 'template', value: val, hasExpr })
      lastClosedParenWasCond = false
      continue
    }

    // 标识符 / 关键字
    if (isIdentStart(ch)) {
      const start = i
      i += 1
      while (i < len && isIdentPart(source[i])) i += 1
      tokens.push({ kind: 'ident', value: source.slice(start, i) })
      lastClosedParenWasCond = false
      continue
    }

    // 数字
    if (isDigit(ch) || (ch === '.' && i + 1 < len && isDigit(source[i + 1]))) {
      const start = i
      i += 1
      while (i < len && (isIdentPart(source[i]) || source[i] === '.')) i += 1
      tokens.push({ kind: 'number', value: source.slice(start, i) })
      lastClosedParenWasCond = false
      continue
    }

    // 与正则/成员访问启发式判定相关的多字符标点
    const two = source.slice(i, i + 2)
    if (two === '?.') {
      if (!isDigit(source[i + 2] ?? '')) {
        tokens.push({ kind: 'punct', value: '?.' })
        lastClosedParenWasCond = false
        i += 2
        continue
      }
    }
    if (two === '++' || two === '--') {
      tokens.push({ kind: 'punct', value: two })
      lastClosedParenWasCond = false
      i += 2
      continue
    }

    // 单字符标点
    if (ch === '(') {
      const prev = tokens[tokens.length - 1]
      parenStack.push(Boolean(prev && prev.kind === 'ident' && COND_KEYWORDS.has(prev.value)))
      lastClosedParenWasCond = false
    } else if (ch === ')') {
      lastClosedParenWasCond = parenStack.pop() ?? false
    } else {
      lastClosedParenWasCond = false
    }
    tokens.push({ kind: 'punct', value: ch })
    i += 1
  }

  return { tokens, nested }
}

function isStaticStringToken(tok: Token | undefined): tok is Token & { value: string } {
  return Boolean(tok && (tok.kind === 'string' || (tok.kind === 'template' && !tok.hasExpr)))
}

function isPathLikeNodeAddonLiteral(value: string): boolean {
  return (value.includes('/') || value.includes('\\')) && /\.node(?:$|[?#])/i.test(value)
}

function isMemberAccessPrev(prev: Token | undefined): boolean {
  return Boolean(prev && prev.kind === 'punct' && (prev.value === '.' || prev.value === '?.'))
}

function isObjectKey(prev: Token | undefined, next: Token | undefined): boolean {
  if (!next || next.kind !== 'punct' || next.value !== ':') return false
  if (!prev) return false
  return prev.kind === 'punct' && (prev.value === '{' || prev.value === ',')
}

function findMatchingCloseParen(tokens: Token[], openIdx: number): number {
  let depth = 0
  for (let i = openIdx; i < tokens.length; i += 1) {
    if (tokens[i].kind === 'punct') {
      if (tokens[i].value === '(') depth += 1
      else if (tokens[i].value === ')') {
        depth -= 1
        if (depth === 0) return i
      }
    }
  }
  return -1
}

function checkCommonForbiddenConstructs(tokens: Token[], label: 'bundleJs' | 'hostCjs'): void {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (
      (tok.kind === 'string' || (tok.kind === 'template' && !tok.hasExpr)) &&
      isPathLikeNodeAddonLiteral(tok.value)
    ) {
      throw new Error(`.deskp v2 安全拦截：${label} 禁止引用 .node 原生模块路径 "${tok.value}"`)
    }
    if (tok.kind === 'ident' && tok.value === 'process') {
      const next = tokens[i + 1]
      const after = tokens[i + 2]
      if (next?.kind === 'punct' && next.value === '.' && after?.kind === 'ident' && after.value === 'dlopen') {
        throw new Error(`.deskp v2 安全拦截：${label} 禁止调用 process.dlopen`)
      }
      if (
        next?.kind === 'punct' &&
        next.value === '[' &&
        isStaticStringToken(after) &&
        after.value === 'dlopen' &&
        tokens[i + 3]?.kind === 'punct' &&
        tokens[i + 3]?.value === ']'
      ) {
        throw new Error(`.deskp v2 安全拦截：${label} 禁止调用 process.dlopen`)
      }
    }
  }
}

function validateBundleSpecifier(spec: string): void {
  if (/\.node(?:$|[?#])/i.test(spec)) {
    throw new Error(`.deskp v2 安全拦截：bundleJs 禁止引用 .node 原生模块 "${spec}"`)
  }
  if (spec.startsWith('plugin://shared-runtime/')) return
  if (spec.startsWith('./')) return
  if (spec.startsWith('../')) {
    throw new Error(`.deskp v2 安全拦截：bundleJs 禁止越界相对导入 "${spec}"`)
  }
  if (spec.startsWith('plugin://')) {
    throw new Error(`.deskp v2 安全拦截：bundleJs 仅允许引用 plugin://shared-runtime/*，禁止 "${spec}"`)
  }
  if (spec.startsWith('node:')) {
    throw new Error(`.deskp v2 安全拦截：bundleJs 禁止导入 Node 模块 "${spec}"`)
  }
  const basePkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
  if (FORBIDDEN_BUNDLE_JS_MODULES.has(spec) || FORBIDDEN_BUNDLE_JS_MODULES.has(basePkg)) {
    throw new Error(`.deskp v2 安全拦截：bundleJs 禁止导入宿主模块 "${spec}"`)
  }
  throw new Error(
    `.deskp v2 安全拦截：bundleJs 包含未预打包或未重写至 shared-runtime 的裸导入 "${spec}"`
  )
}

function validateHostSpecifier(spec: string): void {
  if (/\.node(?:$|[?#])/i.test(spec)) {
    throw new Error(`.deskp v2 安全拦截：hostCjs 禁止 require("${spec}")`)
  }
  const normalized = spec.startsWith('node:') ? spec.slice(5) : spec
  if (!SAFE_HOST_BUILTINS_SET.has(normalized)) {
    throw new Error(`.deskp v2 安全拦截：hostCjs 禁止 require("${spec}")`)
  }
}

function scanTokenStream(
  tokens: Token[],
  label: 'bundleJs' | 'hostCjs',
  validateSpecifier: (spec: string) => void
): void {
  checkCommonForbiddenConstructs(tokens, label)

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok.kind !== 'ident') continue
    const prev = tokens[i - 1]
    const next = tokens[i + 1]

    if (isMemberAccessPrev(prev) || isObjectKey(prev, next)) continue
    if (prev?.kind === 'ident' && NON_CALL_PREFIX_KEYWORDS.has(prev.value)) continue

    // 静态或动态 import
    if (tok.value === 'import') {
      if (!next) continue
      // import.meta
      if (next.kind === 'punct' && next.value === '.') continue
      // 动态 import(...)
      if (next.kind === 'punct' && next.value === '(') {
        const closeIdx = findMatchingCloseParen(tokens, i + 1)
        const argTok = tokens[i + 2]
        if (closeIdx === i + 3 && isStaticStringToken(argTok)) {
          validateSpecifier(argTok.value)
        } else {
          throw new Error(`.deskp v2 安全拦截：${label} 禁止动态 import(...)`)
        }
        i = closeIdx
        continue
      }
      // 副作用静态导入：import"spec"
      if (isStaticStringToken(next)) {
        validateSpecifier(next.value)
        i += 1
        continue
      }
      // import x from"spec", import{a}from"spec", import*as x from"spec", import x,{a}from"spec"
      let braceDepth = 0
      for (let j = i + 1; j < tokens.length; j += 1) {
        const t = tokens[j]
        if (t.kind === 'punct' && t.value === '{') braceDepth += 1
        else if (t.kind === 'punct' && t.value === '}') braceDepth = Math.max(0, braceDepth - 1)
        else if (braceDepth === 0 && t.kind === 'ident' && t.value === 'from') {
          const specTok = tokens[j + 1]
          if (isStaticStringToken(specTok)) {
            validateSpecifier(specTok.value)
          }
          i = j + 1
          break
        } else if (braceDepth === 0 && t.kind === 'punct' && t.value === ';') {
          break
        }
      }
      continue
    }

    // 重导出：export * from "spec" / export * as x from "spec" / export { ... } from "spec"
    if (tok.value === 'export') {
      if (!next || next.kind !== 'punct') continue
      if (next.value === '*') {
        let j = i + 2
        if (tokens[j]?.kind === 'ident' && tokens[j]?.value === 'as') j += 2
        if (tokens[j]?.kind === 'ident' && tokens[j]?.value === 'from' && isStaticStringToken(tokens[j + 1])) {
          validateSpecifier(tokens[j + 1].value)
          i = j + 1
        }
        continue
      }
      if (next.value === '{') {
        let depth = 0
        for (let j = i + 1; j < tokens.length; j += 1) {
          const t = tokens[j]
          if (t.kind === 'punct' && t.value === '{') depth += 1
          else if (t.kind === 'punct' && t.value === '}') {
            depth -= 1
            if (depth === 0) {
              if (tokens[j + 1]?.kind === 'ident' && tokens[j + 1]?.value === 'from' && isStaticStringToken(tokens[j + 2])) {
                validateSpecifier(tokens[j + 2].value)
                i = j + 2
              }
              break
            }
          }
        }
        continue
      }
    }

    // 裸 require(...) 调用
    if (tok.value === 'require' && next?.kind === 'punct' && next.value === '(') {
      const closeIdx = findMatchingCloseParen(tokens, i + 1)
      if (closeIdx < 0) continue
      // 忽略对象/类方法简写：`{ require(x) { ... } }`
      const afterClose = tokens[closeIdx + 1]
      if (
        prev?.kind === 'punct' &&
        (prev.value === '{' || prev.value === ',') &&
        afterClose?.kind === 'punct' &&
        afterClose.value === '{'
      ) {
        continue
      }
      const argTok = tokens[i + 2]
      if (closeIdx === i + 3 && isStaticStringToken(argTok)) {
        validateSpecifier(argTok.value)
      } else {
        throw new Error(`.deskp v2 安全拦截：${label} 禁止动态 require(...)`)
      }
      i = closeIdx
    }
  }
}

export function scanBundleJsSecurity(bundleJs: string): void {
  const { tokens, nested } = tokenizeJs(bundleJs)
  scanTokenStream(tokens, 'bundleJs', validateBundleSpecifier)
  for (const sub of nested) {
    scanTokenStream(sub, 'bundleJs', validateBundleSpecifier)
  }
}

export function scanHostCjsSecurity(hostCjs: string): void {
  const { tokens, nested } = tokenizeJs(hostCjs)
  scanTokenStream(tokens, 'hostCjs', validateHostSpecifier)
  for (const sub of nested) {
    scanTokenStream(sub, 'hostCjs', validateHostSpecifier)
  }
}
