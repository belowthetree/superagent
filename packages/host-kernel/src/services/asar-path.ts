import fs from 'node:fs'

const ASAR_SEGMENT_RE = /([\\/])app\.asar([\\/])/i

export function rewriteAsarToUnpackedPath(targetPath: string): string {
  return targetPath.replace(ASAR_SEGMENT_RE, '$1app.asar.unpacked$2')
}

export function isInsideAsarArchivePath(targetPath: string): boolean {
  return ASAR_SEGMENT_RE.test(targetPath)
}

export function resolveUnpackedPath(
  targetPath: string,
  existsSyncFn: (filePath: string) => boolean = fs.existsSync
): string {
  const unpacked = rewriteAsarToUnpackedPath(targetPath)
  return unpacked !== targetPath && existsSyncFn(unpacked) ? unpacked : targetPath
}
