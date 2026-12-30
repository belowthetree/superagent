import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const mobileAppDir = path.join(repoRoot, 'packages', 'mobile-app')
const androidDir = path.join(mobileAppDir, 'android')

export const ALLOWED_JAVA_MAJORS = new Set([21])

/**
 * Deterministic single-source-of-truth Android `versionCode` matching `android/app/build.gradle`.
 * Formula: major * 1_000_000 + minor * 1_000 + patch
 */
export function computeVersionCode(rawVersion) {
  const cleaned = String(rawVersion ?? '').trim().replace(/^v/i, '').split('-')[0].split('+')[0]
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(cleaned)
  if (!match) {
    throw new Error(`Invalid SemVer version: "${rawVersion}"`)
  }
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (minor >= 1000 || patch >= 1000) {
    throw new Error(`Version segments out of range for Android versionCode: "${rawVersion}"`)
  }
  return major * 1_000_000 + minor * 1_000 + patch
}

export function parseJavaMajorVersion(versionOutput) {
  const text = String(versionOutput ?? '')
  const quoted = /version\s+"([^"]+)"/i.exec(text)
  const raw = quoted ? quoted[1] : text.trim()
  const parts = raw.split(/[._-]/).filter(Boolean)
  if (parts.length === 0) return null
  const first = Number(parts[0])
  if (!Number.isFinite(first)) return null
  if (first === 1 && parts.length > 1) {
    const legacy = Number(parts[1])
    return Number.isFinite(legacy) ? legacy : null
  }
  return first
}

export function validateJavaVersion(versionOutput, javaHomeLabel = 'JAVA_HOME') {
  const major = parseJavaMajorVersion(versionOutput)
  if (major !== null && ALLOWED_JAVA_MAJORS.has(major)) {
    return { ok: true, major }
  }
  const detected = major === null ? 'unknown' : `JDK ${major}`
  return {
    ok: false,
    major,
    message: [
      `[build-apk] Unsupported Java version (${detected}) from ${javaHomeLabel}.`,
      '[build-apk] @capacitor/android@7 + AGP 8.7 + Kotlin 2.0 requires JDK 21 LTS.',
      '[build-apk] Fix: install Temurin JDK 21, then set ANDROID_JAVA_HOME (without changing your global JAVA_HOME):',
      process.platform === 'win32'
        ? [
            '  PowerShell: $env:ANDROID_JAVA_HOME = "C:\\Program Files\\Eclipse Adoptium\\jdk-21.0.x-hotspot"; pnpm build:apk:arm64',
            '  CMD / BAT : build-apk.bat --java "C:\\Program Files\\Eclipse Adoptium\\jdk-21.0.x-hotspot"',
          ].join('\n')
        : '  ANDROID_JAVA_HOME=/path/to/jdk-21 pnpm build:apk:arm64',
    ].join('\n'),
  }
}

export function parseBuildTarget(argv) {
  const raw = (argv[2] ?? 'arm64').trim().toLowerCase()
  const isDebugFlag = argv.includes('--debug')
  if (raw === 'debug') {
    return { target: 'debug', variant: 'debug', abi: 'arm64-v8a', outName: 'superagent-mobile-debug.apk' }
  }
  if (raw === 'arm64') {
    return {
      target: 'arm64',
      variant: isDebugFlag ? 'debug' : 'release',
      abi: 'arm64-v8a',
      outName: isDebugFlag ? 'superagent-mobile-arm64-debug.apk' : 'superagent-mobile-arm64.apk',
    }
  }
  if (raw === 'universal') {
    return {
      target: 'universal',
      variant: isDebugFlag ? 'debug' : 'release',
      abi: '',
      outName: isDebugFlag ? 'superagent-mobile-universal-debug.apk' : 'superagent-mobile-universal.apk',
    }
  }
  throw new Error(`Unknown APK target "${raw}". Expected: arm64 | universal | debug`)
}

function unescapePropertiesValue(raw) {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]
      if (next === '\\' || next === ':' || next === '=' || next === ' ' || next === ',') {
        out += next
        i += 1
        continue
      }
      if (next === 'u' && i + 5 < raw.length) {
        const hex = raw.slice(i + 2, i + 6)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16))
          i += 5
          continue
        }
      }
    }
    out += ch
  }
  return out
}

