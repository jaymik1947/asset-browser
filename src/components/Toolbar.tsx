import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icon'

interface Crumb {
  name: string
  path: string
}

export type SearchScope = 'both' | 'name' | 'dir'

const FONTS: { v: number; label: string }[] = [
  { v: 0.9, label: '小' },
  { v: 1, label: '标准' },
  { v: 1.12, label: '大' },
  { v: 1.25, label: '很大' },
  { v: 1.4, label: '特大' },
]

const SCOPE_LABEL: Record<SearchScope, string> = {
  both: '全部',
  name: '名称',
  dir: '目录',
}

interface Props {
  stack: Crumb[]
  canBack: boolean
  canForward: boolean
  canUp: boolean
  onBack: () => void
  onForward: () => void
  onUp: () => void
  onCrumb: (index: number) => void
  query: string
  onQuery: (v: string) => void
  scope: SearchScope
  onScope: (s: SearchScope) => void
  onOpenFolder: () => void
  sidebarOpen: boolean
  onToggleSidebar: () => void
  recursive: boolean
  onToggleRecursive: () => void
  fontScale: number
  onSetFont: (v: number) => void
  bookmarked: boolean
  onToggleBookmark: () => void
  onOpenSettings: () => void
  dateFrom: string
  dateTo: string
  onDateRange: (from: string, to: string) => void
}

