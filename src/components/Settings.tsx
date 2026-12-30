import { useEffect, useMemo, useRef, useState } from 'react'
import {
  cacheClear,
  cacheSetDir,
  cacheSetLimit,
  cacheStats,
  pickFolderPath,
  pickExe,
  prewarmPause,
  prewarmResume,
  prewarmStart,
  prewarmStatus,
  prewarmStop,
  autoWatchGet,
  autoWatchSet,
  findPhotoshop,
  type AutoStatus,
  type CacheStats,
  type PrewarmStatus,
} from '../lib/backend'
import { formatSize } from '../lib/fs'
import { compileHidden, parseHiddenExts } from '../lib/hidden'
import type { Bookmark } from '../lib/bookmarks'
import { Icon, type IconName } from './Icon'

const SLIDER_MIN_MB = 128
const SLIDER_MAX_MB = 20480 // 20 GB
const CUSTOM_MAX_MB = 1048576 // 1 TB

const FONT_PRESETS: { v: number; label: string }[] = [
  { v: 0.9, label: '小' },
  { v: 1, label: '标准' },
  { v: 1.12, label: '大' },
  { v: 1.25, label: '很大' },
  { v: 1.4, label: '特大' },
]

const CELL_PRESETS: { v: number; label: string }[] = [
  { v: 148, label: '小' },
  { v: 200, label: '中' },
  { v: 268, label: '大' },
]

export type SettingsTab = 'appearance' | 'filter' | 'cache' | 'prewarm' | 'auto' | 'window' | 'ps'

const TABS: { id: SettingsTab; label: string; icon: IconName; group: string; sub: string }[] = [
  { id: 'appearance', label: '外观', icon: 'type', group: '浏览', sub: '字号、缩略图大小' },
  { id: 'filter', label: '隐藏后缀', icon: 'eye-off', group: '浏览', sub: '通配符过滤不想看到的文件' },
  { id: 'cache', label: '缓存', icon: 'hard-drive', group: '缓存', sub: '容量、位置与清理' },
  { id: 'prewarm', label: '预生成', icon: 'zap', group: '缓存', sub: '批量提前生成缩略图' },
  { id: 'auto', label: '自动更新', icon: 'refresh', group: '缓存', sub: '定时补新图' },
  { id: 'window', label: '窗口与快捷键', icon: 'window', group: '系统', sub: '托盘、按键' },
  { id: 'ps', label: 'Photoshop', icon: 'image', group: '系统', sub: '外部程序路径' },
]

interface Props {
  onClose: () => void
  tab: SettingsTab
  onTab: (t: SettingsTab) => void
  fontScale: number
  onSetFont: (v: number) => void
  cellSize: number
  onSetCellSize: (v: number) => void
  bookmarks: Bookmark[]
  hiddenExts: string[]
  onHiddenExts: (v: string[]) => void
  psPath: string
  onPsPath: (v: string) => void
  closeToTray: boolean
  onCloseToTray: (v: boolean) => void
}

function Switch({
  checked,
  onChange,
  label,
}: {
  checked: boolean
  onChange: (v: boolean) => void
  label: string
}) {
  return (
    <label className={`switch${checked ? ' on' : ''}`}>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        aria-label={label}
      />
      <span className="switch-track">
        <span className="switch-thumb" />
      </span>
    </label>
  )
}

function Row({
  label,
  desc,
  children,
  stack,
}: {
  label: string
  desc?: string
  children: React.ReactNode
  stack?: boolean
}) {
  return (
    <div className={`set-row${stack ? ' stack' : ''}`}>
      <div className="set-info">
        <div className="set-label">{label}</div>
        {desc && <div className="set-desc">{desc}</div>}
      </div>
      <div className="set-ctrl">{children}</div>
    </div>
  )
}

