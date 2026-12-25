import { useEffect, useState } from 'react'

/**
 * 浮层开始关闭后继续保持挂载的时长。
 * 必须不小于 client-shell `styles.css` 中 `--desk-duration-fast` 的退出动画时长，
 * 宿主也会在隐藏浮层窗口前按同样的时长保持可见。
 */
export const MOTION_EXIT_MS = 140

export interface PresenceState {
  /** 为 true 时保持浮层渲染。 */
  mounted: boolean
  /** 退出动画期间为 true（介于 `open` 变为 false 与卸载之间）。 */
  exiting: boolean
}

export type MotionKind = 'fade' | 'pop' | 'panel'

export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false
  )

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setReduced(mq.matches)
    onChange()
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  return reduced
}

/**
 * 将卸载延迟 `exitMs`，以便浮层完整播放退出动画。
 * 对于必须持续到关闭完成后的副作用（例如在浮层消失前保持原生 Tier 2 视图隐藏），
 * 调用方同样需要使用 `mounted`。
 */
export function usePresence(open: boolean, exitMs: number = MOTION_EXIT_MS): PresenceState {
  const reduced = usePrefersReducedMotion()
  const duration = reduced ? 0 : exitMs
  const [mounted, setMounted] = useState(open)
  const [exiting, setExiting] = useState(false)

  useEffect(() => {
    if (open) {
      setMounted(true)
      setExiting(false)
      return
    }
    if (!mounted) return
    if (duration <= 0) {
      setMounted(false)
      setExiting(false)
      return
    }
    setExiting(true)
    const timer = window.setTimeout(() => {
      setMounted(false)
      setExiting(false)
    }, duration)
    return () => window.clearTimeout(timer)
  }, [open, mounted, duration])

  return { mounted, exiting }
}

/** 从 client-shell `styles.css` 中选取对应的入场/退场动画类名。 */
export function motionClass(exiting: boolean, kind: MotionKind): string {
  return exiting ? `desk-exit-${kind}` : `desk-enter-${kind}`
}
