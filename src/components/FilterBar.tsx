import type { SortDir, SortKey } from '../lib/types'
import { Icon } from './Icon'

interface Props {
  counts: [string, number][]
  filterExts: Set<string>
  onToggleExt: (ext: string) => void
  onClearFilter: () => void
  total: number
  sortKey: SortKey
  sortDir: SortDir
  onSort: (k: SortKey) => void
}

const SORTS: { key: SortKey; label: string }[] = [
  { key: 'mtime', label: '时间' },
  { key: 'name', label: '名称' },
  { key: 'size', label: '大小' },
  { key: 'ext', label: '类型' },
]

export function FilterBar({
  counts,
  filterExts,
  onToggleExt,
  onClearFilter,
  total,
  sortKey,
  sortDir,
  onSort,
}: Props) {
  const active = filterExts.size > 0

  return (
    <div className="filterbar">
      <div className="chips-scroll" role="group" aria-label="按类型筛选">
        <button className={`chip${!active ? ' on' : ''}`} onClick={onClearFilter} aria-pressed={!active}>
          全部
          <span className="count">{total}</span>
        </button>

        {counts.map(([ext, n]) => (
          <button
            key={ext}
            className={`chip${filterExts.has(ext) ? ' on' : ''}`}
            onClick={() => onToggleExt(ext)}
            aria-pressed={filterExts.has(ext)}
          >
            {ext}
            <span className="count">{n}</span>
          </button>
        ))}
      </div>

      <div className="sortsel" role="group" aria-label="排序方式">
        <span className="sortsel-label">排序</span>
        {SORTS.map((s) => {
          const on = sortKey === s.key
          return (
            <button
              key={s.key}
              className={`sort-item${on ? ' on' : ''}`}
              onClick={() => onSort(s.key)}
              title={on ? '点击切换升序 / 降序' : `按${s.label}排序`}
              aria-pressed={on}
            >
              {s.label}
              {on && (
                <span className="sort-arrow">
                  <Icon name={sortDir === 'asc' ? 'sort-asc' : 'sort-desc'} size={13} />
                </span>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}