function splitUnescapedComma(raw) {
  const parts = []
  let current = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === '\\' && i + 1 < raw.length) {
      current += ch + raw[i + 1]
      i += 1
      continue
    }
    if (ch === ',') {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

/**
 * Extract JDK installation paths configured in Gradle `gradle.properties`
 * (`org.gradle.java.home` and `org.gradle.java.installations.paths`).
 */
export function parseGradleJavaInstallationPaths(propertiesContent) {
  const text = String(propertiesContent ?? '').replace(/\r\n/g, '\n')
  const logicalLines = []
  let buffer = ''
  for (const rawLine of text.split('\n')) {
    const trimmedStart = buffer ? rawLine.trimStart() : rawLine.trim()
    if (!buffer && (!trimmedStart || trimmedStart.startsWith('#') || trimmedStart.startsWith('!'))) {
      continue
    }
    let trailingBackslashes = 0
    for (let i = trimmedStart.length - 1; i >= 0 && trimmedStart[i] === '\\'; i -= 1) {
      trailingBackslashes += 1
    }
    if (trailingBackslashes % 2 === 1) {
      buffer += trimmedStart.slice(0, -1)
    } else {
      buffer += trimmedStart
      logicalLines.push(buffer)
      buffer = ''
    }
  }
  if (buffer) logicalLines.push(buffer)

  const results = []
  for (const line of logicalLines) {
    const match = /^(org\.gradle\.java\.(?:installations\.paths|home))\s*[=:]\s*(.*)$/.exec(line)
    if (!match) continue
    const key = match[1]
    const rawVal = match[2].trim()
    if (!rawVal) continue
    if (key === 'org.gradle.java.home') {
      const resolved = unescapePropertiesValue(rawVal).trim()
      if (resolved) results.push(resolved)
    } else {
      for (const token of splitUnescapedComma(rawVal)) {
        const resolved = unescapePropertiesValue(token).trim()
        if (resolved) results.push(resolved)
      }
    }
  }
  return results
}

function queryWindowsAndroidStudioJbrPaths() {
  if (process.platform !== 'win32') return []
  const found = []
  for (const hive of ['HKCU\\SOFTWARE\\Android Studio', 'HKLM\\SOFTWARE\\Android Studio']) {
    try {
      const res = spawnSync('reg.exe', ['query', hive, '/v', 'Path'], {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
      })
      if (res.status !== 0 || !res.stdout) continue
      const match = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/im.exec(res.stdout)
      if (match?.[1]) {
        const studioDir = match[1].trim()
        if (studioDir) found.push(path.join(studioDir, 'jbr'))
      }
    } catch {
      // ignore unavailable reg.exe or permission issues
    }
  }
  return found
}

export function probeJdkCandidates(env = process.env, options = {}) {
  const isWin = (options.platform ?? process.platform) === 'win32'
  const javaBin = isWin ? 'java.exe' : 'java'
  const candidates = []
  const seenHomes = new Set()

  const normalizeKey = (dir) => {
    const resolved = path.resolve(dir)
    return isWin ? resolved.toLowerCase() : resolved
  }

  const pushCandidate = (label, home, requireJavaBin = true) => {
    if (!home) return
    const trimmed = String(home).trim()
    if (!trimmed) return
    if (requireJavaBin && !fs.existsSync(path.join(trimmed, 'bin', javaBin))) return
    const key = normalizeKey(trimmed)
    if (seenHomes.has(key)) return
    seenHomes.add(key)
    candidates.push({ label, home: trimmed })
  }

  if (env.ANDROID_JAVA_HOME) pushCandidate('ANDROID_JAVA_HOME', env.ANDROID_JAVA_HOME, false)
  if (env.JAVA_HOME) pushCandidate('JAVA_HOME', env.JAVA_HOME, false)

  const userHome = env.USERPROFILE || env.HOME || ''
  const localAppData = env.LOCALAPPDATA || (isWin && userHome ? path.join(userHome, 'AppData', 'Local') : '')
  const gradleHomes = [
    env.GRADLE_USER_HOME || '',
    userHome ? path.join(userHome, '.gradle') : '',
  ].filter(Boolean)

  const gradlePropFiles = [
    ...gradleHomes.map((gh) => path.join(gh, 'gradle.properties')),
    path.join(androidDir, 'gradle.properties'),
  ]
  for (const propFile of gradlePropFiles) {
    if (!fs.existsSync(propFile)) continue
    try {
      const content = fs.readFileSync(propFile, 'utf8')
      for (const jdkPath of parseGradleJavaInstallationPaths(content)) {
        pushCandidate(`gradle.properties (${jdkPath})`, jdkPath, true)
      }
    } catch {
      // ignore unreadable gradle.properties
    }
  }

  const includeSystemDirs = options.includeSystemDirs ?? true
  const includeRegistry =
    includeSystemDirs && (options.includeSystemRegistry ?? (env === process.env))
  const registryJbrRoots = isWin && includeRegistry ? queryWindowsAndroidStudioJbrPaths() : []

  const systemWinRoots = includeSystemDirs
    ? [
        'C:\\Program Files\\Android\\Android Studio\\jbr',
        localAppData ? path.join(localAppData, 'Programs', 'Android Studio', 'jbr') : '',
        ...registryJbrRoots,
        'C:\\Program Files\\Huawei\\DevEco Studio\\jbr',
        localAppData ? path.join(localAppData, 'Programs', 'Huawei', 'DevEco Studio', 'jbr') : '',
        'C:\\Program Files\\Eclipse Adoptium',
        localAppData ? path.join(localAppData, 'Programs', 'Eclipse Adoptium') : '',
        'C:\\Program Files\\Java',
        'C:\\Program Files\\Microsoft',
        'C:\\Program Files\\BellSoft',
        'C:\\Program Files\\Zulu',
        'C:\\Program Files\\Amazon Corretto',
        'C:\\Program Files\\JetBrains',
      ]
    : []

  const systemPosixRoots = includeSystemDirs
    ? [
        '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
        '/Applications/DevEco-Studio.app/Contents/jbr/Contents/Home',
        '/usr/lib/jvm',
        '/Library/Java/JavaVirtualMachines',
      ]
    : []

  const searchRoots = isWin
    ? [
        ...gradleHomes.map((gh) => path.join(gh, 'jdks')),
        ...systemWinRoots,
        userHome ? path.join(userHome, '.jdks') : '',
        userHome ? path.join(userHome, 'scoop', 'apps') : '',
      ]
    : [
        ...gradleHomes.map((gh) => path.join(gh, 'jdks')),
        ...systemPosixRoots,
        userHome ? path.join(userHome, '.jdks') : '',
        userHome ? path.join(userHome, 'Library/Java/JavaVirtualMachines') : '',
        userHome ? path.join(userHome, '.sdkman', 'candidates', 'java') : '',
      ]

  for (const root of searchRoots) {
    if (!root || !fs.existsSync(root)) continue
    if (fs.existsSync(path.join(root, 'bin', javaBin))) {
      pushCandidate(root, root, true)
      continue
    }
    try {
      for (const name of fs.readdirSync(root)) {
        const sub = path.join(root, name)
        const nestedLayouts = [
          sub,
          path.join(sub, 'current'),
          path.join(sub, 'jbr'),
          path.join(sub, 'Contents', 'Home'),
          path.join(sub, 'jbr', 'Contents', 'Home'),
        ]
        for (const candidateDir of nestedLayouts) {
          if (fs.existsSync(path.join(candidateDir, 'bin', javaBin))) {
            pushCandidate(candidateDir, candidateDir, true)
            break
          }
        }
      }
    } catch {
      // ignore unreadable directories
    }
  }
  return candidates
}

/**
 * AGP 8.7 `JdkImageTransform` (`core-for-system-modules.jar`) requires a full JDK
 * containing `java`, `javac`, and `jlink` (stripped IDE JBRs/JREs without `jlink` fail compilation).
 */
export function hasRequiredAndroidJdkTools(javaHome, platform = process.platform) {
  if (!javaHome) return false
  const ext = platform === 'win32' ? '.exe' : ''
  const binDir = path.join(javaHome, 'bin')
  return (
    fs.existsSync(path.join(binDir, `java${ext}`)) &&
    fs.existsSync(path.join(binDir, `javac${ext}`)) &&
    fs.existsSync(path.join(binDir, `jlink${ext}`))
  )
}

function formatMissingJdkToolsMessage(javaHomeLabel, major, platform = process.platform) {
  return [
    `[build-apk] ${javaHomeLabel} is JDK ${major}, but is missing required JDK tools (javac / jlink).`,
    '[build-apk] AGP 8.7 JdkImageTransform requires a full JDK 21 (e.g. Eclipse Temurin 21), not a stripped JRE/JBR.',
    '[build-apk] Fix: install Temurin JDK 21, then set ANDROID_JAVA_HOME (without changing your global JAVA_HOME):',
    platform === 'win32'
      ? [
          '  PowerShell: $env:ANDROID_JAVA_HOME = "C:\\Program Files\\Eclipse Adoptium\\jdk-21.0.x-hotspot"; pnpm build:apk:arm64',
          '  CMD / BAT : build-apk.bat --java "C:\\Program Files\\Eclipse Adoptium\\jdk-21.0.x-hotspot"',
        ].join('\n')
      : '  ANDROID_JAVA_HOME=/path/to/jdk-21 pnpm build:apk:arm64',
  ].join('\n')
}

export function inferJavaHomeFromPath(env = process.env, options = {}) {
  const isWin = (options.platform ?? process.platform) === 'win32'
  const delim = options.delimiter ?? (isWin ? ';' : ':')
  const javaBin = isWin ? 'java.exe' : 'java'
  const pathVal = getEnvCaseInsensitive(env, 'Path')
  if (!pathVal) return ''
  for (const rawEntry of pathVal.split(delim)) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/, '$1')
    if (!entry) continue
    const candidateExe = path.join(entry, javaBin)
    if (fs.existsSync(candidateExe)) {
      return path.dirname(path.resolve(entry))
    }
  }
  return ''
}

