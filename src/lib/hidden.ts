/**
 * 隐藏后缀名匹配。
 * 普通后缀是精确匹配；带 `*` / `?` 的按通配符匹配（如 `c4d@*` 匹配 c4d@ 后面任意内容）。
 * 统一小写比较，因为后端给的 ext 一定是小写。
 */

function escapeRe(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

export function compileHidden(patterns: string[]): (ext: string) => boolean {
  const exact = new Set<string>()
  const globs: RegExp[] = []
  for (const raw of patterns) {
    let p = raw.trim().toLowerCase().replace(/^\./, '')
    if (!p) continue
    // *.tmp 和 tmp 是一回事，用户习惯怎么写都行
    if (p.startsWith('*.')) p = p.slice(2)
    if (!/[*?]/.test(p)) {
      exact.add(p)
      continue
    }
    const src = escapeRe(p).replace(/\*/g, '.*').replace(/\?/g, '.')
    globs.push(new RegExp(`^${src}$`))
  }
  if (exact.size === 0 && globs.length === 0) return () => false
  return (ext: string) => exact.has(ext) || globs.some((re) => re.test(ext))
}

/** 把设置面板里的文本拆成规则数组：英文/中文逗号、分号、空白都算分隔符 */
export function parseHiddenExts(text: string): string[] {
  const list = text
    .split(/[,，;；\s]+/)
    .map((x) => x.trim().replace(/^\./, '').toLowerCase())
    .filter(Boolean)
  return [...new Set(list)]
}
