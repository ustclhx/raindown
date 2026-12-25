import { cn, type DiffRow, DiffView, Disclosure } from '@raindown/ui'
import type { FC, ReactNode } from 'react'

/** bot 各页共用的几个小部件：文件名、命令、一行一条的列表、一个文件的改动。 */

/** 文件名、文件夹、标识：等宽字，太长就换行。 */
export const Path: FC<{ children: ReactNode }> = ({ children }) => (
  <code className="font-mono wrap-anywhere">{children}</code>
)

/** 要抄到终端里的一条命令，太长时只有它自己左右滚动。 */
export const Command: FC<{ children: string }> = ({ children }) => (
  <pre
    // biome-ignore lint/a11y/noNoninteractiveTabindex: 能滚动的框要能用键盘滚
    tabIndex={0}
    className="overflow-x-auto rounded-control bg-muted px-4 py-3 font-mono text-note text-foreground focus-ring"
  >
    {children}
  </pre>
)

/** 一行一条的列表，每条用 `Row`。 */
export const Rows: FC<{ children: ReactNode }> = ({ children }) => (
  <ul className="flex min-w-0 flex-col divide-y divide-border overflow-hidden rounded-card bg-card text-body text-foreground shadow-card">
    {children}
  </ul>
)

/** 一条；`linked` 时里面放一个 `coverLink`，整行都能点。 */
export const Row: FC<{
  linked?: boolean
  children: ReactNode
  [data: `data-${string}`]: unknown
}> = ({ linked = false, children, ...data }) => (
  <li
    className={cn(
      'relative flex min-w-0 flex-col gap-1 px-4 py-3 wrap-anywhere',
      linked && 'hover:bg-muted sm:flex-row sm:items-center sm:gap-4',
    )}
    {...data}
  >
    {children}
  </li>
)

export const coverLink = cn(
  'text-foreground no-underline focus-ring -outline-offset-2 after:absolute after:inset-0',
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
