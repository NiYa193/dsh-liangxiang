/** Smooth changes within one case. A different case starts at its own count. */
import { useLayoutEffect, useReducer, useRef } from 'react'

const TWEEN_TAU_MS = 420

export function useTweenedCount(value: number, reducedMotion: boolean, scope: string): number {
  const displayed = useRef({ scope, value })
  const [, force] = useReducer((n: number) => n + 1, 0)

  useLayoutEffect(() => {
    if (reducedMotion || displayed.current.scope !== scope) {
      displayed.current = { scope, value }
      return
    }
    if (displayed.current.value === value) return
    let raf = 0
    let last = performance.now()
    const loop = (now: number): void => {
      const dt = Math.min(64, now - last)
      last = now
      const current = displayed.current.value
      const next = current + (value - current) * (1 - Math.exp(-dt / TWEEN_TAU_MS))
      displayed.current.value = Math.abs(next - value) < 0.4 ? value : next
      force()
      if (displayed.current.value !== value) raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [reducedMotion, scope, value])

  return reducedMotion || displayed.current.scope !== scope ? value : Math.round(displayed.current.value)
}
