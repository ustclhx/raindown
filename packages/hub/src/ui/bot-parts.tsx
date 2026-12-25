import { type DiffRow, DiffView, Disclosure } from '@raindown/ui'
import type { FC, ReactNode } from 'react'

/** bot 各页共用的几个小部件：文件名、一个文件的改动。 */

/** 文件名、文件夹、标识：等宽字，太长就换行。 */
export const Path: FC<{ children: ReactNode }> = ({ children }) => (
  <code className="font-mono wrap-anywhere">{children}</code>
)

/** 几个文件名，一行一个。 */
export const Paths: FC<{ paths: readonly string[] }> = ({ paths }) => (
  <ul className="flex min-w-0 flex-col gap-1">
    {paths.map((p) => (
      <li key={p} className="min-w-0">
        <Path>{p}</Path>
      </li>
    ))}
  </ul>
)

const Hunks: FC<{ hunks: readonly DiffRow[][]; label: string }> = ({ hunks, label }) => (
  <div className="flex min-w-0 flex-col gap-2">
    {hunks.map((rows, i) => (
      <div key={i} className="flex min-w-0 flex-col gap-2">
        {i > 0 ? <p className="text-note text-muted-foreground">⋯ 中间没变的行省略了</p> : null}
        <DiffView rows={rows} label={label} />
      </div>
    ))}
  </div>
)

/** 多过这么多行就先收起来，免得一个长文件把后面的都挤到很远。 */
const OPEN_ROWS = 24

/** 一个文件的逐行差异；`summary` 给了时，长的收起来只露出这一行。 */
export const Changes: FC<{ hunks: readonly DiffRow[][]; label: string; summary?: string }> = ({
  hunks,
  label,
  summary,
}) => {
  if (hunks.length === 0) return null
  const body = <Hunks hunks={hunks} label={label} />
  return summary !== undefined && hunks.flat().length > OPEN_ROWS ? (
    <Disclosure summary={summary}>{body}</Disclosure>
  ) : (
    body
  )
}