export function Toolbar({
  stack,
  canBack,
  canForward,
  canUp,
  onBack,
  onForward,
  onUp,
  onCrumb,
  query,
  onQuery,
  scope,
  onScope,
  onOpenFolder,
  sidebarOpen,
  onToggleSidebar,
  recursive,
  onToggleRecursive,
  fontScale,
  onSetFont,
  bookmarked,
  onToggleBookmark,
  onOpenSettings,
  dateFrom,
  dateTo,
  onDateRange,
}: Props) {
  const [fontOpen, setFontOpen] = useState(false)
  const fontRef = useRef<HTMLDivElement | null>(null)
  const [dateOpen, setDateOpen] = useState(false)
  const dateRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!fontOpen) return
    const close = (e: MouseEvent) => {
      if (fontRef.current && !fontRef.current.contains(e.target as Node)) setFontOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFontOpen(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [fontOpen])

  useEffect(() => {
    if (!dateOpen) return
    const close = (e: MouseEvent) => {
      if (dateRef.current && !dateRef.current.contains(e.target as Node)) setDateOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDateOpen(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [dateOpen])

  const cycleScope = () => {
    const order: SearchScope[] = ['both', 'name', 'dir']
    const i = order.indexOf(scope)
    onScope(order[(i + 1) % order.length])
  }

  const customPct = Math.round(fontScale * 100)
  const dateActive = !!(dateFrom || dateTo)

  const dayStr = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const presets = (() => {
    const now = new Date()
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    const ago = (n: number) => {
      const d = new Date(today)
      d.setDate(d.getDate() - n)
      return d
    }
    return [
      { label: '今天', from: dayStr(today), to: dayStr(today) },
      { label: '近 7 天', from: dayStr(ago(6)), to: dayStr(today) },
      { label: '近 30 天', from: dayStr(ago(29)), to: dayStr(today) },
      { label: '今年', from: dayStr(new Date(today.getFullYear(), 0, 1)), to: dayStr(today) },
    ]
  })()

  return (
    <header className="toolbar">
      <div className="tb-group">
        <button
          className={`icon-btn${sidebarOpen ? ' on' : ''}`}
          onClick={onToggleSidebar}
          title="显示 / 隐藏侧栏 (Ctrl+B)"
          aria-label="显示或隐藏侧栏"
          aria-pressed={sidebarOpen}
        >
          <Icon name="panel" size={17} />
        </button>
      </div>

      <div className="tb-group tb-nav">
        <button className="icon-btn" onClick={onBack} disabled={!canBack} title="后退 (Alt+← / 鼠标侧键)" aria-label="后退">
          <Icon name="back" size={17} />
        </button>
        <button className="icon-btn" onClick={onForward} disabled={!canForward} title="前进 (Alt+→ / 鼠标侧键)" aria-label="前进">
          <Icon name="forward" size={17} />
        </button>
        <button className="icon-btn" onClick={onUp} disabled={!canUp} title="上级目录 (Backspace)" aria-label="上级目录">
          <Icon name="up" size={17} />
        </button>
      </div>

      <nav className="crumbs" aria-label="当前位置">
        {stack.length === 0 ? (
          <span className="crumbs-empty">素材浏览器</span>
        ) : (
          stack.map((n, i) => {
            const last = i === stack.length - 1
            return (
              <span key={n.path + i} className="crumb-wrap">
                {i > 0 && (
                  <span className="crumb-sep">
                    <Icon name="chevron-right" size={13} />
                  </span>
                )}
                <button
                  className={`crumb${last ? ' last' : ''}`}
                  onClick={() => !last && onCrumb(i)}
                  title={n.path}
                  disabled={last}
                >
                  {n.name}
                </button>
              </span>
            )
          })
        )}
      </nav>

      <div className="search">
        <button
          className={`scope-btn${scope !== 'both' ? ' on' : ''}`}
          onClick={cycleScope}
          title={`搜索范围：${SCOPE_LABEL[scope]}（点击切换 全部 / 名称 / 目录）`}
        >
          {SCOPE_LABEL[scope]}
        </button>
        <Icon name="search" size={14} className="search-ico" />
        <input
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          placeholder={scope === 'dir' ? '筛选文件夹名' : scope === 'name' ? '筛选文件名' : '筛选文件名或目录'}
          spellCheck={false}
          aria-label="搜索当前文件夹"
        />
        {query ? (
          <button className="search-clear" onClick={() => onQuery('')} aria-label="清空搜索">
            <Icon name="close" size={13} />
          </button>
        ) : (
          <span className="kbd">Ctrl F</span>
        )}
      </div>

      <div className="spacer" />

      <label
        className={`switch-check${recursive ? ' on' : ''}`}
        title="显示当前目录及其所有子目录下的文件。切换到别的文件夹时会自动关闭"
      >
        <input type="checkbox" checked={recursive} onChange={onToggleRecursive} />
        <span className="switch-track">
          <span className="switch-thumb" />
        </span>
        <span className="switch-label">含子目录</span>
      </label>

      <div className="tb-wrap" ref={dateRef}>
        <button
          className={`icon-btn${dateOpen ? ' active' : ''}${dateActive ? ' accent' : ''}`}
          onClick={() => setDateOpen((v) => !v)}
          title="按修改时间筛选"
          aria-label="按修改时间筛选"
          aria-expanded={dateOpen}
        >
          <Icon name="calendar" size={16} />
          {dateActive && <span className="dot" />}
        </button>

        {dateOpen && (
          <div className="popover date-pop">
            <div className="pop-title">修改时间</div>
            <div className="date-presets">
              {presets.map((p) => (
                <button
                  key={p.label}
                  className={`preset-btn${dateFrom === p.from && dateTo === p.to ? ' on' : ''}`}
                  onClick={() => onDateRange(p.from, p.to)}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div className="date-row">
              <span>开始</span>
              <input type="date" value={dateFrom} onChange={(e) => onDateRange(e.target.value, dateTo)} />
            </div>
            <div className="date-row">
              <span>截至</span>
              <input type="date" value={dateTo} onChange={(e) => onDateRange(dateFrom, e.target.value)} />
            </div>
            <div className="date-foot">
              <span className="date-hint">留空表示不限</span>
              {dateActive && (
                <button className="btn sm" onClick={() => onDateRange('', '')}>
                  清除
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="tb-wrap" ref={fontRef}>
        <button
          className={`icon-btn${fontOpen ? ' active' : ''}`}
          onClick={() => setFontOpen((v) => !v)}
          title={`界面字号 ${customPct}%`}
          aria-label="界面字号"
          aria-expanded={fontOpen}
        >
          <Icon name="type" size={16} />
        </button>

        {fontOpen && (
          <div className="popover font-pop">
            <div className="pop-title">界面字号</div>
            <div className="font-list">
              {FONTS.map((f) => (
                <button
                  key={f.v}
                  className={`font-item${Math.abs(fontScale - f.v) < 0.005 ? ' on' : ''}`}
                  onClick={() => {
                    onSetFont(f.v)
                    setFontOpen(false)
                  }}
                >
                  <span>{f.label}</span>
                  <span className="font-pct">{Math.round(f.v * 100)}%</span>
                </button>
              ))}
            </div>
            <div className="font-sep" />
            <div className="font-custom">
              <span>自定义</span>
              <input
                type="range"
                min={70}
                max={160}
                step={2}
                value={customPct}
                aria-label="自定义字号百分比"
                onChange={(e) => onSetFont(Number(e.target.value) / 100)}
              />
              <span className="font-pct">{customPct}%</span>
            </div>
          </div>
        )}
      </div>

      <button
        className={`icon-btn${bookmarked ? ' starred' : ''}`}
        onClick={onToggleBookmark}
        title={bookmarked ? '取消收藏当前文件夹' : '收藏当前文件夹'}
        aria-label={bookmarked ? '取消收藏当前文件夹' : '收藏当前文件夹'}
      >
        <Icon name="star" size={16} filled={bookmarked} />
      </button>

      <button className="icon-btn" onClick={onOpenSettings} title="设置 (Ctrl+,)" aria-label="设置">
        <Icon name="sliders" size={16} />
      </button>

      <button className="btn accent" onClick={onOpenFolder}>
        <Icon name="folder-open" size={15} />
        打开文件夹
      </button>
    </header>
  )
}