function readJavaVersion(javaHome) {
  const bin = javaHome
    ? path.join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
    : 'java'
  const res = spawnSync(bin, ['-version'], { encoding: 'utf8' })
  return `${res.stdout ?? ''}\n${res.stderr ?? ''}`
}

export function selectCompatibleJdk(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const readVersion = options.readVersion ?? readJavaVersion

  if (env.ANDROID_JAVA_HOME) {
    const label = `ANDROID_JAVA_HOME (${env.ANDROID_JAVA_HOME})`
    const output = readVersion(env.ANDROID_JAVA_HOME)
    const check = validateJavaVersion(output, label)
    if (!check.ok) {
      return { ok: false, message: check.message }
    }
    if (!hasRequiredAndroidJdkTools(env.ANDROID_JAVA_HOME, platform)) {
      return {
        ok: false,
        message: formatMissingJdkToolsMessage(label, check.major, platform),
      }
    }
    return { ok: true, home: env.ANDROID_JAVA_HOME, major: check.major }
  }

  const explicitJavaHome = env.JAVA_HOME || ''
  const pathJavaHome = explicitJavaHome ? '' : inferJavaHomeFromPath(env, { platform })
  const effectivePrimaryHome = explicitJavaHome || pathJavaHome
  const primaryLabel = explicitJavaHome
    ? `JAVA_HOME (${explicitJavaHome})`
    : pathJavaHome
      ? `PATH java (${pathJavaHome})`
      : 'PATH java'
  const primaryCheck = validateJavaVersion(readVersion(explicitJavaHome), primaryLabel)
  const primaryHasTools =
    Boolean(effectivePrimaryHome) && hasRequiredAndroidJdkTools(effectivePrimaryHome, platform)
  if (primaryCheck.ok && primaryHasTools) {
    return { ok: true, home: explicitJavaHome || effectivePrimaryHome, major: primaryCheck.major }
  }

  // Fallback probe: check Gradle toolchains and common JDK 21 installations (requiring full JDK with javac + jlink).
  const skipNorm = effectivePrimaryHome
    ? platform === 'win32'
      ? path.resolve(effectivePrimaryHome).toLowerCase()
      : path.resolve(effectivePrimaryHome)
    : ''
  for (const cand of probeJdkCandidates(env, {
    platform,
    includeSystemRegistry: options.includeSystemRegistry,
    includeSystemDirs: options.includeSystemDirs,
  })) {
    const candNorm =
      platform === 'win32' ? path.resolve(cand.home).toLowerCase() : path.resolve(cand.home)
    if (skipNorm && candNorm === skipNorm) continue
    if (!hasRequiredAndroidJdkTools(cand.home, platform)) continue
    const check = validateJavaVersion(readVersion(cand.home), cand.label)
    if (check.ok) {
      return { ok: true, home: cand.home, major: check.major, autoSelected: true }
    }
  }

  const failureMessage = primaryCheck.ok
    ? formatMissingJdkToolsMessage(primaryLabel, primaryCheck.major, platform)
    : primaryCheck.message
  return { ok: false, message: failureMessage }
}

