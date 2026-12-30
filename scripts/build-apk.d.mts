export declare const ALLOWED_JAVA_MAJORS: Set<number>
export declare function computeVersionCode(rawVersion: string): number
export declare function parseJavaMajorVersion(versionOutput: string): number | null
export declare function validateJavaVersion(
  versionOutput: string,
  javaHomeLabel?: string
): { ok: true; major: number } | { ok: false; major: number | null; message: string }
export declare function parseBuildTarget(argv: string[]): {
  target: 'arm64' | 'universal' | 'debug'
  variant: 'release' | 'debug'
  abi: string
  outName: string
}
export declare function buildJdkChildEnv(
  baseEnv?: NodeJS.ProcessEnv,
  jdkHome?: string,
  options?: { platform?: NodeJS.Platform; delimiter?: string }
): NodeJS.ProcessEnv
export declare function hasRequiredAndroidJdkTools(
  javaHome: string,
  platform?: NodeJS.Platform
): boolean
export declare function inferJavaHomeFromPath(
  env?: NodeJS.ProcessEnv,
  options?: { platform?: NodeJS.Platform; delimiter?: string }
): string
export declare function selectCompatibleJdk(options?: {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  includeSystemRegistry?: boolean
  includeSystemDirs?: boolean
  readVersion?: (javaHome: string) => string
}):
  | { ok: true; home: string; major: number; autoSelected?: boolean }
  | { ok: false; message: string }
export declare function parseGradleJavaInstallationPaths(propertiesContent: string): string[]
export declare function probeJdkCandidates(
  env?: NodeJS.ProcessEnv,
  options?: {
    platform?: NodeJS.Platform
    includeSystemRegistry?: boolean
    includeSystemDirs?: boolean
  }
): Array<{ label: string; home: string }>
