import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { groupOf, type Entry } from '../lib/types'
import { useElementSize } from '../lib/hooks'
import {
  monthKeyOf,
  type TimelineData,
  type TimelineSection,
  type ZoomAnchor,
} from '../lib/timeline'
import { playFlipAnimation, type FlipSnapshot } from '../lib/flip'
import { getCachedThumb, loadThumb, pruneThumbQueue, type Thumb } from '../lib/thumb'
import { Icon } from './Icon'
import { TimelineRail } from './TimelineRail'

const PAD = 14
const DIR_GAP = 8
const DIR_MIN_W = 180
const DIR_HEAD_H = 38
const DIR_ROW_H = 44
const DIR_CHIP_H = 36
const PRELOAD_ROWS = 4

type VRow =
  | { kind: 'dir-header'; key: string; top: number; height: number; count: number }
  | { kind: 'dir-row'; key: string; top: number; height: number; items: Entry[] }
  | { kind: 'section-header'; key: string; top: number; height: number; section: TimelineSection }
  | {
      kind: 'tile-row'
      key: string
      top: number
      height: number
      section: TimelineSection
      padCols: number
      items: Entry[]
    }

interface Props {
  mode: 'month' | 'year'
  timeline: TimelineData
  selectedId: string | null
  zoomAnchor: ZoomAnchor | null
  zoomTargetId?: string | null
  onAnchorConsumed: () => void
  scrollToKey: string | null
  onScrollConsumed: () => void
  onSelect: (e: Entry) => void
  onOpen: (e: Entry) => void
  onContextMenu: (e: Entry, x: number, y: number) => void
  onJumpSection: (section: TimelineSection) => void
}

const TimelineTile = memo(function TimelineTile({
  entry,
  size,
  compact,
  selected,
  zoomTarget,
  zone,
  onSelect,
  onOpen,
  onContextMenu,
}: {
  entry: Entry
  size: number
  compact: boolean
  selected: boolean
  zoomTarget: boolean
  zone: 'visible' | 'near'
  onSelect: (e: Entry) => void
  onOpen: (e: Entry) => void
  onContextMenu: (e: Entry, x: number, y: number) => void
}) {
  const [thumb, setThumb] = useState<Thumb | null>(() => getCachedThumb(entry.id) ?? null)
  const hadCachedRef = useRef(!!thumb)
  const [retry, setRetry] = useState(0)
  const requestedRef = useRef(!!thumb)
  const retryTimer = useRef(0)

  useEffect(() => {
    if (requestedRef.current) return
    let alive = true
    loadThumb(entry, zone === 'visible' ? 0 : 1).then((r) => {
      if (!alive) return
      if (r.status === 'none' && r.reason === 'cancelled') {
        // 请求被剪枝作废后稍后自动重试，防止滚停后停在骨架屏
        requestedRef.current = false
        window.clearTimeout(retryTimer.current)
        retryTimer.current = window.setTimeout(() => {
          if (alive) setRetry((x) => x + 1)
        }, 120)
        return
      }
      requestedRef.current = true
      setThumb(r)
    })
    return () => {
      alive = false
      window.clearTimeout(retryTimer.current)
    }
  }, [entry, zone, retry])

  const group = groupOf(entry.ext)

  return (
    <div
      className={`month-tile${compact ? ' compact' : ''}${selected ? ' selected' : ''}${zoomTarget ? ' zoom-target' : ''}`}
      data-entry-id={entry.id}
      style={{ width: size, height: size }}
      onMouseDown={() => onSelect(entry)}
      onDoubleClick={() => onOpen(entry)}
      onContextMenu={(e) => {
        e.preventDefault()
        onContextMenu(entry, e.clientX, e.clientY)
      }}
      title={entry.rel ? `${entry.name}\n${entry.rel}` : entry.name}
    >
      {thumb?.status === 'ok' ? (
        <>
          <img
            className={`month-tile-img${hadCachedRef.current ? ' instant' : ''}`}
            src={thumb.url}
            alt=""
            draggable={false}
            decoding="async"
          />
          <div className="month-tile-cap">
            <span>{entry.name}</span>
          </div>
        </>
      ) : thumb ? (
        <div className={`month-tile-fallback cell-badge g-${group}`}>
          <span className="cell-badge-ico">
            <Icon name="file" size={compact ? 18 : 24} />
          </span>
          <span className="cell-badge-ext">{entry.ext || 'file'}</span>
          <span className="month-tile-name">{entry.name}</span>
        </div>
      ) : (
        <div className="month-tile-skeleton" />
      )}
    </div>
  )
})

