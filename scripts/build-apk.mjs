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
        ? '  $env:ANDROID_JAVA_HOME = "C:\\Program Files\\Eclipse Adoptium\\jdk-21.0.x-hotspot"; pnpm build:apk:arm64'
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

export function probeJdkCandidates(env = process.env) {
  const candidates = []
  if (env.ANDROID_JAVA_HOME) candidates.push({ label: 'ANDROID_JAVA_HOME', home: env.ANDROID_JAVA_HOME })
  if (env.JAVA_HOME) candidates.push({ label: 'JAVA_HOME', home: env.JAVA_HOME })

  const searchRoots =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Android\\Android Studio\\jbr',
          'C:\\Program Files\\Eclipse Adoptium',
          'C:\\Program Files\\Java',
          'C:\\Program Files\\Microsoft',
          path.join(env.USERPROFILE ?? '', '.jdks'),
          path.join(env.USERPROFILE ?? '', 'scoop', 'apps'),
        ]
      : [
          '/usr/lib/jvm',
          '/Library/Java/JavaVirtualMachines',
          path.join(env.HOME ?? '', '.jdks'),
          path.join(env.HOME ?? '', 'Library/Java/JavaVirtualMachines'),
        ]

  for (const root of searchRoots) {
    if (!root || !fs.existsSync(root)) continue
    if (fs.existsSync(path.join(root, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'))) {
      candidates.push({ label: root, home: root })
      continue
    }
    try {
      for (const name of fs.readdirSync(root)) {
        const sub = path.join(root, name)
        const directJava = path.join(sub, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
        const macHome = path.join(sub, 'Contents', 'Home')
        const macJava = path.join(macHome, 'bin', 'java')
        if (fs.existsSync(directJava)) candidates.push({ label: sub, home: sub })
        else if (fs.existsSync(macJava)) candidates.push({ label: macHome, home: macHome })
      }
    } catch {
      // ignore unreadable directories
    }
  }
  return candidates
}

function readJavaVersion(javaHome) {
  const bin = javaHome
    ? path.join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
    : 'java'
  const res = spawnSync(bin, ['-version'], { encoding: 'utf8' })
  return `${res.stdout ?? ''}\n${res.stderr ?? ''}`
}

function resolveValidJdk() {
  if (process.env.ANDROID_JAVA_HOME) {
    const output = readJavaVersion(process.env.ANDROID_JAVA_HOME)
    const check = validateJavaVersion(output, `ANDROID_JAVA_HOME (${process.env.ANDROID_JAVA_HOME})`)
    if (!check.ok) {
      console.error(check.message)
      process.exit(1)
    }
    return { home: process.env.ANDROID_JAVA_HOME, major: check.major }
  }

  const primaryHome = process.env.JAVA_HOME || ''
  const primaryCheck = validateJavaVersion(
    readJavaVersion(primaryHome),
    primaryHome ? `JAVA_HOME (${primaryHome})` : 'PATH java'
  )
  if (primaryCheck.ok) {
    return { home: primaryHome, major: primaryCheck.major }
  }

  // Fallback probe: check common JDK 17/21 installations (Android Studio JBR, Adoptium, etc.).
  for (const cand of probeJdkCandidates()) {
    if (cand.home === primaryHome) continue
    const check = validateJavaVersion(readJavaVersion(cand.home), cand.label)
    if (check.ok) {
      console.log(`[build-apk] Auto-selected compatible JDK ${check.major} from ${cand.home}`)
      return { home: cand.home, major: check.major }
    }
  }

  console.error(primaryCheck.message)
  process.exit(1)
}

function run(cmd, args, cwd, env) {
  const isWin = process.platform === 'win32'
  const res = spawnSync(cmd, args, { cwd, env, stdio: 'inherit', shell: isWin })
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
  const env = { ...process.env }
  if (jdk.home) {
    env.JAVA_HOME = jdk.home
    env.PATH = `${path.join(jdk.home, 'bin')}${path.delimiter}${env.PATH ?? ''}`
  }

  const isWin = process.platform === 'win32'
  const pnpmCmd = isWin ? 'pnpm.cmd' : 'pnpm'
  run(pnpmCmd, ['--filter', '@superagent/mobile-app', 'build'], repoRoot, env)
  run(pnpmCmd, ['--filter', '@superagent/mobile-app', 'exec', 'cap', 'sync', 'android'], repoRoot, env)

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
    : (isWin ? 'gradle.bat' : 'gradle')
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
