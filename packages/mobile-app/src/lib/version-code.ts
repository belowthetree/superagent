/**
 * Computes a deterministic Android `versionCode` from a SemVer string.
 * Formula: major * 1_000_000 + minor * 1_000 + patch (prerelease/build metadata ignored).
 */
export function computeVersionCode(rawVersion: string): number {
  const cleaned = rawVersion.trim().replace(/^v/i, '').split('-')[0].split('+')[0]
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(cleaned)
  if (!match) {
    throw new Error(`Invalid SemVer version for Android versionCode: "${rawVersion}"`)
  }
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (
    !Number.isInteger(major) ||
    !Number.isInteger(minor) ||
    !Number.isInteger(patch) ||
    minor >= 1000 ||
    patch >= 1000
  ) {
    throw new Error(`Version segments out of range for Android versionCode: "${rawVersion}"`)
  }
  return major * 1_000_000 + minor * 1_000 + patch
}
