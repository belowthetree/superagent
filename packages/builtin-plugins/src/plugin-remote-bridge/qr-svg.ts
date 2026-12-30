import { encode } from 'uqr'

export interface QrSvgPathData {
  size: number
  pathD: string
}

/**
 * Generates a single SVG `<path d="..." />` representing all dark QR modules.
 * Uses pure JS `uqr` with zero Node.js or Canvas dependencies.
 */
export function buildQrSvgPath(text: string): QrSvgPathData {
  const result = encode(text, { ecc: 'M', border: 2 })
  const parts: string[] = []
  for (let y = 0; y < result.size; y += 1) {
    const row = result.data[y]
    if (!row) continue
    for (let x = 0; x < result.size; x += 1) {
      if (row[x]) {
        parts.push(`M${x},${y}h1v1h-1z`)
      }
    }
  }
  return {
    size: result.size,
    pathD: parts.join(''),
  }
}
