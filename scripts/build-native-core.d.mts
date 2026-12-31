export const NO_RUST_TOOLCHAIN_WARNING: string

export function resolveRustTargetTriple(arch?: string): string
export function linkerEnvVarForTarget(targetTriple: string): string
export function filterMsysFromPath(rawPath: string, delimiter?: string): string
export function discoverMsvcLinkExe(
  env?: NodeJS.ProcessEnv,
  arch?: string,
  options?: { includeSystemVswhere?: boolean; vsSearchRoots?: string[] }
): string | null
export function buildNativeCore(options?: {
  platform?: NodeJS.Platform
  arch?: string
  env?: NodeJS.ProcessEnv
  manifestPath?: string
  outDir?: string
  strict?: boolean
}): Promise<
  | { skipped: true; reason: string; error?: unknown }
  | { skipped: false; outExe: string; outShim: string; targetTriple: string; linkExe: string | null }
>
