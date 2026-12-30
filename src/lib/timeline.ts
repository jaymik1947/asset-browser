import { naturalCompare } from './fs'
import type { FlipSnapshot } from './flip'
import type { Entry, SortDir } from './types'

export type ViewMode = 'grid' | 'month' | 'year'

export interface ZoomAnchor {
  entryId: string
  clientX?: number | null
  offsetY: number
  ratioY: number
  seq: number
  flip?: FlipSnapshot | null
}

export interface TimelineSection {
  key: string
  year: number
  month: number
  label: string
  subLabel?: string
  items: Entry[]
}

export interface TimelineData {
  dirs: Entry[]
  months: TimelineSection[]
  years: TimelineSection[]
  orderedFiles: Entry[]
}

const UNKNOWN_KEY = 'unknown'

export function monthKeyOf(mtime: number): string {
  if (!mtime || mtime <= 0) return UNKNOWN_KEY
  const d = new Date(mtime)
  const y = d.getFullYear()
  const m = d.getMonth() + 1
  if (!Number.isFinite(y) || y <= 0) return UNKNOWN_KEY
  return `${y}-${String(m).padStart(2, '0')}`
}

export function buildTimeline(items: Entry[], dir: SortDir): TimelineData {
  const dirs: Entry[] = []
  const monthMap = new Map<string, TimelineSection>()
  const d = new Date(0)

  for (let i = 0; i < items.length; i++) {
    const e = items[i]
    if (e.kind === 'dir') {
      dirs.push(e)
      continue
    }

    let key = UNKNOWN_KEY
    let year = 0
    let month = 0
    if (e.mtime > 0) {
      d.setTime(e.mtime)
      const y = d.getFullYear()
      const m = d.getMonth() + 1
      if (Number.isFinite(y) && y > 0) {
        year = y
        month = m
        key = `${y}-${String(m).padStart(2, '0')}`
      }
    }

    let bucket = monthMap.get(key)
    if (!bucket) {
      bucket = {
        key,
        year,
        month,
        label: year > 0 ? `${year}年${month}月` : '未知日期',
        items: [],
      }
      monthMap.set(key, bucket)
    }
    bucket.items.push(e)
  }

  const cmpItem = (a: Entry, b: Entry) => {
    const diff = a.mtime - b.mtime
    if (diff !== 0) return dir === 'asc' ? diff : -diff
    return naturalCompare(a.name, b.name)
  }

  const months = [...monthMap.values()]
  months.sort((a, b) => {
    if (a.year === 0 && b.year !== 0) return 1
    if (b.year === 0 && a.year !== 0) return -1
    if (a.year !== b.year) return dir === 'asc' ? a.year - b.year : b.year - a.year
    return dir === 'asc' ? a.month - b.month : b.month - a.month
  })

  for (const m of months) {
    m.items.sort(cmpItem)
  }

  const yearMap = new Map<string, { section: TimelineSection; monthCount: number }>()
  for (const m of months) {
    const yKey = m.year > 0 ? String(m.year) : UNKNOWN_KEY
    let entry = yearMap.get(yKey)
    if (!entry) {
      entry = {
        section: {
          key: yKey,
          year: m.year,
          month: 0,
          label: m.year > 0 ? `${m.year}年` : '未知日期',
          items: [],
        },
        monthCount: 0,
      }
      yearMap.set(yKey, entry)
    }
    entry.monthCount += 1
    for (let i = 0; i < m.items.length; i++) {
      entry.section.items.push(m.items[i])
    }
  }

  const years: TimelineSection[] = [...yearMap.values()].map(({ section, monthCount }) => {
    if (section.year > 0) section.subLabel = `${monthCount} 个月`
    return section
  })

  const orderedFiles: Entry[] = []
  for (const m of months) {
    for (let i = 0; i < m.items.length; i++) {
      orderedFiles.push(m.items[i])
    }
  }

  return { dirs, months, years, orderedFiles }
}
