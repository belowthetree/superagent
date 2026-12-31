import React, { useCallback, useEffect, useRef, useState } from 'react'
import jsQR from 'jsqr'
import { Camera, Loader2, QrCode, Settings, X } from 'lucide-react'
import { parsePairingUri } from '@superagent/remote-protocol'
import {
  isNativeBarcodeScannerAvailable,
  openAppSystemSettings,
  requestAppCameraPermission,
  scanWithNativeBarcodeScanner,
} from '../lib/native-bridge'

const SCAN_INTERVAL_MS = 150
const MAX_SCAN_DIMENSION = 640

export interface QrScannerModalProps {
  open: boolean
  initialUri?: string
  onClose: () => void
  onPair: (uri: string, deviceName: string) => Promise<void>
}

export const QrScannerModal: React.FC<QrScannerModalProps> = ({
  open,
  initialUri = '',
  onClose,
  onPair,
}) => {
  const [uri, setUri] = useState(initialUri)
  const [deviceName, setDeviceName] = useState('Android Phone')
  const [cameraActive, setCameraActive] = useState(false)
  const [permissionDenied, setPermissionDenied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const rafRef = useRef<number | null>(null)
  const lastScanTimeRef = useRef(0)
  const openRef = useRef(open)
  openRef.current = open

  const stopCamera = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    const video = videoRef.current
    if (video) {
      video.srcObject = null
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop()
      streamRef.current = null
    }
    setCameraActive(false)
  }, [])

  useEffect(() => {
    if (open) {
      setUri(initialUri)
      setError(null)
      setPermissionDenied(false)
    } else {
      stopCamera()
    }
    return stopCamera
  }, [open, initialUri, stopCamera])

  // Bind MediaStream AFTER `<video>` is mounted when `cameraActive` becomes true.
  useEffect(() => {
    if (!cameraActive) return
    const stream = streamRef.current
    const video = videoRef.current
    if (!stream || !video) return

    let cancelled = false
    const onLoadedMetadata = () => {
      if (cancelled) return
      void video.play().catch((err) => {
        if (cancelled) return
        setError(
          `相机预览启动失败（请改用粘贴链接）：${err instanceof Error ? err.message : String(err)}`
        )
        stopCamera()
      })
    }

    video.srcObject = stream
    if (video.readyState >= 1) {
      onLoadedMetadata()
    } else {
      video.addEventListener('loadedmetadata', onLoadedMetadata, { once: true })
    }

    const tick = (now: number) => {
      if (cancelled) return
      const v = videoRef.current
      const c = canvasRef.current
      if (!v || !c || v.readyState < 2 || v.videoWidth === 0 || v.videoHeight === 0) {
        rafRef.current = requestAnimationFrame(tick)
        return
      }
      if (now - lastScanTimeRef.current >= SCAN_INTERVAL_MS) {
        lastScanTimeRef.current = now
        const scale = Math.min(1, MAX_SCAN_DIMENSION / Math.max(v.videoWidth, v.videoHeight))
        const targetW = Math.max(1, Math.round(v.videoWidth * scale))
        const targetH = Math.max(1, Math.round(v.videoHeight * scale))
        if (c.width !== targetW) c.width = targetW
        if (c.height !== targetH) c.height = targetH
        const ctx = c.getContext('2d', { willReadFrequently: true })
        if (ctx) {
          ctx.drawImage(v, 0, 0, targetW, targetH)
          const img = ctx.getImageData(0, 0, targetW, targetH)
          const hit = jsQR(img.data, img.width, img.height)
          if (hit?.data && hit.data.startsWith('superagent://pair#')) {
            setUri(hit.data)
            stopCamera()
            return
          }
        }
      }
      rafRef.current = requestAnimationFrame(tick)
    }

    lastScanTimeRef.current = 0
    rafRef.current = requestAnimationFrame(tick)

    return () => {
      cancelled = true
      video.removeEventListener('loadedmetadata', onLoadedMetadata)
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }
  }, [cameraActive, stopCamera])

  const startJsQrCamera = async () => {
    setError(null)
    setPermissionDenied(false)

    const perm = await requestAppCameraPermission()
    if (!perm.granted) {
      setPermissionDenied(true)
      setError('未授予相机权限，请在系统设置中开启相机权限，或直接粘贴配对链接。')
      return
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      setError('当前环境不支持相机取景，请粘贴配对链接。')
      return
    }

    try {
      let stream: MediaStream
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        })
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: false,
        })
      }
      if (!openRef.current) {
        for (const track of stream.getTracks()) track.stop()
        return
      }
      streamRef.current = stream
      setCameraActive(true)
    } catch (err) {
      const name = err instanceof DOMException ? err.name : ''
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setPermissionDenied(true)
      }
      setError(
        `无法打开相机（已自动降级为粘贴导入）：${err instanceof Error ? err.message : String(err)}`
      )
      stopCamera()
    }
  }

  const handleScanClick = async () => {
    setError(null)
    setPermissionDenied(false)
    if (isNativeBarcodeScannerAvailable()) {
      const nativeValue = await scanWithNativeBarcodeScanner()
      if (nativeValue) {
        setUri(nativeValue)
        return
      }
    }
    // Automatically fallback to pure-JS jsQR camera scanner (zero GMS dependency).
    await startJsQrCamera()
  }

  const handleSubmit = async () => {
    const checked = parsePairingUri(uri)
    if (!checked.ok) {
      setError(checked.error)
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      await onPair(uri.trim(), deviceName.trim() || 'Android Phone')
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center safe-modal"
      style={{ background: 'var(--desk-scrim)' }}
    >
      <div className="m-card w-full max-w-[420px] max-h-full overflow-y-auto p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 font-semibold text-[length:var(--desk-fs-lg)]">
            <QrCode size={18} style={{ color: 'var(--desk-accent)' }} />
            <span>配对电脑主机</span>
          </div>
          <button type="button" onClick={onClose} className="m-btn p-1.5" aria-label="关闭">
            <X size={16} />
          </button>
        </div>

        <button
          type="button"
          onClick={() => void (cameraActive ? stopCamera() : handleScanClick())}
          className="m-btn"
        >
          <Camera size={15} />
          <span>{cameraActive ? '停止扫码' : '相机扫码（原生 / jsQR）'}</span>
        </button>

        {cameraActive && (
          <div
            className="relative rounded-xl overflow-hidden aspect-square max-h-[240px]"
            style={{ background: 'var(--desk-scrim)' }}
          >
            <video ref={videoRef} autoPlay playsInline muted className="w-full h-full object-cover" />
            <canvas ref={canvasRef} className="hidden" />
          </div>
        )}

        <label className="flex flex-col gap-1 text-[length:var(--desk-fs-sm)]">
          <span style={{ color: 'var(--desk-text-secondary)' }}>设备名称</span>
          <input
            type="text"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            className="m-field"
          />
        </label>

        <label className="flex flex-col gap-1 text-[length:var(--desk-fs-sm)]">
          <span style={{ color: 'var(--desk-text-secondary)' }}>
            配对链接（superagent://pair#...）
          </span>
          <textarea
            rows={3}
            value={uri}
            onChange={(e) => setUri(e.target.value)}
            placeholder="superagent://pair#v=1&hostId=..."
            className="m-field font-mono text-[length:var(--desk-fs-xs)] resize-none"
          />
        </label>

        {error && (
          <div className="m-notice m-notice-danger text-[length:var(--desk-fs-sm)] px-2.5 py-1.5 flex flex-col gap-2">
            <span>{error}</span>
            {permissionDenied && (
              <button
                type="button"
                onClick={() => void openAppSystemSettings()}
                className="m-btn self-start text-[length:var(--desk-fs-xs)]"
              >
                <Settings size={13} />
                <span>打开系统设置授予相机权限</span>
              </button>
            )}
          </div>
        )}

        <button
          type="button"
          disabled={submitting || !uri.trim()}
          onClick={() => void handleSubmit()}
          className="m-btn m-btn-primary"
        >
          {submitting && <Loader2 size={14} className="animate-spin" />}
          <span>连接并配对</span>
        </button>
      </div>
    </div>
  )
}
