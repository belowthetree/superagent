import {
  AGENT_IMAGE_ALLOWED_MIME_TYPES,
  AGENT_IMAGE_MAX_BYTES,
  AGENT_IMAGE_MAX_COUNT_PER_MESSAGE,
  AGENT_IMAGE_MAX_TOTAL_BYTES,
  type AgentImageAttachmentInput,
  type AgentImageMimeType,
} from '@superagent/shared'

export interface ComposerPendingImage {
  id: string
  name: string
  mimeType: AgentImageMimeType
  dataBase64: string
  dataUrl: string
  sizeBytes: number
  width?: number
  height?: number
}

const ALLOWED_MIME_SET = new Set<string>(AGENT_IMAGE_ALLOWED_MIME_TYPES)

const EXT_TO_MIME: Record<string, AgentImageMimeType> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
}

const MIME_TO_EXT: Record<AgentImageMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

function makePendingImageId(): string {
  return `img-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 7)}`
}

export function inferImageMimeType(
  fileName: string,
  declaredMime?: string
): AgentImageMimeType | null {
  const normMime = (declaredMime ?? '').trim().toLowerCase()
  if (normMime === 'image/jpg') return 'image/jpeg'
  if (ALLOWED_MIME_SET.has(normMime)) return normMime as AgentImageMimeType
  const dotIdx = fileName.lastIndexOf('.')
  if (dotIdx >= 0) {
    const ext = fileName.slice(dotIdx + 1).trim().toLowerCase()
    const mapped = EXT_TO_MIME[ext]
    if (mapped) return mapped
  }
  return null
}

export function estimateBase64Bytes(base64: string): number {
  const clean = base64.replace(/\s+/g, '')
  if (!clean) return 0
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding)
}

export function formatImageByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export interface ImageFileLike {
  name: string
  type: string
  size: number
  lastModified?: number
  arrayBuffer: () => Promise<ArrayBuffer>
}

export interface ClipboardDataLike {
  items?: ArrayLike<{ kind: string; getAsFile: () => ImageFileLike | null }>
  files?: ArrayLike<ImageFileLike>
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

export function extractClipboardImageFiles<T extends ImageFileLike = ImageFileLike>(
  data: {
    items?: ArrayLike<{ kind: string; getAsFile: () => T | null }>
    files?: ArrayLike<T>
  } | null | undefined
): T[] {
  if (!data) return []
  const files: T[] = []
  const seen = new Set<string>()
  const pushFile = (file: T | null | undefined) => {
    if (!file) return
    const mime = inferImageMimeType(file.name || '', file.type)
    if (!mime) return
    const sig = `${file.name}:${file.size}:${file.lastModified ?? 0}:${file.type}`
    if (seen.has(sig)) return
    seen.add(sig)
    files.push(file)
  }

  if (data.items && data.items.length > 0) {
    for (let i = 0; i < data.items.length; i += 1) {
      const item = data.items[i]
      if (item.kind === 'file') {
        pushFile(item.getAsFile())
      }
    }
  }
  if (files.length === 0 && data.files && data.files.length > 0) {
    for (let i = 0; i < data.files.length; i += 1) {
      pushFile(data.files[i])
    }
  }
  return files
}

export function attachmentInputToPending(
  input: AgentImageAttachmentInput
): ComposerPendingImage | null {
  const mimeType = inferImageMimeType(input.name, input.mimeType)
  if (!mimeType) return null
  const raw = input.dataBase64.trim()
  const commaIdx = raw.indexOf(',')
  const base64 =
    raw.startsWith('data:') && commaIdx >= 0 ? raw.slice(commaIdx + 1).trim() : raw
  if (!base64) return null
  const ext = MIME_TO_EXT[mimeType]
  const name = input.name?.trim() || `image.${ext}`
  return {
    id: input.id?.trim() || makePendingImageId(),
    name,
    mimeType,
    dataBase64: base64,
    dataUrl: `data:${mimeType};base64,${base64}`,
    sizeBytes: estimateBase64Bytes(base64),
    ...(input.width ? { width: input.width } : {}),
    ...(input.height ? { height: input.height } : {}),
  }
}

export async function readImageFileToPending(file: ImageFileLike): Promise<ComposerPendingImage> {
  const mimeType = inferImageMimeType(file.name || '', file.type)
  if (!mimeType) {
    throw new Error(`不支持的图片格式：${file.name || file.type || 'unknown'}`)
  }
  if (file.size > AGENT_IMAGE_MAX_BYTES) {
    throw new Error(
      `图片「${file.name || 'image'}」超过单张上限 ${formatImageByteSize(AGENT_IMAGE_MAX_BYTES)}`
    )
  }
  const ab = await file.arrayBuffer()
  if (ab.byteLength === 0) {
    throw new Error(`图片内容为空：${file.name || 'image'}`)
  }
  if (ab.byteLength > AGENT_IMAGE_MAX_BYTES) {
    throw new Error(
      `图片「${file.name || 'image'}」超过单张上限 ${formatImageByteSize(AGENT_IMAGE_MAX_BYTES)}`
    )
  }
  const base64 = arrayBufferToBase64(ab)
  const ext = MIME_TO_EXT[mimeType]
  const fallbackName = `pasted-${Date.now().toString(36)}.${ext}`
  return {
    id: makePendingImageId(),
    name: file.name?.trim() || fallbackName,
    mimeType,
    dataBase64: base64,
    dataUrl: `data:${mimeType};base64,${base64}`,
    sizeBytes: ab.byteLength,
  }
}

export function validateAndMergePendingImages(
  existing: readonly ComposerPendingImage[],
  incoming: readonly ComposerPendingImage[]
): {
  next: ComposerPendingImage[]
  addedCount: number
  error?: string
} {
  const next = [...existing]
  let totalBytes = next.reduce((sum, img) => sum + img.sizeBytes, 0)
  let addedCount = 0
  let error: string | undefined

  for (const item of incoming) {
    if (!ALLOWED_MIME_SET.has(item.mimeType)) {
      error = error ?? `不支持的图片格式：${item.name}`
      continue
    }
    if (next.length >= AGENT_IMAGE_MAX_COUNT_PER_MESSAGE) {
      error =
        error ?? `单条消息最多添加 ${AGENT_IMAGE_MAX_COUNT_PER_MESSAGE} 张图片`
      break
    }
    if (item.sizeBytes <= 0) {
      error = error ?? `图片内容为空：${item.name}`
      continue
    }
    if (item.sizeBytes > AGENT_IMAGE_MAX_BYTES) {
      error =
        error ??
        `图片「${item.name}」超过单张上限 ${formatImageByteSize(AGENT_IMAGE_MAX_BYTES)}`
      continue
    }
    if (totalBytes + item.sizeBytes > AGENT_IMAGE_MAX_TOTAL_BYTES) {
      error =
        error ??
        `图片总大小超过上限 ${formatImageByteSize(AGENT_IMAGE_MAX_TOTAL_BYTES)}`
      continue
    }
    next.push(item)
    totalBytes += item.sizeBytes
    addedCount += 1
  }

  return { next, addedCount, ...(error ? { error } : {}) }
}

export function pendingImagesToInputs(
  images: readonly ComposerPendingImage[]
): AgentImageAttachmentInput[] {
  return images.map((img) => ({
    kind: 'image' as const,
    id: img.id,
    name: img.name,
    mimeType: img.mimeType,
    dataBase64: img.dataBase64,
    ...(img.width ? { width: img.width } : {}),
    ...(img.height ? { height: img.height } : {}),
  }))
}
