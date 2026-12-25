import { useEffect, useState } from 'react'
import { listSubdirs } from '../lib/backend'
import type { Bookmark } from '../lib/bookmarks'
import { Icon } from './Icon'

interface Props {
  roots: { name: string; path: string }[]
  currentPath: string
  onNavigate: (node: { name: string; path: string }) => void
  bookmarks: Bookmark[]
  onRemoveBookmark: (path: string) => void
  onAddFolder: () => void
}

function Node({
  name,
  path,
  depth,
  currentPath,
  onNavigate,
  defaultOpen,
}: {
  name: string
  path: string
  depth: number
  currentPath: string
  onNavigate: (n: { name: string; path: string }) => void
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(!!defaultOpen)
  const [children, setChildren] = useState<{ name: string; path: string }[] | null>(null)
  const [loading, setLoading] = useState(false)

  const loadChildren = async () => {
    if (children !== null || loading) return
    setLoading(true)
    try {
      setChildren(await listSubdirs(path))
    } catch {
      setChildren([])
    }
    setLoading(false)
  }

  // 默认展开的根节点在挂载时就把子文件夹读出来：
  // 否则箭头显示「已展开」但下面什么都没有，第一次点箭头反而变成收起
  useEffect(() => {
    if (defaultOpen) void loadChildren()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const toggle = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!open) {
      if (children === null) await loadChildren()
      setOpen(true)
    } else {
      setOpen(false)
    }
  }

  const active = currentPath === path

  return (
    <>
      <div
        className={`tree-row node${active ? ' active' : ''}`}
        style={{ paddingLeft: 4 + depth * 14 }}
        onClick={() => onNavigate({ name, path })}
        title={path}
      >
        <button
          className="tree-toggle"
          onClick={toggle}
          tabIndex={-1}
          aria-label={open ? `收起 ${name}` : `展开 ${name}`}
        >
          <span className={`tree-caret${open ? ' open' : ''}`}>
            <Icon name="chevron-right" size={12} />
          </span>
        </button>
        <span className="tree-ico">
          <Icon name={open ? 'folder-open' : 'folder'} size={14} />
        </span>
        <span className="tree-label">{name}</span>
        {loading && <span className="tree-loading spinner sm" />}
      </div>
      {open &&
        children?.map((c) => (
          <Node
            key={c.path}
            name={c.name}
            path={c.path}
            depth={depth + 1}
            currentPath={currentPath}
            onNavigate={onNavigate}
          />
        ))}
      {open && children && children.length === 0 && (
        <div className="tree-empty" style={{ paddingLeft: 24 + depth * 14 }}>
          无子文件夹
        </div>
      )}
    </>
  )
}

export function Sidebar({
  roots,
  currentPath,
  onNavigate,
  bookmarks,
  onRemoveBookmark,
  onAddFolder,
}: Props) {
  return (
    <aside className="sidebar" aria-label="导航">
      {bookmarks.length > 0 && (
        <section className="side-section">
          <div className="side-title">收藏夹</div>
          {bookmarks.map((b) => (
            <div
              key={b.path}
              className={`tree-row bm${currentPath === b.path ? ' active' : ''}`}
              style={{ paddingLeft: 8 }}
              onClick={() => onNavigate(b)}
              title={b.path}
            >
              <span className="bm-star">
                <Icon name="star" size={13} filled />
              </span>
              <span className="tree-label">{b.name}</span>
              <button
                className="bm-del"
                aria-label={`移除收藏 ${b.name}`}
                onClick={(e) => {
                  e.stopPropagation()
                  onRemoveBookmark(b.path)
                }}
                title="移除收藏"
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          ))}
        </section>
      )}

      <section className="side-section">
        <div className="side-title-row">
          <div className="side-title">文件夹</div>
          <button className="side-add" onClick={onAddFolder} title="添加文件夹到侧栏" aria-label="添加文件夹">
            <Icon name="plus" size={14} />
          </button>
        </div>
        {roots.length === 0 ? (
          <div className="side-empty">
            <Icon name="folder" size={22} />
            <div>还没有打开文件夹</div>
            <div className="side-empty-sub">点「打开文件夹」，或直接把文件夹拖进窗口</div>
          </div>
        ) : (
          roots.map((r) => (
            <Node
              key={r.path}
              name={r.name}
              path={r.path}
              depth={0}
              currentPath={currentPath}
              onNavigate={onNavigate}
              defaultOpen
            />
          ))
        )}
      </section>
    </aside>
  )
}
