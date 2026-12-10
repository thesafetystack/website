// Inline dual-thumb year-interval control for Models, Techniques and Documents.
// Kept deliberately sparse: label, fixed-width range readout, dual-thumb slider, and (only while
// narrowed) an "All" reset link and an optional "+undated" checkbox. `.yr-extras` stays rendered
// (hidden via visibility on desktop) so narrowing never resizes or wraps the control mid-drag.

import type { PointerEvent } from 'react'
import { useRef } from 'react'
import type { YearBounds, YearRange } from './yearFilter'
import {
  clampYearRange,
  formatYearRange,
  fullYearRange,
  isYearFiltered,
  pickOverlapDrag,
  updateYearThumb,
  yearFromPointerX,
} from './yearFilter'

type CapturedDrag =
  | { mode: 'pivot'; year: number; pointerId: number }
  | { mode: 'thumb'; thumb: 'from' | 'to'; pointerId: number }

export function YearFilterControl({
  bounds,
  range,
  onChange,
}: {
  bounds: YearBounds | null
  range: YearRange | null
  onChange: (next: YearRange) => void
}) {
  const sliderRef = useRef<HTMLDivElement>(null)
  const startInputRef = useRef<HTMLInputElement>(null)
  const endInputRef = useRef<HTMLInputElement>(null)
  const dragRef = useRef<CapturedDrag | null>(null)

  if (!bounds || bounds.min >= bounds.max) return null
  const active = clampYearRange(range, bounds)
  const filtered = isYearFiltered(active, bounds)
  const span = bounds.max - bounds.min
  const pLeft = ((active.from - bounds.min) / span) * 100
  const pRight = ((active.to - bounds.min) / span) * 100

  const startThumbPointerDown = (e: PointerEvent<HTMLInputElement>) => {
    if (e.button !== 0 || !e.isPrimary) return
    const slider = sliderRef.current
    if (!slider) return
    const rect = slider.getBoundingClientRect()
    const picked = pickOverlapDrag(active, bounds, e.clientX, rect.left, rect.width)
    if (!picked) return
    e.preventDefault()
    if (picked.mode === 'thumb') {
      ;(picked.thumb === 'from' ? startInputRef.current : endInputRef.current)?.focus()
      dragRef.current = { mode: 'thumb', thumb: picked.thumb, pointerId: e.pointerId }
    } else {
      e.currentTarget.focus()
      dragRef.current = { mode: 'pivot', year: picked.year, pointerId: e.pointerId }
    }
    slider.setPointerCapture?.(e.pointerId)
  }

  const handleSliderPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    const rect = e.currentTarget.getBoundingClientRect()
    const y = yearFromPointerX(e.clientX, rect.left, rect.width, bounds)
    const next =
      drag.mode === 'pivot'
        ? updateYearThumb(active, bounds, 'to', y, drag.year)
        : updateYearThumb(active, bounds, drag.thumb, y)
    if (next.from !== active.from || next.to !== active.to || next.includeUndated !== active.includeUndated) {
      onChange(next)
    }
  }

  const endSliderDrag = (e: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    dragRef.current = null
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
  }

  return (
    <div
      className="yr-ctrl"
      data-year-filter=""
      data-year-from={active.from}
      data-year-to={active.to}
      data-year-filtered={filtered ? '1' : '0'}
    >
      <span className="lbl">Years</span>
      <span className="yr-val">{formatYearRange(active)}</span>
      <div
        ref={sliderRef}
        className="yr-slider"
        onPointerMove={handleSliderPointerMove}
        onPointerUp={endSliderDrag}
        onPointerCancel={endSliderDrag}
      >
        <div className="yr-rail" />
        <div className="yr-fill" style={{ left: `${pLeft}%`, width: `${Math.max(0, pRight - pLeft)}%` }} />
        <input
          ref={startInputRef}
          type="range"
          min={bounds.min}
          max={bounds.max}
          step={1}
          value={active.from}
          aria-label="Start year"
          style={{ zIndex: active.from === bounds.max ? 4 : 2 }}
          onPointerDown={startThumbPointerDown}
          onChange={(e) => onChange(updateYearThumb(active, bounds, 'from', Number(e.target.value)))}
        />
        <input
          ref={endInputRef}
          type="range"
          min={bounds.min}
          max={bounds.max}
          step={1}
          value={active.to}
          aria-label="End year"
          style={{ zIndex: 3 }}
          onPointerDown={startThumbPointerDown}
          onChange={(e) => onChange(updateYearThumb(active, bounds, 'to', Number(e.target.value)))}
        />
      </div>
      <span className={filtered ? 'yr-extras' : 'yr-extras is-hidden'} aria-hidden={!filtered}>
        <button
          type="button"
          className="yr-reset"
          disabled={!filtered}
          tabIndex={filtered ? undefined : -1}
          onClick={() => {
            onChange(fullYearRange(bounds))
            startInputRef.current?.focus()
          }}
        >
          All
        </button>
        {bounds.undated > 0 ? (
          <label
            className="tg yr-undated"
            title={`Include ${bounds.undated.toLocaleString()} documents with no publication date`}
          >
            <input
              type="checkbox"
              checked={active.includeUndated}
              disabled={!filtered}
              tabIndex={filtered ? undefined : -1}
              onChange={(e) => onChange({ ...active, includeUndated: e.target.checked })}
            />
            +undated
          </label>
        ) : null}
      </span>
    </div>
  )
}
