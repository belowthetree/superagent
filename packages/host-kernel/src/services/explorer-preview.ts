import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'

export const EXPLORER_PREVIEW_CSP =
  "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'"

const ALLOWLISTED_PREVIEW_REQUEST_HEADERS = ['range', 'if-range'] as const

export interface ExplorerPreviewRegistry {
  registerFile: (filePath: string, mimeType: string) => string
  handleRequest: (
    request: Request,
    fetchFn: (url: string, init?: RequestInit) => Promise<Response>
  ) => Promise<Response>
  size: () => number
}

export function createExplorerPreviewRegistry(maxEntries = 64): ExplorerPreviewRegistry {
  const tokens = new Map<string, { filePath: string; mimeType: string }>()
  const tokenByPath = new Map<string, string>()

  function registerFile(filePath: string, mimeType: string): string {
    const existingToken = tokenByPath.get(filePath)
    if (existingToken && tokens.has(existingToken)) {
      tokens.delete(existingToken)
      tokens.set(existingToken, { filePath, mimeType })
      return `sa-preview://media/${existingToken}`
    }
    if (tokens.size >= maxEntries) {
      const oldest = tokens.keys().next().value
      if (oldest !== undefined) {
        const evicted = tokens.get(oldest)
        tokens.delete(oldest)
        if (evicted) tokenByPath.delete(evicted.filePath)
      }
    }
    const token = crypto.randomBytes(16).toString('hex')
    tokens.set(token, { filePath, mimeType })
    tokenByPath.set(filePath, token)
    return `sa-preview://media/${token}`
  }

  async function handleRequest(
    request: Request,
    fetchFn: (url: string, init?: RequestInit) => Promise<Response>
  ): Promise<Response> {
    try {
      const parsed = new URL(request.url)
      const token = parsed.pathname.replace(/^\/+/, '').split('/')[0] ?? ''
      const entry = token ? tokens.get(token) : undefined
      if (!entry) {
        return new Response('Not Found', {
          status: 404,
          headers: {
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'content-security-policy': EXPLORER_PREVIEW_CSP,
          },
        })
      }

      const forwardedHeaders = new Headers()
      for (const name of ALLOWLISTED_PREVIEW_REQUEST_HEADERS) {
        const value = request.headers.get(name)
        if (value) {
          forwardedHeaders.set(name, value)
        }
      }

      const upstream = await fetchFn(pathToFileURL(entry.filePath).toString(), {
        headers: forwardedHeaders,
      })
      const headers = new Headers(upstream.headers)
      if (entry.mimeType && !headers.get('content-type')) {
        headers.set('content-type', entry.mimeType)
      }
      headers.set('cache-control', 'no-store')
      headers.set('x-content-type-options', 'nosniff')
      headers.set('content-security-policy', EXPLORER_PREVIEW_CSP)
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers,
      })
    } catch {
      return new Response('Preview Unavailable', {
        status: 404,
        headers: {
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': EXPLORER_PREVIEW_CSP,
        },
      })
    }
  }

  return {
    registerFile,
    handleRequest,
    size: () => tokens.size,
  }
}
