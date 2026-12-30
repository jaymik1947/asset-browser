import { useEffect, useMemo, useRef, useState } from 'react'
import { useElementSize } from '../lib/hooks'
import type { TimelineSection } from '../lib/timeline'
import { Icon } from './Icon'

const TOP_PAD = 34
const BOTTOM_PAD = 20

interface Props {
  months: TimelineSection[]
  years: TimelineSection[]
  activeMonthKey: string | null
  onScrubMonth: (monthKey: string, dragging: boolean) => void
  onJumpYear: (yearKey: string) => void
}

interface YearHeaderLayout {
  yearKey: string
  year: number
  label: string
  firstIdx: number
  top: number
  hasSep: boolean
}

function monthShort(m: TimelineSection): string {
  return m.month > 0 ? `${m.month}月` : '未知'
}

function yearShort(m: TimelineSection): string {
  return m.year > 0 ? `${m.year}年` : '未知'
}

export function TimelineRail({
  months,
  years,
  activeMonthKey,
  onScrubMonth,
  onJumpYear,
}: Props) {
  const { ref: trackRef, size } = useElementSize<HTMLDivElement>()
  const headRef = useRef<HTMLDivElement | null>(null)
  const [dragging, setDragging] = useState(false)
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const [yearOpen, setYearOpen] = useState(false)
  const draggingRef = useRef(false)
  const lastSentIdxRef = useRef(-1)

  useEffect(() => {
    if (!yearOpen) return
    const onDown = (e: MouseEvent) => {
      if (headRef.current && !headRef.current.contains(e.target as Node)) {
        setYearOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setYearOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [yearOpen])

  const layout = useMemo(() => {
    const trackH = size.h || 320
    const yearHeaders: YearHeaderLayout[] = []
    const monthYearIdx: number[] = new Array(months.length)

    for (let i = 0; i < months.length; i++) {
      const m = months[i]
      const yKey = m.year > 0 ? String(m.year) : 'unknown'
      if (i === 0 || months[i - 1].year !== m.year) {
        yearHeaders.push({
          yearKey: yKey,
          year: m.year,
          label: m.year > 0 ? String(m.year) : '未知',
          firstIdx: i,
          top: 0,
          hasSep: yearHeaders.length > 0,
        })
      }
      monthYearIdx[i] = yearHeaders.length - 1
    }

    const numYears = yearHeaders.length
    const yearBreakPx =
      numYears <= 1
        ? 0
        : Math.min(34, Math.max(20, Math.floor((trackH * 0.34) / Math.max(1, numYears))))
    const yearLabelOffset = Math.min(22, Math.max(15, Math.round(yearBreakPx * 0.65) || 20))
    const monthSpanH = Math.max(
      1,
      trackH - TOP_PAD - BOTTOM_PAD - Math.max(0, numYears - 1) * yearBreakPx
    )

    const monthYs: number[] = new Array(months.length)
    for (let i = 0; i < months.length; i++) {
      const base =
        months.length <= 1 ? TOP_PAD : TOP_PAD + (i / (months.length - 1)) * monthSpanH
      monthYs[i] = base + monthYearIdx[i] * yearBreakPx
    }

    for (const h of yearHeaders) {
      h.top = Math.max(10, monthYs[h.firstIdx] - yearLabelOffset)
    }

    return { yearHeaders, monthYearIdx, monthYs }
  }, [months, size.h])

  if (months.length === 0) return null

  const foundIdx = activeMonthKey ? months.findIndex((m) => m.key === activeMonthKey) : 0
  const activeIdx = foundIdx >= 0 ? foundIdx : 0
  const displayIdx = dragging && hoverIdx !== null ? hoverIdx : activeIdx
  const displayMonth = months[displayIdx] ?? months[0]
  const activeYearKey = displayMonth.year > 0 ? String(displayMonth.year) : 'unknown'

  const { yearHeaders, monthYearIdx, monthYs } = layout
  const displayY = monthYs[displayIdx] ?? TOP_PAD
  const bubbleIdx = hoverIdx
  const bubbleMonth = bubbleIdx !== null ? months[bubbleIdx] : null

  const idxFromClientY = (clientY: number) => {
    const el = trackRef.current
    if (!el || months.length <= 1) return 0
    const rect = el.getBoundingClientRect()
    const localY = clientY - rect.top
    let best = 0
    let bestDist = Infinity
    for (let i = 0; i < monthYs.length; i++) {
      const d = Math.abs(monthYs[i] - localY)
      if (d < bestDist) {
        bestDist = d
        best = i
      }
    }
    return best
  }

  // 防碰撞筛选可见月份刻度：年份标签优先，月份避让上一个已显示文字、下一年标题和当前滑块
  const visibleLabels = new Set<number>()
  let lastLabelY = -Infinity
  for (let i = 0; i < months.length; i++) {
    const y = monthYs[i]
    const yIdx = monthYearIdx[i]
    const nextYearTop = yIdx + 1 < yearHeaders.length ? yearHeaders[yIdx + 1].top : Infinity
    const tooCloseToThumb = Math.abs(y - displayY) < 17
    const tooCloseToPrev = y - lastLabelY < 18
    const tooCloseToNextYear = nextYearTop - y < 18
    if (!tooCloseToThumb && !tooCloseToPrev && !tooCloseToNextYear) {
      visibleLabels.add(i)
      lastLabelY = y
    }
  }

  return (
    <aside className="tl-rail" aria-label="时间线快速跳转">
      <div className="tl-rail-head" ref={headRef}>
        <button
          className={`tl-rail-year${years.length > 1 ? ' clickable' : ''}${yearOpen ? ' open' : ''}`}
          onClick={() => {
            if (years.length > 1) setYearOpen((v) => !v)
          }}
          title={years.length > 1 ? '点击切换年份' : yearShort(displayMonth)}
          aria-expanded={years.length > 1 ? yearOpen : undefined}
        >
          <span>{yearShort(displayMonth)}</span>
          {years.length > 1 && <Icon name="chevron-down" size={11} className="tl-rail-caret" />}
        </button>

        {yearOpen && years.length > 1 && (
          <div className="tl-year-pop" role="menu" aria-label="跳转到年份">
            {years.map((y) => {
              const on = y.key === activeYearKey
              return (
                <button
                  key={y.key}
                  role="menuitem"
                  className={`tl-year-opt${on ? ' on' : ''}`}
                  onClick={() => {
                    setYearOpen(false)
                    onJumpYear(y.key)
                  }}
                >
                  <span>{y.label}</span>
                  <span className="tl-year-opt-n">{y.items.length}</span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      <div
        className={`tl-rail-track${dragging ? ' dragging' : ''}`}
        ref={trackRef}
        onPointerDown={(e) => {
          e.preventDefault()
          e.currentTarget.setPointerCapture(e.pointerId)
          draggingRef.current = true
          setDragging(true)
          const idx = idxFromClientY(e.clientY)
          setHoverIdx(idx)
          lastSentIdxRef.current = idx
          onScrubMonth(months[idx].key, true)
        }}
        onPointerMove={(e) => {
          const idx = idxFromClientY(e.clientY)
          setHoverIdx(idx)
          if (draggingRef.current && idx !== lastSentIdxRef.current) {
            lastSentIdxRef.current = idx
            onScrubMonth(months[idx].key, true)
          }
        }}
        onPointerUp={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId)
          }
          const wasDragging = draggingRef.current
          draggingRef.current = false
          setDragging(false)
          if (wasDragging) {
            const idx = idxFromClientY(e.clientY)
            onScrubMonth(months[idx].key, false)
          }
        }}
        onPointerCancel={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId)
          }
          const wasDragging = draggingRef.current
          draggingRef.current = false
          setDragging(false)
          if (wasDragging) {
            const idx = idxFromClientY(e.clientY)
            onScrubMonth(months[idx].key, false)
          }
        }}
        onPointerLeave={() => {
          if (!draggingRef.current) setHoverIdx(null)
        }}
      >
        <div className="tl-rail-line" />

        {yearHeaders.map((h) => (
          <div
            key={`yr-${h.yearKey}`}
            className={`tl-rail-yr${h.hasSep ? ' has-sep' : ''}${h.yearKey === activeYearKey ? ' active' : ''}`}
            style={{ top: h.top }}
          >
            {h.label}
          </div>
        ))}

        {months.map((m, i) => {
          const top = monthYs[i]
          const isYearStart = i > 0 && months[i].year !== months[i - 1].year
          const showLabel = visibleLabels.has(i)
          return (
            <div key={m.key}>
              <div
                className={`tl-rail-tick${isYearStart ? ' year-start' : ''}`}
                style={{ top }}
              />
              {showLabel && (
                <div className="tl-rail-label" style={{ top }}>
                  {monthShort(m)}
                </div>
              )}
            </div>
          )
        })}

        <div
          className={`tl-rail-thumb${dragging ? ' dragging' : ''}`}
          style={{ top: displayY }}
        >
          {monthShort(displayMonth)}
        </div>

        {bubbleMonth && bubbleIdx !== null && (
          <div className="tl-rail-bubble" style={{ top: monthYs[bubbleIdx] }}>
            <span className="tl-rail-bubble-label">{bubbleMonth.label}</span>
            <span className="tl-rail-bubble-n">{bubbleMonth.items.length} 项</span>
          </div>
        )}
      </div>
    </aside>
  )
}
