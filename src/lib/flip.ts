/**
 * 苹果相册风格无缝缩放：GPU FLIP 形变动画引擎。
 * 缩放前记录可见图片帧与分组标题的屏幕矩形；缩放后（在同步锚点滚动与虚拟列表重渲染完成、
 * 但首帧绘制前）将每个匹配的图元反向 transform 到旧位置并做等比 scale，再以 240ms GPU 合成过渡
 * 滑入新位置。全程只动 transform / opacity，不触碰外层虚拟滚动行的 translateY。
 */

export interface FlipRect {
  left: number
  top: number
  width: number
  height: number
}

export interface FlipSnapshot {
  entries: Map<string, FlipRect>
  sections: Map<string, FlipRect>
  zoomDir: 1 | -1
  originX: number
  originY: number
  seq: number
}

interface ActiveAnim {
  timer: number
  els: HTMLElement[]
}

const activeAnims = new WeakMap<HTMLElement, ActiveAnim>()

const FLIP_DURATION_MS = 240
const FLIP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'
const OPACITY_DURATION_MS = 190

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function clearInlineFlip(els: HTMLElement[]) {
  for (let i = 0; i < els.length; i++) {
    const s = els[i].style
    s.transition = ''
    s.transform = ''
    s.transformOrigin = ''
    s.opacity = ''
    s.willChange = ''
  }
}

export function captureFlipSnapshot(
  scroller: HTMLElement,
  zoomDir: 1 | -1,
  originX: number,
  originY: number,
  seq: number
): FlipSnapshot | null {
  if (prefersReducedMotion()) return null

  const sr = scroller.getBoundingClientRect()
  const entries = new Map<string, FlipRect>()
  const sections = new Map<string, FlipRect>()

  const entryEls = scroller.querySelectorAll<HTMLElement>('[data-entry-id]')
  for (let i = 0; i < entryEls.length; i++) {
    const el = entryEls[i]
    const id = el.dataset.entryId
    if (!id) continue
    const frame = el.querySelector<HTMLElement>('.cell-frame') ?? el
    const r = frame.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) continue
    if (r.bottom < sr.top - 120 || r.top > sr.bottom + 120) continue
    entries.set(id, { left: r.left, top: r.top, width: r.width, height: r.height })
  }

  const secEls = scroller.querySelectorAll<HTMLElement>('[data-section-key]')
  for (let i = 0; i < secEls.length; i++) {
    const el = secEls[i]
    const key = el.dataset.sectionKey
    if (!key) continue
    const r = el.getBoundingClientRect()
    if (r.bottom < sr.top - 80 || r.top > sr.bottom + 80) continue
    sections.set(key, { left: r.left, top: r.top, width: r.width, height: r.height })
  }

  if (entries.size === 0 && sections.size === 0) return null
  return { entries, sections, zoomDir, originX, originY, seq }
}

interface PendingEntryWrite {
  el: HTMLElement
  origin: string
  transform: string
  opacity?: string
}

export function playFlipAnimation(scroller: HTMLElement, snapshot: FlipSnapshot) {
  if (prefersReducedMotion()) return

  // 先取消并清理上一次未播完的动画，确保读取的是真实目标几何
  const prev = activeAnims.get(scroller)
  if (prev) {
    window.clearTimeout(prev.timer)
    clearInlineFlip(prev.els)
    activeAnims.delete(scroller)
  }

  const sr = scroller.getBoundingClientRect()
  const writes: PendingEntryWrite[] = []
  const animEls: HTMLElement[] = []

  // Pass 1：纯读取（避免读写交替造成 layout thrashing）
  const entryEls = scroller.querySelectorAll<HTMLElement>('[data-entry-id]')
  for (let i = 0; i < entryEls.length; i++) {
    const el = entryEls[i]
    const id = el.dataset.entryId
    if (!id) continue
    const frame = el.querySelector<HTMLElement>('.cell-frame') ?? el
    const after = frame.getBoundingClientRect()
    if (after.width <= 0 || after.height <= 0) continue
    if (after.bottom < sr.top - 80 || after.top > sr.bottom + 80) continue

    const before = snapshot.entries.get(id)
    if (before) {
      const dx = before.left - after.left
      const dy = before.top - after.top
      const scale = Math.max(0.35, Math.min(2.8, before.width / Math.max(1, after.width)))
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(scale - 1) < 0.01) continue

      let origin = 'top left'
      if (frame !== el) {
        const er = el.getBoundingClientRect()
        origin = `${(after.left - er.left).toFixed(1)}px ${(after.top - er.top).toFixed(1)}px`
      }
      writes.push({
        el,
        origin,
        transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${scale.toFixed(4)})`,
      })
      animEls.push(el)
    } else {
      const cx = after.left + after.width / 2
      const cy = after.top + after.height / 2
      const ox = snapshot.originX || sr.left + sr.width / 2
      const oy = snapshot.originY || sr.top + sr.height / 2
      const vx = cx - ox
      const vy = cy - oy
      const dx = Math.max(-48, Math.min(48, -snapshot.zoomDir * vx * 0.14))
      const dy = Math.max(-48, Math.min(48, -snapshot.zoomDir * vy * 0.14))
      const s = snapshot.zoomDir > 0 ? 0.86 : 1.14
      writes.push({
        el,
        origin: 'center center',
        transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${s})`,
        opacity: '0',
      })
      animEls.push(el)
    }
  }

  const secEls = scroller.querySelectorAll<HTMLElement>('[data-section-key]')
  for (let i = 0; i < secEls.length; i++) {
    const el = secEls[i]
    const key = el.dataset.sectionKey
    if (!key) continue
    const after = el.getBoundingClientRect()
    if (after.bottom < sr.top - 60 || after.top > sr.bottom + 60) continue

    const before = snapshot.sections.get(key)
    if (before) {
      const dy = before.top - after.top
      if (Math.abs(dy) < 1) continue
      writes.push({
        el,
        origin: 'left center',
        transform: `translate3d(0, ${dy.toFixed(1)}px, 0)`,
      })
      animEls.push(el)
    } else {
      const dy = snapshot.zoomDir > 0 ? 8 : -8
      writes.push({
        el,
        origin: 'left center',
        transform: `translate3d(0, ${dy}px, 0)`,
        opacity: '0',
      })
      animEls.push(el)
    }
  }

  if (writes.length === 0) return

  // Pass 2：纯写入（Invert 到旧状态）
  for (let i = 0; i < writes.length; i++) {
    const w = writes[i]
    const s = w.el.style
    s.transition = 'none'
    s.willChange = 'transform, opacity'
    s.transformOrigin = w.origin
    s.transform = w.transform
    if (w.opacity !== undefined) s.opacity = w.opacity
  }

  // 单次强制回流提交初始帧
  void scroller.offsetHeight

  // Pass 3：纯写入（Play 过渡到真实目标）
  const tr = `transform ${FLIP_DURATION_MS}ms ${FLIP_EASING}, opacity ${OPACITY_DURATION_MS}ms ease-out`
  for (let i = 0; i < writes.length; i++) {
    const s = writes[i].el.style
    s.transition = tr
    s.transform = 'translate3d(0, 0, 0) scale(1)'
    if (writes[i].opacity !== undefined) s.opacity = '1'
  }

  const timer = window.setTimeout(() => {
    clearInlineFlip(animEls)
    if (activeAnims.get(scroller)?.timer === timer) {
      activeAnims.delete(scroller)
    }
  }, FLIP_DURATION_MS + 30)

  activeAnims.set(scroller, { timer, els: animEls })
}
