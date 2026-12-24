import { useEffect, useState } from 'react'

/**
 * How long an overlay stays mounted after it starts closing.
 * Must stay >= the `--desk-duration-fast` exit animations in client-shell `styles.css`,
 * and the host keeps the overlay window visible for the same budget before hiding it.
 */
export const MOTION_EXIT_MS = 140

export interface PresenceState {
  /** Keep rendering the overlay while this is true. */
  mounted: boolean
  /** True during the exit animation (between `open` flipping to false and unmount). */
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
 * Delays unmount by `exitMs` so an overlay can play its exit animation.
 * The owner of this hook also needs `mounted` for side effects that must outlive
 * the close (e.g. keeping native Tier 2 views hidden until the overlay is gone).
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

/** Picks the matching entrance / exit class from client-shell `styles.css`. */
export function motionClass(exiting: boolean, kind: MotionKind): string {
  return exiting ? `desk-exit-${kind}` : `desk-enter-${kind}`
}
