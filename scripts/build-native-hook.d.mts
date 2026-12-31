export declare const NO_NATIVE_COMPILER_WARNING: string

export type NativeToolchain =
  | {
      kind: 'gcc'
      gccPath: string
      windresPath: string | null
      env: NodeJS.ProcessEnv
    }
  | {
      kind: 'msvc'
      clPath: string
      rcPath: string | null
      env: NodeJS.ProcessEnv
      source: 'env' | 'vcvarsall'
      vcvarsPath?: string
      vcvarsArch?: string
    }
  | {
      kind: 'none'
    }

export interface ResolveNativeCompilerOptions {
  env?: NodeJS.ProcessEnv
  arch?: string
  gccPath?: string | null
  windresPath?: string | null
  clPath?: string | null
  rcPath?: string | null
  includeSystemVswhere?: boolean
  includeSystemDirs?: boolean
  vswherePaths?: string[]
  vsSearchRoots?: string[]
  verifyGcc?: (gccPath: string, env: NodeJS.ProcessEnv) => boolean
  verifyCl?: (clPath: string, env: NodeJS.ProcessEnv) => boolean
  loadVcvarsEnv?: (
    vcvarsPath: string,
    vcvarsArch: string,
    baseEnv: NodeJS.ProcessEnv
  ) => { clPath: string; rcPath: string | null; env: NodeJS.ProcessEnv } | null
}

export declare function resolveVcvarsArch(arch?: string): 'x64' | 'arm64' | 'x86'
export declare function findExecutableInEnvPath(
  exeName: string,
  env?: NodeJS.ProcessEnv,
  delimiter?: string
): string | null
export declare function discoverVcvarsallPaths(
  env?: NodeJS.ProcessEnv,
  options?: Pick<
    ResolveNativeCompilerOptions,
    'includeSystemVswhere' | 'includeSystemDirs' | 'vswherePaths' | 'vsSearchRoots'
  >
): string[]
export declare function parseCmdSetOutput(stdout: string): Record<string, string>
export declare function resolveNativeCompiler(
  options?: ResolveNativeCompilerOptions
): NativeToolchain
export declare function buildNativeBinaries(
  options?: ResolveNativeCompilerOptions & {
    platform?: NodeJS.Platform
    outDir?: string
    keyHookSrc?: string
    launcherSrc?: string
    shellContextSrc?: string
    trayBridgeSrc?: string
    appIconPath?: string | null
    toolchain?: NativeToolchain
  }
): Promise<{
  compiler: 'gcc' | 'msvc' | 'none' | 'skipped'
  builtKeyHook: boolean
  builtLauncher: boolean
  builtShellContext?: boolean
  builtTrayBridge?: boolean
}>
