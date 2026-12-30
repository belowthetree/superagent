import React, { useEffect, useRef, useState } from 'react'
import jsQR from 'jsqr'
import { Camera, Loader2, QrCode, X } from 'lucide-react'
import { parsePairingUri } from '@superagent/remote-protocol'
import {
  isNativeBarcodeScannerAvailable,
  scanWithNativeBarcodeScanner,
} from '../lib/native-bridge'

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
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const rafRef = useRef<number | null>(null)

  const stopCamera = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop()
      streamRef.current = null
    }
    setCameraActive(false)
  }

  useEffect(() => {
    if (open) {
      setUri(initialUri)
      setError(null)
    } else {
      stopCamera()
    }
    return stopCamera
  }, [open, initialUri])

  const startJsQrCamera = async () => {
    setError(null)
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('当前环境不支持相机取景，请粘贴配对链接。')
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      })
      streamRef.current = stream
      setCameraActive(true)
      const video = videoRef.current
      if (video) {
        video.srcObject = stream
        await video.play()
      }
      const tick = () => {
        const v = videoRef.current
        const c = canvasRef.current
        if (!v || !c || v.readyState < 2) {
          rafRef.current = requestAnimationFrame(tick)
          return
        }
        c.width = v.videoWidth
        c.height = v.videoHeight
        const ctx = c.getContext('2d')
        if (ctx) {
          ctx.drawImage(v, 0, 0, c.width, c.height)
          const img = ctx.getImageData(0, 0, c.width, c.height)
          const hit = jsQR(img.data, img.width, img.height)
          if (hit?.data && hit.data.startsWith('superagent://pair#')) {
            setUri(hit.data)
            stopCamera()
            return
          }
        }
        rafRef.current = requestAnimationFrame(tick)
      }
      rafRef.current = requestAnimationFrame(tick)
    } catch (err) {
      setError(
        `无法打开相机（已自动降级为粘贴导入）：${err instanceof Error ? err.message : String(err)}`
      )
      stopCamera()
    }
  }

  const handleScanClick = async () => {
    setError(null)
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
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3 safe-top safe-bottom"
      style={{ background: 'var(--desk-scrim)' }}
    >
      <div className="m-card w-full max-w-[420px] p-4 flex flex-col gap-3">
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
            <video ref={videoRef} playsInline muted className="w-full h-full object-cover" />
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
          <div className="m-notice m-notice-danger text-[length:var(--desk-fs-sm)] px-2.5 py-1.5">
            {error}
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