export function Settings({
  onClose,
  tab,
  onTab,
  fontScale,
  onSetFont,
  cellSize,
  onSetCellSize,
  bookmarks,
  hiddenExts,
  onHiddenExts,
  psPath,
  onPsPath,
  closeToTray,
  onCloseToTray,
}: Props) {
  const [stats, setStats] = useState<CacheStats | null>(null)
  const [, setLimitMb] = useState(2048)
  const [limitInput, setLimitInput] = useState('2048')
  // 滑条位置单独存一份：直接绑 limitMb 的话拖动时滑块不动（limitMb 只在松手后更新）
  const [sliderMb, setSliderMb] = useState(2048)
  const [customLimit, setCustomLimit] = useState(false)
  // cacheStats 回来时不能把用户刚调的值覆盖掉
  const limitTouched = useRef(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [pw, setPw] = useState<PrewarmStatus | null>(null)
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [workers, setWorkers] = useState(8)
  const rateRef = useRef({ t: 0, n: 0, v: 0 })
  const [auto, setAuto] = useState<AutoStatus | null>(null)
  const [autoOn, setAutoOn] = useState(false)
  const [autoMin, setAutoMin] = useState(5)
  const [extText, setExtText] = useState(hiddenExts.join(', '))

  const activeTab = TABS.find((t) => t.id === tab) ?? TABS[0]

  useEffect(() => {
    let alive = true
    cacheStats().then((s) => {
      if (!alive || !s) return
      setStats(s)
      // 用户已经手动调过，就别再用旧快照回写
      if (limitTouched.current) return
      const mb = Math.max(64, Math.round(s.limit / 1048576))
      setLimitMb(mb)
      setLimitInput(String(mb))
      setSliderMb(Math.min(SLIDER_MAX_MB, Math.max(SLIDER_MIN_MB, mb)))
      // 超过滑条范围的存量值，直接进自定义模式，否则滑条显示会骗人
      if (mb > SLIDER_MAX_MB) setCustomLimit(true)
    })
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  useEffect(() => {
    let alive = true
    let timer = 0
    const tick = async () => {
      const s = await prewarmStatus()
      if (!alive) return
      if (s) {
        const done = s.done + s.skipped + s.failed
        const now = Date.now()
        const r = rateRef.current
        if (r.t === 0) {
          r.t = now
          r.n = done
        } else if (now - r.t >= 800) {
          r.v = (done - r.n) / ((now - r.t) / 1000)
          r.t = now
          r.n = done
        }
        setPw(s)
      }
      const a = await autoWatchGet()
      if (alive && a) {
        setAuto(a)
        setAutoOn(a.enabled)
        setAutoMin(a.intervalMin)
      }
      timer = window.setTimeout(tick, 900)
    }
    tick()
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [])

  const flash = (text: string) => {
    setMsg(text)
    window.setTimeout(() => setMsg(null), 2000)
  }

  const applyLimit = async (mb: number) => {
    limitTouched.current = true
    const clamped = Math.max(64, Math.min(CUSTOM_MAX_MB, Math.round(mb)))
    setLimitMb(clamped)
    setLimitInput(String(clamped))
    setSliderMb(Math.min(SLIDER_MAX_MB, Math.max(SLIDER_MIN_MB, clamped)))
    setBusy(true)
    const s = await cacheSetLimit(clamped)
    if (s) setStats(s)
    setBusy(false)
    flash('已保存')
  }

  const doClear = async () => {
    setBusy(true)
    const s = await cacheClear()
    if (s) setStats(s)
    setBusy(false)
    flash('缓存已清空')
  }

  const changeDir = async () => {
    const dir = await pickFolderPath()
    if (!dir) return
    setBusy(true)
    const r = await cacheSetDir(dir)
    if (r.ok && r.stats) {
      setStats(r.stats)
      flash('已切换，新目录缓存为空')
    } else {
      flash(r.error || '切换失败')
    }
    setBusy(false)
  }

  const resetDir = async () => {
    if (!stats) return
    setBusy(true)
    const r = await cacheSetDir(stats.defaultDir)
    if (r.ok && r.stats) {
      setStats(r.stats)
      flash('已恢复默认位置')
    } else {
      flash(r.error || '操作失败')
    }
    setBusy(false)
  }

  const toggleSel = (path: string) => {
    setSel((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const applyAuto = async (on: boolean, min: number) => {
    const paths = bookmarks.map((b) => b.path)
    const st = await autoWatchSet(on, min, paths)
    if (st) setAuto(st)
  }

  const toggleAuto = async () => {
    const next = !autoOn
    setAutoOn(next)
    await applyAuto(next, autoMin)
  }

  const changeAutoMin = async (m: number) => {
    setAutoMin(m)
    await applyAuto(autoOn, m)
  }

  const doStartPrewarm = async () => {
    const paths = bookmarks.filter((b) => sel.has(b.path)).map((b) => b.path)
    if (paths.length === 0) return
    setBusy(true)
    const s = await prewarmStart(paths, workers, 0)
    if (s) setPw(s)
    setBusy(false)
  }

  const togglePause = async () => {
    const s = pw?.paused ? await prewarmResume() : await prewarmPause()
    if (s) setPw(s)
  }

  const doStopPrewarm = async () => {
    const s = await prewarmStop()
    if (s) setPw(s)
  }

  const choosePs = async () => {
    const p = await pickExe()
    if (p) onPsPath(p)
  }

  const autoDetectPs = async () => {
    const p = await findPhotoshop()
    if (p) onPsPath(p)
    else flash('没找到，请手动指定 Photoshop.exe')
  }

  const commitExts = (text: string) => {
    setExtText(text)
    onHiddenExts(parseHiddenExts(text))
  }

  const removeExt = (pat: string) => {
    const next = hiddenExts.filter((x) => x !== pat)
    setExtText(next.join(', '))
    onHiddenExts(next)
  }

  // 示例：让用户一眼看懂通配符会命中什么
  const wildcardHint = useMemo(() => {
    const globs = hiddenExts.filter((p) => /[*?]/.test(p))
    if (globs.length === 0) return null
    const match = compileHidden(globs)
    const samples = ['c4d@20261225', 'c4d@20261224-1530', 'xlsx', 'psd'].filter((s) => match(s))
    if (samples.length === 0) {
      return `通配符规则 ${globs.join('、')} 当前没有命中示例后缀 c4d@2026xxxx`
    }
    return `命中示例：${samples.map((s) => `*.${s}`).join('、')}`
  }, [hiddenExts])

  const fmtClock = (ms: number) => {
    const d = new Date(ms)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }
  const fmtRel = (ms: number) => {
    const left = Math.max(0, Math.round((ms - Date.now()) / 60000))
    if (left < 1) return '1 分钟内'
    if (left < 60) return `${left} 分钟后`
    return `${Math.round(left / 60)} 小时后`
  }
  const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p
  const used = stats ? stats.bytes : 0
  const limitBytes = stats ? stats.limit : 2048 * 1048576
  const pct = limitBytes > 0 ? Math.min(100, (used / limitBytes) * 100) : 0
  const avgBytes = stats && stats.count > 0 ? Math.round(stats.bytes / stats.count) : 0
  const pwProcessed = pw ? pw.done + pw.skipped + pw.failed : 0
  const pwPct = pw && pw.total > 0 ? Math.min(100, Math.round((pwProcessed / pw.total) * 100)) : 0
  const pwRate = rateRef.current.v
  const pwRemain =
    pwRate > 0.2 && pw && pw.total > pwProcessed
      ? Math.round((pw.total - pwProcessed) / pwRate)
      : -1
  const fmtDur = (sec: number) => {
    if (sec < 0) return ''
    if (sec < 60) return `${sec} 秒`
    if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`
    return `${Math.floor(sec / 3600)} 小时 ${Math.floor((sec % 3600) / 60)} 分`
  }
  const customPct = Math.round(fontScale * 100)

  const groups = useMemo(() => {
    const out: { name: string; items: typeof TABS }[] = []
    for (const t of TABS) {
      const g = out.find((x) => x.name === t.group)
      if (g) g.items.push(t)
      else out.push({ name: t.group, items: [t] })
    }
    return out
  }, [])

  return (
    <div className="settings-layer" onMouseDown={onClose}>
      <div
        className="settings-win"
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <aside className="settings-nav">
          <div className="settings-nav-head">
            <div className="settings-nav-title">设置</div>
            <div className="settings-nav-sub">素材浏览器</div>
          </div>
          <nav className="settings-tabs" aria-label="设置分类">
            {groups.map((g) => (
              <div key={g.name} className="settings-tab-group">
                <div className="settings-group-label">{g.name}</div>
                {g.items.map((t) => (
                  <button
                    key={t.id}
                    className={`settings-tab${tab === t.id ? ' active' : ''}`}
                    onClick={() => onTab(t.id)}
                    aria-current={tab === t.id ? 'page' : undefined}
                  >
                    <span className="settings-tab-ico">
                      <Icon name={t.icon} size={16} />
                    </span>
                    <span className="settings-tab-text">
                      <span className="settings-tab-label">{t.label}</span>
                      <span className="settings-tab-sub">{t.sub}</span>
                    </span>
                  </button>
                ))}
              </div>
            ))}
          </nav>
          <div className="settings-nav-foot">
            <kbd>Esc</kbd> 关闭
          </div>
        </aside>

        <main className="settings-main">
          <header className="settings-head">
            <div>
              <h2 className="settings-title">{activeTab.label}</h2>
              <div className="settings-sub">{activeTab.sub}</div>
            </div>
            <button className="icon-btn" onClick={onClose} aria-label="关闭设置" title="关闭 (Esc)">
              <Icon name="close" size={17} />
            </button>
          </header>

          <div className="settings-body">
            {tab === 'appearance' && (
              <>
                <section className="set-group">
                  <div className="set-group-title">文字</div>
                  <Row
                    label="界面字号"
                    desc="缩放工具栏、侧栏与网格标签的文字。设置面板本身不缩放，拖动时滑块不会跳。"
                  >
                    <div className="font-ctrl">
                      <div className="seg">
                        {FONT_PRESETS.map((f) => (
                          <button
                            key={f.v}
                            className={`seg-btn${Math.abs(fontScale - f.v) < 0.005 ? ' on' : ''}`}
                            onClick={() => onSetFont(f.v)}
                          >
                            {f.label}
                          </button>
                        ))}
                      </div>
                      <div className="range-row">
                        <input
                          type="range"
                          min={70}
                          max={160}
                          step={2}
                          value={customPct}
                          aria-label="字号百分比"
                          onChange={(e) => onSetFont(Number(e.target.value) / 100)}
                        />
                        <span className="range-val">{customPct}%</span>
                        {customPct !== 100 && (
                          <button className="btn sm" onClick={() => onSetFont(1)}>
                            重置
                          </button>
                        )}
                      </div>
                    </div>
                  </Row>
                  <div className="set-preview" aria-hidden="true">
                    <div className="set-preview-frame" />
                    <div className="set-preview-meta">
                      <div className="set-preview-name">主图_01_场景合成.psd</div>
                      <div className="set-preview-sub">
                        1920 × 1080 · RGB 8 bit · 24.6 MB · 2026-12-25
                      </div>
                    </div>
                    <span className="set-preview-tag">效果预览</span>
                  </div>
                </section>

                <section className="set-group">
                  <div className="set-group-title">网格</div>
                  <Row
                    label="缩略图大小"
                    desc="控制每格缩略图的边长，越小一屏放得越多。按住 Ctrl 滚动滚轮可连续缩放，继续缩小可进入按月 / 按年分类视图。"
                  >
                    <div className="seg">
                      {CELL_PRESETS.map((c) => (
                        <button
                          key={c.v}
                          className={`seg-btn${cellSize === c.v ? ' on' : ''}`}
                          onClick={() => onSetCellSize(c.v)}
                        >
                          {c.label}
                          <span className="seg-sub">{c.v}</span>
                        </button>
                      ))}
                    </div>
                  </Row>
                </section>
              </>
            )}

            {tab === 'filter' && (
              <section className="set-group">
                <div className="set-group-title">隐藏不想看到的文件</div>
                <div className="set-block">
                  <div className="set-desc">
                    这里填写的后缀不会出现在列表里，也不计入后缀统计。用英文逗号、中文逗号或空格分隔，不用写点。
                    <br />
                    支持通配符：<code>*</code> 匹配任意字符，<code>?</code> 匹配单个字符。比如 <code>c4d@*</code>{' '}
                    能隐藏所有 <code>xxx.c4d@20261225</code> 这类日期自动变化的备份文件；
                    <code>*.tmp</code> 和 <code>tmp</code> 等价。改完立刻生效。
                  </div>
                  <div className="ext-input-row">
                    <input
                      className="text-input"
                      value={extText}
                      placeholder="例如：xlsx, txt, c4d@*"
                      spellCheck={false}
                      aria-label="隐藏后缀规则"
                      onChange={(e) => commitExts(e.target.value)}
                    />
                    {hiddenExts.length > 0 && (
                      <button className="btn sm" onClick={() => commitExts('')}>
                        清空
                      </button>
                    )}
                  </div>
                  <div className="ext-rules">
                    {hiddenExts.length === 0 ? (
                      <span className="muted">当前没有隐藏任何后缀</span>
                    ) : (
                      hiddenExts.map((p) => (
                        <span key={p} className={`ext-rule${/[*?]/.test(p) ? ' glob' : ''}`}>
                          <span className="ext-rule-text">{p}</span>
                          <button
                            className="ext-rule-del"
                            onClick={() => removeExt(p)}
                            aria-label={`移除规则 ${p}`}
                            title="移除这条规则"
                          >
                            <Icon name="close" size={11} />
                          </button>
                        </span>
                      ))
                    )}
                  </div>
                  {wildcardHint && (
                    <div className="set-note">
                      <Icon name="info" size={13} />
                      {wildcardHint}
                    </div>
                  )}
                </div>
              </section>
            )}

            {tab === 'cache' && (
              <>
                <section className="set-group">
                  <div className="set-group-title">缩略图磁盘缓存</div>
                  <div className="cache-card">
                    <div className="cache-card-top">
                      <div>
                        <div className="cache-card-label">已用空间</div>
                        <div className="cache-num">{used > 0 ? formatSize(used) : '0 B'}</div>
                      </div>
                      <div className="cache-card-side">
                        <div>
                          上限 <span className="val">{stats ? formatSize(stats.limit) : '—'}</span>
                        </div>
                        <div>
                          共 <span className="val">{stats ? stats.count.toLocaleString() : 0}</span> 张
                          {avgBytes > 0 ? ` · 平均 ${formatSize(avgBytes)}` : ''}
                        </div>
                      </div>
                    </div>
                    <div
                      className="cache-bar"
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(pct)}
                    >
                      <div
                        className={`cache-bar-fill${pct > 90 ? ' hot' : ''}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <div className="cache-card-foot">
                      缓存了解码后的缩略图，第二次打开同一目录直接命中。只存缩略图，不会动你的素材文件。
                    </div>
                  </div>

                  <Row
                    stack
                    label="容量上限"
                    desc="超过上限的 90% 会从最久没看过的缩略图开始自动清理（后台进行，不卡界面）。"
                  >
                    <div className="limit-ctrl">
                      <div className="range-row">
                        <input
                          type="range"
                          min={SLIDER_MIN_MB}
                          max={SLIDER_MAX_MB}
                          step={128}
                          disabled={customLimit}
                          value={Math.min(SLIDER_MAX_MB, sliderMb)}
                          aria-label="缓存上限（MB）"
                          onChange={(e) => {
                            const v = Number(e.target.value)
                            setSliderMb(v)
                            setLimitInput(String(v))
                          }}
                          onMouseUp={(e) => applyLimit(Number((e.target as HTMLInputElement).value))}
                          onTouchEnd={(e) => applyLimit(Number((e.target as HTMLInputElement).value))}
                          onKeyUp={(e) => applyLimit(Number((e.target as HTMLInputElement).value))}
                        />
                        <span className="range-val">{customLimit ? '自定义' : formatSize(sliderMb * 1048576)}</span>
                      </div>
                      <div className="limit-row2">
                        <label className="check-inline">
                          <input
                            type="checkbox"
                            checked={customLimit}
                            onChange={(e) => {
                              limitTouched.current = true
                              const on = e.target.checked
                              setCustomLimit(on)
                              if (!on) {
                                // 回到滑条模式：超出 20 GB 的值拉回上限
                                const mb = Math.min(
                                  SLIDER_MAX_MB,
                                  Math.max(SLIDER_MIN_MB, Number(limitInput) || 2048)
                                )
                                void applyLimit(mb)
                              }
                            }}
                          />
                          <span>自定义</span>
                        </label>
                        <div className="num-wrap">
                          <input
                            className="num-input"
                            type="number"
                            min={64}
                            max={CUSTOM_MAX_MB}
                            disabled={!customLimit}
                            value={limitInput}
                            aria-label="自定义容量上限（MB）"
                            onChange={(e) => setLimitInput(e.target.value)}
                            onBlur={(e) => {
                              if (customLimit) applyLimit(Number(e.target.value) || 2048)
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && customLimit) {
                                applyLimit(Number((e.target as HTMLInputElement).value) || 2048)
                              }
                            }}
                          />
                          <span className="unit">MB</span>
                        </div>
                      </div>
                      <div className="set-note">
                        {customLimit
                          ? '自定义模式：输入 64 – 1048576 MB（1 TB），回车或失焦后保存'
                          : '滑条范围 128 MB – 20 GB；要更大就勾选「自定义」'}
                      </div>
                    </div>
                  </Row>

                  <Row stack label="缓存位置" desc="缓存变大后可以挪到空间更大的盘；切换后新位置缓存为空，旧缓存需手动清理。">
                    <div className="path-row">
                      <code className="path-box" title={stats?.dir ?? ''}>
                        {stats?.dir ?? '—'}
                      </code>
                      <button className="btn sm" onClick={changeDir} disabled={busy}>
                        更改位置
                      </button>
                      <button
                        className="btn sm"
                        onClick={resetDir}
                        disabled={busy || !stats || stats.dir === stats.defaultDir}
                      >
                        恢复默认
                      </button>
                    </div>
                  </Row>

                  <Row label="清理缓存" desc="删除全部缩略图缓存，下次浏览时重新生成。不会删除任何素材文件。">
                    <div className="action-row">
                      <button className="btn danger" onClick={doClear} disabled={busy}>
                        <Icon name="trash" size={14} />
                        清空缓存
                      </button>
                      {msg && <span className="set-msg">{msg}</span>}
                    </div>
                  </Row>
                </section>
              </>
            )}

            {tab === 'prewarm' && (
              <section className="set-group">
                <div className="set-group-title">预生成缩略图缓存</div>
                <div className="set-block">
                  <div className="set-desc">
                    勾选收藏夹里的文件夹，提前把缩略图（含子目录）生成好，之后浏览不用等。已有缓存的会自动跳过。
                  </div>
                </div>

                {pw && pw.running ? (
                  <div className="progress-card">
                    <div className="progress-head">
                      <div>
                        <div className="progress-label">正在生成</div>
                        <div className="progress-target" title={pw.roots.join('\n')}>
                          {pw.roots.length > 1 ? `${pw.roots.length} 个文件夹` : baseName(pw.path)}
                        </div>
                      </div>
                      <div className="progress-pct">{pwPct}%</div>
                    </div>
                    <div className="cache-bar">
                      <div className="cache-bar-fill" style={{ width: `${pwPct}%` }} />
                    </div>
                    <div className="progress-stats">
                      <span>
                        {pwProcessed} / {pw.total}
                      </span>
                      <span>跳过 {pw.skipped}</span>
                      <span>失败 {pw.failed}</span>
                      <span className="grow" />
                      <span>
                        {pwRate > 0.1 ? `${pwRate.toFixed(1)} 张/秒` : '正在统计速度…'}
                        {pwRemain >= 0 ? ` · 预计剩余 ${fmtDur(pwRemain)}` : ''}
                      </span>
                    </div>
                    <div className="action-row">
                      <button className="btn" onClick={togglePause}>
                        {pw.paused ? '继续' : '暂停'}
                      </button>
                      <button className="btn danger" onClick={doStopPrewarm}>
                        停止
                      </button>
                      <span className="set-msg muted">
                        {pw.paused ? '已暂停' : '后台运行中，可关闭此窗口'}
                      </span>
                    </div>
                  </div>
                ) : (
                  <>
                    <Row label="并发数" desc="同时解码的线程数。越大越快，也越占 CPU。">
                      <div className="seg">
                        {[1, 2, 4, 8, 12, 16].map((n) => (
                          <button
                            key={n}
                            className={`seg-btn${workers === n ? ' on' : ''}`}
                            onClick={() => setWorkers(n)}
                          >
                            {n}
                          </button>
                        ))}
                      </div>
                    </Row>

                    <div className="set-row stack">
                      <div className="set-info">
                        <div className="set-label">选择收藏夹</div>
                        <div className="set-desc">只处理勾选的文件夹；父子目录重叠时不会重复生成。</div>
                      </div>
                      {bookmarks.length === 0 ? (
                        <div className="set-note">
                          还没有收藏文件夹。先在工具栏点星标收藏一个，再回来生成。
                        </div>
                      ) : (
                        <div className="pw-chips">
                          {bookmarks.map((b) => (
                            <label
                              key={b.path}
                              className={`pw-chip${sel.has(b.path) ? ' sel' : ''}`}
                              title={b.path}
                            >
                              <input
                                type="checkbox"
                                checked={sel.has(b.path)}
                                onChange={() => toggleSel(b.path)}
                              />
                              <span className="pw-star">
                                <Icon name="star" size={12} filled />
                              </span>
                              <span className="pw-chip-name">{b.name}</span>
                            </label>
                          ))}
                        </div>
                      )}
                      <div className="action-row">
                        <button
                          className="btn accent"
                          onClick={doStartPrewarm}
                          disabled={sel.size === 0 || busy}
                        >
                          <Icon name="zap" size={14} />
                          开始生成{sel.size > 0 ? `（${sel.size}）` : ''}
                        </button>
                        {bookmarks.length > 0 && (
                          <button
                            className="btn sm"
                            onClick={() =>
                              setSel(
                                sel.size === bookmarks.length
                                  ? new Set()
                                  : new Set(bookmarks.map((b) => b.path))
                              )
                            }
                          >
                            {sel.size === bookmarks.length ? '全不选' : '全选'}
                          </button>
                        )}
                        {msg && <span className="set-msg">{msg}</span>}
                      </div>
                    </div>
                  </>
                )}
              </section>
            )}

            {tab === 'auto' && (
              <section className="set-group">
                <div className="set-group-title">自动更新缓存</div>
                <Row
                  label="定时检查收藏夹"
                  desc="有新增或被修改的文件时自动补上缩略图；已缓存的会跳过，不重复生成。"
                >
                  <div className="action-row">
                    <span className={`state-text${autoOn ? ' on' : ''}`}>{autoOn ? '已开启' : '已关闭'}</span>
                    <Switch checked={autoOn} onChange={toggleAuto} label="自动更新缓存" />
                  </div>
                </Row>
                <Row label="检查间隔" desc="每隔多久检查一次收藏夹里的文件变化。">
                  <div className="seg">
                    {[1, 5, 15, 30, 60].map((m) => (
                      <button
                        key={m}
                        className={`seg-btn${autoMin === m ? ' on' : ''}`}
                        onClick={() => changeAutoMin(m)}
                      >
                        {m} 分
                      </button>
                    ))}
                  </div>
                </Row>
                {autoOn && (
                  <div className="info-card">
                    <Icon name="clock" size={15} />
                    <div>
                      <div>
                        监控 {auto?.paths.length ?? 0} 个收藏夹
                        {auto && auto.lastRun > 0 ? ` · 上次检查 ${fmtClock(auto.lastRun)}` : ''}
                      </div>
                      <div className="muted">
                        下次检查：{auto ? fmtRel(auto.nextRun) : '—'}
                      </div>
                    </div>
                  </div>
                )}
              </section>
            )}

            {tab === 'window' && (
              <>
                <section className="set-group">
                  <div className="set-group-title">窗口行为</div>
                  <Row
                    label="关闭按钮最小化到系统托盘"
                    desc="开启后点关闭不会退出；从托盘图标左键点开，或右键选「退出」才真正结束。"
                  >
                    <Switch checked={closeToTray} onChange={onCloseToTray} label="关闭时最小化到系统托盘" />
                  </Row>
                </section>
                <section className="set-group">
                  <div className="set-group-title">快捷键</div>
                  <div className="keys-grid">
                    {[
                      ['Ctrl + F', '搜索当前文件夹'],
                      ['Ctrl + B', '显示 / 隐藏侧栏'],
                      ['Ctrl + ,', '打开设置'],
                      ['空格', '预览选中的图片'],
                      ['← / →', '预览时切换上一张 / 下一张'],
                      ['Backspace', '返回上一级目录'],
                      ['Alt + ← / →', '后退 / 前进（也支持鼠标侧键）'],
                      ['Ctrl + 滚轮', '缩放缩略图 / 切换按月、按年分类'],
                      ['Esc', '清空搜索 / 清除筛选 / 关闭浮层'],
                    ].map(([k, d]) => (
                      <div key={k} className="keys-row">
                        <span className="keys-desc">{d}</span>
                        <span className="keys-key">{k}</span>
                      </div>
                    ))}
                  </div>
                </section>
              </>
            )}

            {tab === 'ps' && (
              <section className="set-group">
                <div className="set-group-title">Photoshop</div>
                <div className="set-block">
                  <div className="set-desc">
                    右键菜单里的「在 Photoshop 中打开」使用这个程序。留空时每次会在常见安装位置自动查找版本号最高的那个。
                  </div>
                </div>
                <div className="ps-card">
                  <div className="ps-card-ico">
                    <Icon name="image" size={20} />
                  </div>
                  <div className="ps-card-text">
                    <div className="ps-card-label">程序路径</div>
                    <code className="ps-path" title={psPath}>
                      {psPath || '未设置 — 将自动检测'}
                    </code>
                  </div>
                  <span className={`badge${psPath ? ' ok' : ''}`}>{psPath ? '已指定' : '自动'}</span>
                </div>
                <div className="action-row">
                  <button className="btn" onClick={choosePs} disabled={busy}>
                    选择程序…
                  </button>
                  <button className="btn" onClick={autoDetectPs} disabled={busy}>
                    自动检测
                  </button>
                  {psPath && (
                    <button className="btn" onClick={() => onPsPath('')} disabled={busy}>
                      清除
                    </button>
                  )}
                  {msg && <span className="set-msg">{msg}</span>}
                </div>
              </section>
            )}
          </div>

          <footer className="settings-foot">
            <span className="settings-foot-hint">所有更改即时生效</span>
            <button className="btn accent" onClick={onClose}>
              完成
            </button>
          </footer>
        </main>
      </div>
    </div>
  )
}