function resolveValidJdk() {
  const result = selectCompatibleJdk()
  if (!result.ok) {
    console.error(result.message)
    process.exit(1)
  }
  if (result.autoSelected) {
    console.log(`[build-apk] Auto-selected compatible JDK ${result.major} from ${result.home}`)
  }
  return { home: result.home, major: result.major }
}

function getEnvCaseInsensitive(env, targetKey) {
  const lower = targetKey.toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower && env[key]) {
      return env[key]
    }
  }
  return ''
}

/**
 * Build a child-process environment pointing `JAVA_HOME` and `Path`/`PATH` to `jdkHome`
 * without clobbering mixed-case `Path` on Windows (`{ ...process.env }` loses `process.env`'s
 * case-insensitive proxy, so writing `env.PATH` when `env.Path` exists wipes out system `Path`).
 */
export function buildJdkChildEnv(baseEnv = process.env, jdkHome = '', options = {}) {
  const isWin = (options.platform ?? process.platform) === 'win32'
  const delim = options.delimiter ?? (isWin ? ';' : ':')
  const env = { ...baseEnv }
  if (!jdkHome) return env

  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'java_home' && key !== 'JAVA_HOME') {
      delete env[key]
    }
  }
  env.JAVA_HOME = jdkHome

  const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === 'path')
  const existingPath =
    pathKeys.map((k) => env[k]).find((v) => typeof v === 'string' && v.length > 0) ?? ''
  const targetPathKey = pathKeys[0] ?? (isWin ? 'Path' : 'PATH')
  for (const key of pathKeys) {
    if (key !== targetPathKey) delete env[key]
  }
  const jdkBin = isWin ? path.win32.join(jdkHome, 'bin') : path.posix.join(jdkHome, 'bin')
  env[targetPathKey] = existingPath ? `${jdkBin}${delim}${existingPath}` : jdkBin
  return env
}