function findRowIndex(rows: VRow[], y: number): number {
  let lo = 0
  let hi = rows.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const r = rows[mid]
    if (r.top + r.height < y) lo = mid + 1
    else if (r.top > y) hi = mid - 1
    else return mid
  }
  return Math.max(0, Math.min(rows.length - 1, lo))
}

export function TimelineView({
  mode,
  timeline,
  selectedId,
  zoomAnchor,
  zoomTargetId,
  onAnchorConsumed,
  scrollToKey,
  onScrollConsumed,
  onSelect,
  onOpen,
  onContextMenu,
  onJumpSection,
}: Props) {
  const { ref, size } = useElementSize<HTMLDivElement>()
  const [scrollTop, setScrollTop] = useState(0)
  const [highlightKey, setHighlightKey] = useState<string | null>(null)
  const [pinnedMonthKey, setPinnedMonthKey] = useState<string | null>(null)
  const [sectionLead, setSectionLead] = useState<{ key: string; lead: number } | null>(null)
  const rafRef = useRef(0)
  const hlTimerRef = useRef(0)
  const lastScrubTopRef = useRef(-1)
  const recentAnchorRef = useRef<{ anchor: ZoomAnchor; at: number; appliedTop: number } | null>(null)
  const prevLayoutKeyRef = useRef('')
  const pendingFlipRef = useRef<{ flip: FlipSnapshot; targetTop: number; leadKey: string } | null>(null)

  const isYear = mode === 'year'
  const minTile = isYear ? 92 : 120
  const tileGap = isYear ? 4 : 6
  const sectionGap = isYear ? 14 : 10
  const headH = isYear ? 54 : 50
  const sections = isYear ? timeline.years : timeline.months

  const innerW = Math.max(240, (size.w || 960) - PAD * 2)
  const cols = useMemo(
    () => Math.max(2, Math.floor((innerW + tileGap) / (minTile + tileGap))),
    [innerW, minTile, tileGap]
  )
  const tileW = useMemo(
    () => Math.floor((innerW - tileGap * (cols - 1)) / cols),
    [innerW, cols, tileGap]
  )
  const dirCols = useMemo(
    () => Math.max(2, Math.floor((innerW + DIR_GAP) / (DIR_MIN_W + DIR_GAP))),
    [innerW]
  )

  const { rows, totalH, posMap, fileRowIndices, secMeta } = useMemo(() => {
    const out: VRow[] = []
    const pos = new Map<string, { vrowIdx: number; colIdx: number }>()
    const meta = new Map<
      string,
      { headerTop: number; items: Entry[]; curLead: number }
    >()
    const fRows: number[] = []
    let y = 6

    if (timeline.dirs.length > 0) {
      out.push({
        kind: 'dir-header',
        key: 'dir-header',
        top: y,
        height: DIR_HEAD_H,
        count: timeline.dirs.length,
      })
      y += DIR_HEAD_H
      for (let i = 0; i < timeline.dirs.length; i += dirCols) {
        const slice = timeline.dirs.slice(i, i + dirCols)
        const vrowIdx = out.length
        out.push({
          kind: 'dir-row',
          key: `dir-row-${i}`,
          top: y,
          height: DIR_ROW_H,
          items: slice,
        })
        for (let c = 0; c < slice.length; c++) {
          pos.set(slice[c].id, { vrowIdx, colIdx: c })
        }
        y += DIR_ROW_H
      }
      y += 4
    }

    const rowH = tileW + tileGap
    for (const section of sections) {
      const headerTop = y
      out.push({
        kind: 'section-header',
        key: `sh-${mode}-${section.key}`,
        top: headerTop,
        height: headH,
        section,
      })
      y += headH

      const lead =
        sectionLead && sectionLead.key === section.key
          ? Math.min(sectionLead.lead, Math.max(0, cols - 1))
          : 0
      meta.set(section.key, { headerTop, items: section.items, curLead: lead })

      const totalSlots = section.items.length + lead
      for (let slot = 0; slot < totalSlots; slot += cols) {
        const itemStart = Math.max(0, slot - lead)
        const itemEnd = Math.min(section.items.length, slot + cols - lead)
        const slice = section.items.slice(itemStart, itemEnd)
        const padCols = slot === 0 ? lead : 0
        const vrowIdx = out.length
        out.push({
          kind: 'tile-row',
          key: `tr-${mode}-${section.key}-${slot}`,
          top: y,
          height: rowH,
          section,
          padCols,
          items: slice,
        })
        fRows.push(vrowIdx)
        for (let c = 0; c < slice.length; c++) {
          pos.set(slice[c].id, { vrowIdx, colIdx: padCols + c })
        }
        y += rowH
      }
      y += sectionGap
    }

    return { rows: out, totalH: y + 18, posMap: pos, fileRowIndices: fRows, secMeta: meta }
  }, [timeline.dirs, sections, sectionLead, mode, cols, tileW, tileGap, sectionGap, headH, dirCols])

  const monthByKey = useMemo(() => {
    const map = new Map<string, TimelineSection>()
    for (const m of timeline.months) map.set(m.key, m)
    return map
  }, [timeline.months])

  const monthTopMap = useMemo(() => {
    const map = new Map<string, number>()
    if (mode === 'month') {
      for (const r of rows) {
        if (r.kind === 'section-header') map.set(r.section.key, r.top)
      }
      return map
    }
    // 年视图：每月定位到该月首项所在行（若为某年的首月则对齐年份标题）
    const yearHeaderTop = new Map<string, number>()
    const yearFirstItemId = new Map<string, string>()
    for (const r of rows) {
      if (r.kind === 'section-header') {
        yearHeaderTop.set(r.section.key, r.top)
        if (r.section.items[0]) yearFirstItemId.set(r.section.key, r.section.items[0].id)
      }
    }
    for (const m of timeline.months) {
      const first = m.items[0]
      if (!first) continue
      const yKey = m.year > 0 ? String(m.year) : 'unknown'
      if (yearFirstItemId.get(yKey) === first.id) {
        const top = yearHeaderTop.get(yKey)
        if (top != null) {
          map.set(m.key, top)
          continue
        }
      }
      const pos = posMap.get(first.id)
      if (pos) {
        map.set(m.key, Math.max(0, rows[pos.vrowIdx].top - 6))
      }
    }
    return map
  }, [mode, rows, posMap, timeline.months])

  const onScroll = () => {
    const cur = ref.current?.scrollTop ?? 0
    if (recentAnchorRef.current && Math.abs(cur - recentAnchorRef.current.appliedTop) > 4) {
      recentAnchorRef.current = null
    }
    if (lastScrubTopRef.current >= 0 && Math.abs(cur - lastScrubTopRef.current) > 4) {
      lastScrubTopRef.current = -1
      setPinnedMonthKey(null)
    }
    // 滚回被偏移分组的标题附近时自动收回偏移，防止分组首行出现空白占位
    if (!recentAnchorRef.current && sectionLead) {
      const m = secMeta.get(sectionLead.key)
      if (!m || cur <= m.headerTop + headH) {
        setSectionLead(null)
      }
    }
    if (rafRef.current) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0
      setScrollTop(ref.current?.scrollTop ?? 0)
    })
  }

  useEffect(() => {
    setPinnedMonthKey(null)
    setSectionLead(null)
    lastScrubTopRef.current = -1
  }, [mode, timeline])

  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      window.clearTimeout(hlTimerRef.current)
    }
  }, [])

  // 鼠标锚点缩放优先；其次才是标题跳转；并在 150ms 内防护滚动条显隐导致的列数重排漂移
  useLayoutEffect(() => {
    const layoutKey = `${mode}|${cols}|${tileW}`
    const layoutChanged = prevLayoutKeyRef.current !== '' && prevLayoutKeyRef.current !== layoutKey
    prevLayoutKeyRef.current = layoutKey

    if (size.w <= 0) return
    const el = ref.current
    if (!el) return

    const applyAnchor = (anchor: ZoomAnchor) => {
      const pos = posMap.get(anchor.entryId)
      if (!pos) return
      const r = rows[pos.vrowIdx]
      if (!r) return

      const rowH = tileW + tileGap
      let nextSectionLead: { key: string; lead: number } | null = null
      let targetTop = 0

      if (r.kind === 'tile-row') {
        const meta = secMeta.get(r.section.key)
        const idxInSec = meta ? meta.items.findIndex((x) => x.id === anchor.entryId) : -1
        if (meta && idxInSec >= 0) {
          let chosenLead = 0
          if (anchor.clientX != null && cols > 1) {
            const localX = Math.max(0, anchor.clientX - el.getBoundingClientRect().left - PAD)
            const targetCol = Math.max(
              0,
              Math.min(cols - 1, Math.floor((localX + tileGap / 2) / (tileW + tileGap)))
            )
            const candLead = (((targetCol - (idxInSec % cols)) % cols) + cols) % cols
            if (candLead > 0) {
              const candRowInSec = Math.floor((idxInSec + candLead) / cols)
              const candItemTop = meta.headerTop + headH + candRowInSec * rowH
              const curRows = Math.ceil((meta.items.length + meta.curLead) / cols)
              const candRows = Math.ceil((meta.items.length + candLead) / cols)
              const candTotalH = totalH + (candRows - curRows) * rowH
              const candMaxScroll = Math.max(0, candTotalH - el.clientHeight)
              const candTop = Math.max(
                0,
                Math.min(
                  candMaxScroll,
                  Math.round(candItemTop + anchor.ratioY * tileW - anchor.offsetY)
                )
              )
              // 仅当该分组的首行完全滚出视口上方时才做横向偏移
              if (candTop >= meta.headerTop + headH + rowH) {
                chosenLead = candLead
              }
            }
          }

          if (chosenLead > 0) nextSectionLead = { key: r.section.key, lead: chosenLead }
          const finalRowInSec = Math.floor((idxInSec + chosenLead) / cols)
          const itemTop = meta.headerTop + headH + finalRowInSec * rowH
          const curRows = Math.ceil((meta.items.length + meta.curLead) / cols)
          const finalRows = Math.ceil((meta.items.length + chosenLead) / cols)
          const nextTotalH = totalH + (finalRows - curRows) * rowH
          const maxScroll = Math.max(0, nextTotalH - el.clientHeight)
          targetTop = Math.max(
            0,
            Math.min(maxScroll, Math.round(itemTop + anchor.ratioY * tileW - anchor.offsetY))
          )
        } else {
          const maxScroll = Math.max(0, totalH - el.clientHeight)
          targetTop = Math.max(
            0,
            Math.min(maxScroll, Math.round(r.top + anchor.ratioY * tileW - anchor.offsetY))
          )
        }
      } else {
        const itemH = r.kind === 'dir-row' ? DIR_CHIP_H : tileW
        const maxScroll = Math.max(0, totalH - el.clientHeight)
        targetTop = Math.max(
          0,
          Math.min(maxScroll, Math.round(r.top + anchor.ratioY * itemH - anchor.offsetY))
        )
      }

      const leadKey = nextSectionLead ? `${nextSectionLead.key}:${nextSectionLead.lead}` : ''
      setSectionLead(nextSectionLead)
      el.scrollTop = targetTop
      setScrollTop(targetTop)
      recentAnchorRef.current = { anchor, at: performance.now(), appliedTop: targetTop }
      if (anchor.flip) {
        pendingFlipRef.current = { flip: anchor.flip, targetTop, leadKey }
      }
    }

    if (zoomAnchor) {
      setPinnedMonthKey(null)
      lastScrubTopRef.current = -1
      applyAnchor(zoomAnchor)
      onAnchorConsumed()
      return
    }

    if (scrollToKey) {
      recentAnchorRef.current = null
      setSectionLead(null)
      setPinnedMonthKey(null)
      lastScrubTopRef.current = -1
      let target: VRow | undefined
      if (scrollToKey.startsWith('year:')) {
        const yVal = scrollToKey.slice(5)
        target = rows.find(
          (r) =>
            r.kind === 'section-header' &&
            (yVal === 'unknown' ? r.section.year === 0 : String(r.section.year) === yVal)
        )
      } else {
        target = rows.find((r) => r.kind === 'section-header' && r.section.key === scrollToKey)
      }

      if (target && target.kind === 'section-header') {
        const maxScroll = Math.max(0, totalH - el.clientHeight)
        const targetTop = Math.max(0, Math.min(maxScroll, target.top))
        el.scrollTop = targetTop
        setScrollTop(targetTop)
        setHighlightKey(target.section.key)
        window.clearTimeout(hlTimerRef.current)
        hlTimerRef.current = window.setTimeout(() => setHighlightKey(null), 900)
      }
      onScrollConsumed()
      return
    }

    const recent = recentAnchorRef.current
    if (layoutChanged && recent && performance.now() - recent.at < 150) {
      applyAnchor(recent.anchor)
      return
    }

    setScrollTop(el.scrollTop)
  }, [zoomAnchor, scrollToKey, mode, cols, rows, posMap, secMeta, tileW, tileGap, headH, totalH, size.w, onAnchorConsumed, onScrollConsumed])

  const viewH = size.h || 800
  const firstVis = rows.length ? findRowIndex(rows, scrollTop) : 0
  const lastVis = rows.length ? findRowIndex(rows, scrollTop + viewH) : 0
  const startIdx = Math.max(0, firstVis - PRELOAD_ROWS)
  const endIdx = Math.min(rows.length - 1, lastVis + PRELOAD_ROWS)

  const visibleRows = useMemo(() => {
    if (!rows.length) return []
    return rows.slice(startIdx, endIdx + 1)
  }, [rows, startIdx, endIdx])

  // 视口变化立即剪枝：废弃的排队请求不占并发额度
  useEffect(() => {
    const keep = new Set<string>()
    for (const r of visibleRows) {
      if (r.kind === 'tile-row') {
        for (const e of r.items) keep.add(e.id)
      }
    }
    pruneThumbQueue(keep)
  }, [visibleRows])

  // 第 2 阶段：目标滚动位置、sectionLead 与虚拟行全部渲染完成后、首帧绘制前执行 FLIP 形变
  useLayoutEffect(() => {
    const pending = pendingFlipRef.current
    if (!pending || size.w <= 0) return
    const curLeadKey = sectionLead ? `${sectionLead.key}:${sectionLead.lead}` : ''
    if (pending.leadKey !== curLeadKey) return
    if (Math.abs(scrollTop - pending.targetTop) > 1) return
    const el = ref.current
    if (!el) return
    pendingFlipRef.current = null
    el.scrollTop = pending.targetTop
    playFlipAnimation(el, pending.flip)
  }, [scrollTop, sectionLead, mode, cols, tileW, visibleRows, size.w, ref])

  const activeHeader = useMemo(() => {
    if (!rows.length) return null
    for (let i = Math.min(firstVis, rows.length - 1); i >= 0; i--) {
      const r = rows[i]
      if (r.kind === 'section-header') return r
    }
    return null
  }, [rows, firstVis])

  const activeSection = activeHeader?.section ?? null
  const showSticky = !!activeHeader && scrollTop > activeHeader.top + 8
  const jumpLabel = isYear ? '按月查看' : '在全部中查看'

  const scrolledMonthKey = useMemo(() => {
    if (timeline.months.length === 0) return null
    if (mode === 'month') {
      return activeHeader?.section.key ?? timeline.months[0]?.key ?? null
    }
    for (let i = firstVis; i < rows.length; i++) {
      const r = rows[i]
      if (r.kind === 'tile-row' && r.items[0]) {
        return monthKeyOf(r.items[0].mtime)
      }
      if (r.kind === 'section-header' && r.section.items[0]) {
        return monthKeyOf(r.section.items[0].mtime)
      }
    }
    return timeline.months[0]?.key ?? null
  }, [mode, activeHeader, firstVis, rows, timeline.months])

  const activeMonthKey = pinnedMonthKey ?? scrolledMonthKey
  const scrolledMonthObj = scrolledMonthKey ? monthByKey.get(scrolledMonthKey) ?? null : null

  const handleScrubMonth = useCallback(
    (monthKey: string, dragging: boolean) => {
      recentAnchorRef.current = null
      setSectionLead(null)
      setPinnedMonthKey(monthKey)
      const rawTop = monthTopMap.get(monthKey)
      const el = ref.current
      if (rawTop != null && el) {
        const maxScroll = Math.max(0, totalH - el.clientHeight)
        const targetTop = Math.max(0, Math.min(maxScroll, Math.round(rawTop)))
        lastScrubTopRef.current = targetTop
        el.scrollTop = targetTop
        setScrollTop(targetTop)
      }
      if (!dragging && mode === 'month') {
        setHighlightKey(monthKey)
        window.clearTimeout(hlTimerRef.current)
        hlTimerRef.current = window.setTimeout(() => setHighlightKey(null), 900)
      }
    },
    [monthTopMap, totalH, mode, ref]
  )

  const handleJumpYear = useCallback(
    (yearKey: string) => {
      const target = timeline.months.find((m) =>
        yearKey === 'unknown' ? m.year === 0 : String(m.year) === yearKey
      )
      if (target) handleScrubMonth(target.key, false)
    },
    [timeline.months, handleScrubMonth]
  )

  // 方向键导航：左右沿 orderedFiles，上下按真实视觉行移动
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onKey = (ev: KeyboardEvent) => {
      if (document.activeElement instanceof HTMLInputElement) return
      const files = timeline.orderedFiles
      if (!files.length) return

      let target: Entry | undefined
      const idx = selectedId ? files.findIndex((x) => x.id === selectedId) : -1

      if (ev.key === 'ArrowRight') {
        ev.preventDefault()
        target = files[Math.min(files.length - 1, idx + 1)]
      } else if (ev.key === 'ArrowLeft') {
        ev.preventDefault()
        target = files[Math.max(0, idx < 0 ? 0 : idx - 1)]
      } else if (ev.key === 'Home') {
        ev.preventDefault()
        target = files[0]
      } else if (ev.key === 'End') {
        ev.preventDefault()
        target = files[files.length - 1]
      } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault()
        if (idx < 0) {
          target = files[0]
        } else {
          const pos = posMap.get(files[idx].id)
          if (!pos) return
          const fPos = fileRowIndices.indexOf(pos.vrowIdx)
          const nextFPos = ev.key === 'ArrowDown' ? fPos + 1 : fPos - 1
          if (nextFPos < 0 || nextFPos >= fileRowIndices.length) return
          const nextRow = rows[fileRowIndices[nextFPos]]
          if (nextRow && nextRow.kind === 'tile-row') {
            target = nextRow.items[Math.min(pos.colIdx, nextRow.items.length - 1)]
          }
        }
      } else {
        return
      }

      if (!target) return
      onSelect(target)
      const pos = posMap.get(target.id)
      if (pos) {
        const r = rows[pos.vrowIdx]
        if (r) {
          const topPad = showSticky ? 44 : 0
          const view = el.scrollTop
          const bottom = view + el.clientHeight
          if (r.top - topPad < view) el.scrollTop = Math.max(0, r.top - topPad)
          else if (r.top + r.height > bottom) el.scrollTop = r.top + r.height - el.clientHeight
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [timeline.orderedFiles, selectedId, posMap, fileRowIndices, rows, onSelect, showSticky])

  return (
    <div className="month-wrap">
      {timeline.months.length > 0 && (
        <TimelineRail
          months={timeline.months}
          years={timeline.years}
          activeMonthKey={activeMonthKey}
          onScrubMonth={handleScrubMonth}
          onJumpYear={handleJumpYear}
        />
      )}

      <div className="month-main">
        {showSticky && activeSection && (
          <div className="month-sticky">
            <button
              className="month-sticky-btn"
              onClick={() => onJumpSection(activeSection)}
              title={
                isYear
                  ? `切换到按月分类并定位到 ${activeSection.label}`
                  : `跳转到「全部」视图中的 ${activeSection.label}`
              }
            >
              <span className="month-sticky-title">
                {isYear &&
                scrolledMonthObj &&
                scrolledMonthObj.year === activeSection.year &&
                scrolledMonthObj.month > 0
                  ? `${activeSection.label} · ${scrolledMonthObj.month}月`
                  : activeSection.label}
              </span>
              <span className="month-count">
                {activeSection.items.length} 项
                {activeSection.subLabel ? ` · ${activeSection.subLabel}` : ''}
              </span>
              <span className="month-jump">
                {jumpLabel}
                <Icon name="chevron-right" size={13} />
              </span>
            </button>
          </div>
        )}

        <div className="month-scroll" ref={ref} onScroll={onScroll} data-zoom-scroll="1">
          <div className="month-sizer" style={{ height: totalH }}>
            {visibleRows.map((row, idxOffset) => {
              const absIdx = startIdx + idxOffset
              const zone: 'visible' | 'near' =
                absIdx >= firstVis && absIdx <= lastVis ? 'visible' : 'near'

              if (row.kind === 'dir-header') {
                return (
                  <div
                    key={row.key}
                    className="month-vrow tl-dir-head"
                    style={{ transform: `translateY(${row.top}px)`, height: row.height }}
                  >
                    <Icon name="folder" size={14} />
                    <span>文件夹</span>
                    <span className="month-count">{row.count}</span>
                  </div>
                )
              }

              if (row.kind === 'dir-row') {
                return (
                  <div
                    key={row.key}
                    className="month-vrow tl-dir-row"
                    style={{ transform: `translateY(${row.top}px)`, height: row.height }}
                  >
                    {row.items.map((dir) => (
                      <div
                        key={dir.id}
                        data-entry-id={dir.id}
                        className={`tl-dir-chip${dir.id === selectedId ? ' selected' : ''}`}
                        style={{ flex: `0 0 calc((100% - ${DIR_GAP * (dirCols - 1)}px) / ${dirCols})` }}
                        onMouseDown={() => onSelect(dir)}
                        onDoubleClick={() => onOpen(dir)}
                        onContextMenu={(e) => {
                          e.preventDefault()
                          onContextMenu(dir, e.clientX, e.clientY)
                        }}
                        title={dir.name}
                      >
                        <Icon name="folder" size={15} className="tl-dir-ico" />
                        <span className="ellipsis">{dir.name}</span>
                      </div>
                    ))}
                  </div>
                )
              }

              if (row.kind === 'section-header') {
                const hl = highlightKey === row.section.key
                return (
                  <div
                    key={row.key}
                    className={`month-vrow month-head${isYear ? ' is-year' : ''}${hl ? ' highlight' : ''}`}
                    style={{ transform: `translateY(${row.top}px)`, height: row.height }}
                  >
                    <button
                      className="month-head-btn"
                      data-section-key={row.section.key}
                      onClick={() => onJumpSection(row.section)}
                      title={
                        isYear
                          ? `切换到按月分类并定位到 ${row.section.label}`
                          : `跳转到「全部」视图并定位到 ${row.section.label}`
                      }
                    >
                      <span className="month-title">{row.section.label}</span>
                      <span className="month-count">
                        {row.section.items.length} 项
                        {row.section.subLabel ? ` · ${row.section.subLabel}` : ''}
                      </span>
                      <span className="month-jump">
                        {jumpLabel}
                        <Icon name="chevron-right" size={13} />
                      </span>
                    </button>
                  </div>
                )
              }

              return (
                <div
                  key={row.key}
                  className={`month-vrow month-row${isYear ? ' is-year' : ''}`}
                  style={{
                    transform: `translateY(${row.top}px)`,
                    height: row.height,
                    paddingLeft: PAD + row.padCols * (tileW + tileGap),
                  }}
                >
                  {row.items.map((entry) => (
                    <TimelineTile
                      key={entry.id}
                      entry={entry}
                      size={tileW}
                      compact={isYear}
                      selected={entry.id === selectedId}
                      zoomTarget={entry.id === zoomTargetId}
                      zone={zone}
                      onSelect={onSelect}
                      onOpen={onOpen}
                      onContextMenu={onContextMenu}
                    />
                  ))}
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}
