/**
 * 对照里的路径（add-platform-progress D1）：点路径和 `[]`，没有表达式。`a.b` 往里取，`a[]` 把列表摊开，
 * `a[].b` 取列表里每一项的 `b`。
 */

const SEGMENT = '[^.\\[\\]\\u0000-\\u001f\\u007f-\\u009f]+(?:\\[\\])?'
export const PATH_RE = new RegExp(`^${SEGMENT}(?:\\.${SEGMENT})*$`)

/** 路径经过的地方不是该有的样子（例如要往文字里取字段、要摊开的不是列表）。 */
export class PathMismatch extends Error {}

/**
 * 按路径取出全部的值；空路径是整份。只认对象自己的字段。
 * 途中没有值时：`strict` 为 true 算对不上；否则不带 `[]` 的得到一个 undefined，要摊开的得到零个。
 */
export function valuesAt(root: unknown, path: string, strict = false): unknown[] {
  let values = [root]
  for (const segment of path === '' ? [] : path.split('.')) {
    const spread = segment.endsWith('[]')
    const key = spread ? segment.slice(0, -2) : segment
    values = values.map((v) => {
      if (v === undefined || v === null) return undefined
      if (typeof v !== 'object' || Array.isArray(v)) throw new PathMismatch()
      return Object.hasOwn(v, key) ? (v as Record<string, unknown>)[key] : undefined
    })
    if (strict && values.some((v) => v === undefined || v === null)) throw new PathMismatch()
    if (spread) {
      values = values.flatMap((v) => {
        if (v === undefined || v === null) return []
        if (!Array.isArray(v)) throw new PathMismatch()
        return v
      })
    }
  }
  return values
}

/** 事项列表：路径指到的每一处都必须真是列表，缺了或是别的东西都算对不上，不当成没有事项。 */
export function listAt(root: unknown, path: string): unknown[] {
  const found = valuesAt(root, path, true)
  if (path.endsWith('[]')) return found
  return found.flatMap((v) => {
    if (!Array.isArray(v)) throw new PathMismatch()
    return v
  })
}
