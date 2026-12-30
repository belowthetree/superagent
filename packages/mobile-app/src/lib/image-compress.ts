import {
  AGENT_IMAGE_ALLOWED_MIME_TYPES,
  type AgentImageAttachmentInput,
  type AgentImageMimeType,
} from '@superagent/shared'

export const MAX_IMAGE_LONG_EDGE = 2048
const DEFAULT_JPEG_QUALITY = 0.86

export interface ScaledDimensions {
  width: number
  height: number
  resized: boolean
}

export function computeScaledDimensions(
  width: number,
  height: number,
  maxEdge = MAX_IMAGE_LONG_EDGE
): ScaledDimensions {
  const w = Math.max(1, Math.round(width))
  const h = Math.max(1, Math.round(height))
  const limit = Math.max(64, Math.floor(maxEdge))
  const longEdge = Math.max(w, h)
  if (longEdge <= limit) {
    return { width: w, height: h, resized: false }
  }
  const scale = limit / longEdge
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
    resized: true,
  }
}

function normalizeMimeType(raw: string): AgentImageMimeType {
  if ((AGENT_IMAGE_ALLOWED_MIME_TYPES as readonly string[]).includes(raw)) {
    return raw as AgentImageMimeType
  }
  return 'image/jpeg'
}

function stripDataUrlPrefix(dataUrl: string): string {
  const idx = dataUrl.indexOf(',')
  return idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl
}

interface FileReaderLike {
  onload: (() => void) | null
  onerror: (() => void) | null
  result: unknown
  error: unknown
  readAsDataURL(blob: Blob): void
}

interface ImageElementLike {
  naturalWidth?: number
  naturalHeight?: number
  width: number
  height: number
  onload: (() => void) | null
  onerror: (() => void) | null
  src: string
}

interface CanvasLike {
  width: number
  height: number
  getContext(
    id: '2d'
  ): { drawImage: (img: ImageElementLike, x: number, y: number, w: number, h: number) => void } | null
  toDataURL(type: string, quality?: number): string
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  const FileReaderCtor = (globalThis as { FileReader?: new () => FileReaderLike }).FileReader
  if (!FileReaderCtor) {
    return Promise.reject(new Error('FileReader unavailable'))
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReaderCtor()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image file'))
    reader.readAsDataURL(blob)
  })
}

function loadImageElement(src: string): Promise<ImageElementLike> {
  const ImageCtor = (globalThis as { Image?: new () => ImageElementLike }).Image
  if (!ImageCtor) {
    return Promise.reject(new Error('Image constructor unavailable'))
  }
  return new Promise((resolve, reject) => {
    const img = new ImageCtor()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('无法解码图片文件'))
    img.src = src
  })
}

/**
 * Compresses/resizes an image on the client so its long edge is <= 2048px
 * before sending it over the Noise NK WebSocket tunnel.
 */
export async function compressImageFile(
  file: File,
  maxEdge = MAX_IMAGE_LONG_EDGE
): Promise<AgentImageAttachmentInput> {
  const origMime = normalizeMimeType(file.type)
  const rawDataUrl = await readBlobAsDataUrl(file)

  if (origMime === 'image/gif' && file.size <= 4 * 1024 * 1024) {
    return {
      kind: 'image',
      name: file.name || 'image.gif',
      mimeType: 'image/gif',
      dataBase64: stripDataUrlPrefix(rawDataUrl),
    }
  }

  const img = await loadImageElement(rawDataUrl)
  const scaled = computeScaledDimensions(
    img.naturalWidth || img.width,
    img.naturalHeight || img.height,
    maxEdge
  )

  const targetMime: AgentImageMimeType =
    !scaled.resized && file.size <= 1.5 * 1024 * 1024
      ? origMime
      : origMime === 'image/png' && file.size <= 1.5 * 1024 * 1024
        ? 'image/png'
        : 'image/jpeg'

  if (!scaled.resized && targetMime === origMime && file.size <= 1.5 * 1024 * 1024) {
    return {
      kind: 'image',
      name: file.name || 'image',
      mimeType: origMime,
      dataBase64: stripDataUrlPrefix(rawDataUrl),
      width: scaled.width,
      height: scaled.height,
    }
  }

  const doc = (globalThis as { document?: { createElement: (tag: string) => CanvasLike } }).document
  if (!doc) {
    return {
      kind: 'image',
      name: file.name || 'image',
      mimeType: origMime,
      dataBase64: stripDataUrlPrefix(rawDataUrl),
      width: scaled.width,
      height: scaled.height,
    }
  }

  const canvas = doc.createElement('canvas')
  canvas.width = scaled.width
  canvas.height = scaled.height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    return {
      kind: 'image',
      name: file.name || 'image',
      mimeType: origMime,
      dataBase64: stripDataUrlPrefix(rawDataUrl),
      width: scaled.width,
      height: scaled.height,
    }
  }
  ctx.drawImage(img, 0, 0, scaled.width, scaled.height)
  const quality = targetMime === 'image/png' ? undefined : DEFAULT_JPEG_QUALITY
  const outUrl = canvas.toDataURL(targetMime, quality)
  return {
    kind: 'image',
    name: file.name || (targetMime === 'image/jpeg' ? 'photo.jpg' : 'image'),
    mimeType: targetMime,
    dataBase64: stripDataUrlPrefix(outUrl),
    width: scaled.width,
    height: scaled.height,
  }
}