function quoteWinCmdArg(arg) {
  const s = String(arg)
  if (!/[\s"&|<>^()]/.test(s)) return s
  return `"${s.replace(/"/g, '""')}"`
}

function run(cmd, args, cwd, env) {
  const isWin = process.platform === 'win32'
  let res
  if (isWin) {
    const comSpec =
      getEnvCaseInsensitive(env, 'ComSpec') ||
      getEnvCaseInsensitive(process.env, 'ComSpec') ||
      'cmd.exe'
    const cmdLine = [quoteWinCmdArg(cmd), ...args.map(quoteWinCmdArg)].join(' ')
    res = spawnSync(comSpec, ['/d', '/s', '/c', `"${cmdLine}"`], {
      cwd,
      env,
      stdio: 'inherit',
      windowsVerbatimArguments: true,
    })
  } else {
    res = spawnSync(cmd, args, { cwd, env, stdio: 'inherit' })
  }
  if (res.error) throw res.error
  if (res.status !== 0) process.exit(res.status ?? 1)
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex')
}

function main() {
  const spec = parseBuildTarget(process.argv)
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  const versionCode = computeVersionCode(rootPkg.version)
  console.log(`[build-apk] Target=${spec.target} variant=${spec.variant} version=${rootPkg.version} versionCode=${versionCode}`)

  const jdk = resolveValidJdk()
  const env = buildJdkChildEnv(process.env, jdk.home)

  const isWin = process.platform === 'win32'
  run('pnpm', ['--filter', '@superagent/mobile-app', 'build'], repoRoot, env)
  run('pnpm', ['--filter', '@superagent/mobile-app', 'exec', 'cap', 'sync', 'android'], repoRoot, env)

  const apkDir = path.join(androidDir, 'app', 'build', 'outputs', 'apk', spec.variant)
  if (fs.existsSync(apkDir)) {
    for (const entry of fs.readdirSync(apkDir)) {
      if (entry.toLowerCase().endsWith('.apk')) {
        fs.rmSync(path.join(apkDir, entry), { force: true })
      }
    }
  }

  const hasWrapperJar = fs.existsSync(path.join(androidDir, 'gradle', 'wrapper', 'gradle-wrapper.jar'))
  const gradleCmd = hasWrapperJar
    ? (isWin ? '.\\gradlew.bat' : './gradlew')
    : 'gradle'
  const taskName = spec.variant === 'debug' ? 'assembleDebug' : 'assembleRelease'
  const gradleArgs = [taskName, '--no-daemon', '--max-workers=2', '-Dorg.gradle.parallel=false']
  if (spec.abi) gradleArgs.push(`-PsuperagentAbi=${spec.abi}`)
  run(gradleCmd, gradleArgs, androidDir, env)

  const expectedName = spec.variant === 'debug' ? 'app-debug.apk' : 'app-release.apk'
  const found = path.join(apkDir, expectedName)
  if (!fs.existsSync(found)) {
    throw new Error(`Expected signed APK artifact not found: ${found}`)
  }

  const dest = path.join(repoRoot, 'artifacts', spec.outName)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(found, dest)
  const digest = sha256File(dest)
  console.log(`[build-apk] Built: ${dest}`)
  console.log(`[build-apk] SHA256: ${digest}`)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main()
}
