import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { groupOf, type Entry } from '../lib/types'
import { useElementSize } from '../lib/hooks'
import type { ZoomAnchor } from '../lib/timeline'
import { playFlipAnimation, type FlipSnapshot } from '../lib/flip'
import { Icon } from './Icon'
import {
  getCachedThumb,
  loadThumb,
  pruneThumbQueue,
  type Thumb,
} from '../lib/thumb'

const GAP = 10
const PAD = 14
const SCROLL_PAD_TOP = 10
// .cell 实高 = (cellSize - 12 帧高) + 7 间距 + 40 标签 + 12 上下内边距 = cellSize + 47
const CELL_H_EXTRA = 47
// 视口上下各预加载 3 行，滚到时图已经在缓存里
const PRELOAD_ROWS = 3

interface Props {
  items: Entry[]
  cellSize: number
  selectedId: string | null
  zoomAnchor?: ZoomAnchor | null
  zoomTargetId?: string | null
  onAnchorConsumed?: () => void
  scrollToId?: string | null
  onScrollConsumed?: () => void
  onSelect: (e: Entry) => void
  onOpen: (e: Entry) => void
  onContextMenu: (e: Entry, x: number, y: number) => void
}

const Cell = memo(function Cell({
  entry,
  size,
  selected,
  zoomTarget,
  zone,
  onSelect,
  onOpen,
  onContextMenu,
}: {
  entry: Entry
  size: number
  selected: boolean
  zoomTarget: boolean
  zone: 'visible' | 'near' | 'far'
  onSelect: (e: Entry) => void
  onOpen: (e: Entry) => void
  onContextMenu: (e: Entry, x: number, y: number) => void
}) {
  const [thumb, setThumb] = useState<Thumb | null>(() => getCachedThumb(entry.id) ?? null)
  const hadCachedRef = useRef(!!thumb)
  const [retry, setRetry] = useState(0)
  // 已经成功取到图就记下来，避免重复请求
  const requestedRef = useRef(!!thumb)
  const retryTimer = useRef(0)

  useEffect(() => {
    if (entry.kind === 'dir' || requestedRef.current || zone === 'far') return
    let alive = true
    // 视口内优先级 0，预加载区优先级 1
    loadThumb(entry, zone === 'visible' ? 0 : 1).then((r) => {
      if (!alive) return
      if (r.status === 'none' && r.reason === 'cancelled') {
        // 请求被作废（滚得太快）。不落状态，稍后自动重试，
        // 否则滚停了之后 zone 不再变化，就再也没有第二次机会了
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

  const isDir = entry.kind === 'dir'
  const relDir =
    entry.rel && /[\\/]/.test(entry.rel) ? entry.rel.replace(/[\\/][^\\/]*$/, '') : ''
  const group = isDir ? 'dir' : groupOf(entry.ext)

  return (
    <div
      className={`cell${selected ? ' selected' : ''}${zoomTarget ? ' zoom-target' : ''}`}
      data-entry-id={entry.id}
      style={{ width: size }}
      onMouseDown={() => onSelect(entry)}
      onDoubleClick={() => onOpen(entry)}
      onContextMenu={(e) => {
        e.preventDefault()
        onContextMenu(entry, e.clientX, e.clientY)
      }}
      title={relDir ? `${entry.name}\n${relDir}` : entry.name}
    >
      <div className={`cell-frame${thumb?.status === 'ok' || isDir ? ' filled' : ''}`}>
        {isDir ? (
          <div className="folder-tile">
            <Icon name="folder" size={42} />
          </div>
        ) : thumb?.status === 'ok' ? (
          <img
            className={`cell-img${hadCachedRef.current ? ' instant' : ''}`}
            src={thumb.url}
            alt=""
            draggable={false}
            decoding="async"
          />
        ) : thumb ? (
          <div className={`cell-badge g-${group}`}>
            <span className="cell-badge-ico">
              <Icon name="file" size={28} />
            </span>
            <span className="cell-badge-ext">{entry.ext || 'file'}</span>
          </div>
        ) : (
          <div className="cell-skeleton" />
        )}
      </div>
      <div className={`cell-label${relDir ? ' has-rel' : ''}`}>
        <div className="cell-name">{entry.name}</div>
        {relDir && <div className="cell-rel">{relDir}</div>}
      </div>
    </div>
  )
})

export function Grid({
  items,
  cellSize,
  selectedId,
  zoomAnchor,
  zoomTargetId,
  onAnchorConsumed,
  scrollToId,
  onScrollConsumed,
  onSelect,
  onOpen,
  onContextMenu,
}: Props) {
  const { ref, size } = useElementSize<HTMLDivElement>()
  const [scrollTop, setScrollTop] = useState(0)
  const [leadSlots, setLeadSlots] = useState(0)
  const rafRef = useRef(0)
  const recentAnchorRef = useRef<{ anchor: ZoomAnchor; at: number; appliedTop: number } | null>(null)
  const pendingFlipRef = useRef<{ flip: FlipSnapshot; targetTop: number; lead: number } | null>(null)

  const innerW = Math.max(240, (size.w || 960) - PAD * 2)
  const cols = useMemo(() => {
    if (!size.w) return 1
    return Math.max(2, Math.floor((innerW + GAP) / (cellSize + GAP)))
  }, [size.w, innerW, cellSize])
  const actualCellSize = useMemo(() => {
    if (!size.w) return cellSize
    return Math.floor((innerW - GAP * (cols - 1)) / cols)
  }, [size.w, innerW, cols, cellSize])
  const prevColsRef = useRef(cols)

  const cellH = actualCellSize + CELL_H_EXTRA
  const rowH = cellH + GAP
  const totalSlots = items.length + leadSlots
  const rows = Math.ceil(totalSlots / cols)
  const totalH = rows * rowH

  const firstVisibleRow = Math.floor(scrollTop / rowH)
  const lastVisibleRow = Math.ceil((scrollTop + (size.h || 800)) / rowH)
  const startRow = Math.max(0, firstVisibleRow - PRELOAD_ROWS)
  const endRow = Math.min(rows, lastVisibleRow + PRELOAD_ROWS)

  useEffect(() => {
    setLeadSlots(0)
  }, [items])

  const onScroll = () => {
    const cur = ref.current?.scrollTop ?? 0
    if (recentAnchorRef.current && Math.abs(cur - recentAnchorRef.current.appliedTop) > 4) {
      recentAnchorRef.current = null
    }
    // 滚回首行附近时自动收回偏移，避免顶部出现空白占位
    if (!recentAnchorRef.current && leadSlots > 0 && Math.floor(cur / rowH) === 0) {
      setLeadSlots(0)
    }
    if (rafRef.current) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0
      setScrollTop(ref.current?.scrollTop ?? 0)
    })
  }

  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
    }
  }, [])

  // 鼠标锚点缩放优先（含纵向 Y + 横向列对齐 leadSlots）；其次才是月份标题跳转；并在 150ms 内防护重排漂移
  useLayoutEffect(() => {
    const colsChanged = prevColsRef.current !== cols
    prevColsRef.current = cols

    if (size.w <= 0) return
    const el = ref.current
    if (!el) return

    const applyAnchor = (anchor: ZoomAnchor) => {
      const idx = items.findIndex((x) => x.id === anchor.entryId)
      if (idx < 0) return

      let nextLead = 0
      if (anchor.clientX != null && cols > 1) {
        const localX = Math.max(0, anchor.clientX - el.getBoundingClientRect().left - PAD)
        const targetCol = Math.max(
          0,
          Math.min(cols - 1, Math.floor((localX + GAP / 2) / (actualCellSize + GAP)))
        )
        const candLead = (((targetCol - (idx % cols)) % cols) + cols) % cols
        if (candLead > 0) {
          const candRow = Math.floor((idx + candLead) / cols)
          const candTotalH = Math.ceil((items.length + candLead) / cols) * rowH
          const candMaxScroll = Math.max(0, candTotalH + SCROLL_PAD_TOP - el.clientHeight)
          const candTop = Math.max(
            0,
            Math.min(
              candMaxScroll,
              Math.round(candRow * rowH + SCROLL_PAD_TOP + anchor.ratioY * cellH - anchor.offsetY)
            )
          )
          // 仅当第 0 行完全滚出视口上方时才做横向偏移，绝不在顶部露出空白格
          if (candTop >= rowH) nextLead = candLead
        }
      }

      const row = Math.floor((idx + nextLead) / cols)
      const itemTop = row * rowH + SCROLL_PAD_TOP
      const nextTotalH = Math.ceil((items.length + nextLead) / cols) * rowH
      const maxScroll = Math.max(0, nextTotalH + SCROLL_PAD_TOP - el.clientHeight)
      const targetTop = Math.max(
        0,
        Math.min(maxScroll, Math.round(itemTop + anchor.ratioY * cellH - anchor.offsetY))
      )
      setLeadSlots(nextLead)
      el.scrollTop = targetTop
      setScrollTop(targetTop)
      recentAnchorRef.current = { anchor, at: performance.now(), appliedTop: targetTop }
      if (anchor.flip) {
        pendingFlipRef.current = { flip: anchor.flip, targetTop, lead: nextLead }
      }
    }

    if (zoomAnchor) {
      applyAnchor(zoomAnchor)
      onAnchorConsumed?.()
      return
    }

    if (scrollToId) {
      recentAnchorRef.current = null
      setLeadSlots(0)
      const idx = items.findIndex((x) => x.id === scrollToId)
      if (idx >= 0) {
        const targetTop = Math.floor(idx / cols) * rowH
        el.scrollTop = targetTop
        setScrollTop(targetTop)
      }
      onScrollConsumed?.()
      return
    }

    const recent = recentAnchorRef.current
    if (colsChanged && recent && performance.now() - recent.at < 150) {
      applyAnchor(recent.anchor)
      return
    }

    setScrollTop(el.scrollTop)
  }, [zoomAnchor, scrollToId, items, cellSize, cols, actualCellSize, cellH, rowH, size.w, onAnchorConsumed, onScrollConsumed])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onKey = (ev: KeyboardEvent) => {
      if (document.activeElement instanceof HTMLInputElement) return
      if (!items.length) return
      const idx = items.findIndex((x) => x.id === selectedId)
      let next = idx
      if (ev.key === 'ArrowRight') next = Math.min(items.length - 1, idx + 1)
      else if (ev.key === 'ArrowLeft') next = Math.max(0, idx - 1)
      else if (ev.key === 'ArrowDown') next = Math.min(items.length - 1, idx + cols)
      else if (ev.key === 'ArrowUp') next = Math.max(0, idx - cols)
      else if (ev.key === 'Home') next = 0
      else if (ev.key === 'End') next = items.length - 1
      else return
      ev.preventDefault()
      if (next < 0) next = 0
      const target = items[next]
      if (target) {
        onSelect(target)
        const row = Math.floor((next + leadSlots) / cols)
        const top = row * rowH
        const view = el.scrollTop
        const bottom = view + el.clientHeight
        if (top < view) el.scrollTop = top
        else if (top + rowH > bottom) el.scrollTop = top + rowH - el.clientHeight
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [items, selectedId, leadSlots, cols, rowH, onSelect])

  const visible = useMemo(() => {
    const out: { row: number; padCols: number; items: Entry[] }[] = []
    for (let r = startRow; r < endRow; r++) {
      const slotStart = r * cols
      const itemStart = Math.max(0, slotStart - leadSlots)
      const itemEnd = Math.min(items.length, slotStart + cols - leadSlots)
      const slice = items.slice(itemStart, itemEnd)
      const padCols = r === 0 ? Math.min(leadSlots, cols) : 0
      if (slice.length) out.push({ row: r, padCols, items: slice })
    }
    return out
  }, [items, leadSlots, startRow, endRow, cols])

  // 视口范围一变就剪枝：把已经滚过去、没人要的排队请求立刻丢掉。
  // 快速拖到底部时全靠这一步让队列腾空，否则底部会一直转圈。
  useEffect(() => {
    const keep = new Set<string>()
    for (const row of visible) {
      for (const e of row.items) keep.add(e.id)
    }
    pruneThumbQueue(keep)
  }, [visible])

  // 第 2 阶段：目标滚动位置、leadSlots 与虚拟行全部渲染完成后、首帧绘制前执行 FLIP 形变
  useLayoutEffect(() => {
    const pending = pendingFlipRef.current
    if (!pending || size.w <= 0) return
    if (pending.lead !== leadSlots) return
    if (Math.abs(scrollTop - pending.targetTop) > 1) return
    const el = ref.current
    if (!el) return
    pendingFlipRef.current = null
    el.scrollTop = pending.targetTop
    playFlipAnimation(el, pending.flip)
  }, [scrollTop, leadSlots, actualCellSize, cols, visible, size.w, ref])

  return (
    <div className="grid-scroll" ref={ref} onScroll={onScroll} data-zoom-scroll="1">
      <div className="grid-sizer" style={{ height: totalH }}>
        {visible.map(({ row, padCols, items: rowItems }) => (
          <div
            key={row}
            className="grid-row"
            style={{
              transform: `translateY(${row * rowH}px)`,
              top: 0,
              paddingLeft: PAD + padCols * (actualCellSize + GAP),
            }}
          >
            {rowItems.map((entry) => (
              <Cell
                key={entry.id}
                entry={entry}
                size={actualCellSize}
                selected={entry.id === selectedId}
                zoomTarget={entry.id === zoomTargetId}
                zone={
                  row >= firstVisibleRow && row <= lastVisibleRow ? 'visible' : 'near'
                }
                onSelect={onSelect}
                onOpen={onOpen}
                onContextMenu={onContextMenu}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}
