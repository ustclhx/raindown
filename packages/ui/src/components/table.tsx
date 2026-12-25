/** @jsxImportSource react */
import type { ReactNode } from 'react'
import { cn } from '../cn.ts'

export interface TableProps {
  /** 这张表是什么，读屏用。 */
  label: string
  className?: string
  /** `TableHeader` 和 `TableBody`。 */
  children: ReactNode
}

/** 表格。比屏幕宽时在自己的框里左右滚动，不撑宽页面。 */
export function Table({ label, className, children }: TableProps) {
  return (
    <section
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: 能滚动的框要能用键盘滚
      tabIndex={0}
      data-slot="table"
      className={cn(
        'w-full min-w-0 overflow-x-auto rounded-card bg-card shadow-card focus-ring',
        className,
      )}
    >
      <table className="w-full border-collapse text-left text-body text-foreground">
        {children}
      </table>
    </section>
  )
}

/** 表头，里面放一个 `TableRow`。 */
export const TableHeader = ({ children }: { children: ReactNode }) => (
  <thead className="border-b border-border">{children}</thead>
)

/** 表格的内容。 */
export const TableBody = ({ children }: { children: ReactNode }) => (
  <tbody className="divide-y divide-border">{children}</tbody>
)

/** 一行。 */
export const TableRow = ({ children }: { children: ReactNode }) => <tr>{children}</tr>

interface CellProps {
  /** 数字列：靠右、等宽数字。 */
  numeric?: boolean
  className?: string
  children?: ReactNode
}

/** 列名。 */
export const TableHead = ({ numeric, className, children }: CellProps) => (
  <th
    scope="col"
    className={cn(
      'px-4 py-2 text-note font-medium whitespace-nowrap text-muted-foreground',
      numeric && 'text-right',
      className,
    )}
  >
    {children}
  </th>
)

/** 一格。 */
export const TableCell = ({ numeric, className, children }: CellProps) => (
  <td className={cn('px-4 py-3 align-top', numeric && 'text-right tabular-nums', className)}>
    {children}
  </td>
)
