// Fixed-height row windowing. The docs list renders 6.2k rows against every keystroke of the
// search box; without windowing the filter feels fine and the paint does not. Deliberately not
// @tanstack/react-virtual — the list is uniform-height, so this is ~25 lines and one less
// dependency. Swap it out if a variable-height view arrives.

import { useCallback, useEffect, useRef, useState } from 'react'

export interface WindowRange {
  start: number
  end: number
}

export function useWindow(
  count: number,
  rowHeight: number,
  overscan = 8,
): { ref: React.RefObject<HTMLDivElement>; range: WindowRange; scrollToTop: () => void } {
  const ref = useRef<HTMLDivElement>(null)
  const [range, setRange] = useState<WindowRange>({ start: 0, end: 40 })

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () => {
      const start = Math.max(0, Math.floor(el.scrollTop / rowHeight) - overscan)
      const visible = Math.ceil(el.clientHeight / rowHeight) + overscan * 2
      setRange({ start, end: Math.min(count, start + visible) })
    }
    update()
    el.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    return () => {
      el.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [count, rowHeight, overscan])

  // Called when the filter set changes: staying at row 4,000 of a list that now has 12 rows shows
  // an empty viewport, which reads as "no results".
  const scrollToTop = useCallback(() => {
    if (ref.current) ref.current.scrollTop = 0
  }, [])

  return { ref, range, scrollToTop }
}
