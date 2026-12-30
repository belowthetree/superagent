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
export declare function probeJdkCandidates(
  env?: NodeJS.ProcessEnv
): Array<{ label: string; home: string }>
