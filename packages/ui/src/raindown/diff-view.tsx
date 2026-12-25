import { cn } from '../cn.ts'

export interface DiffRow {
  op: 'add' | 'del' | 'same'
  /** 这一行的原文，不可见字符已写成看得出来的样子。 */
  text: string
  /** 文件到这一行就结束，末尾没有换行。 */
  noEol: boolean
}

const OPS = {
  add: { mark: '+', says: '加上：', where: '改后', look: cn('text-done-text') },
  del: { mark: '−', says: '删掉：', where: '原来', look: cn('text-destructive line-through') },
  same: { mark: '', says: '没变：', where: '这里', look: cn('text-foreground') },
} as const

/** 逐行差异：加的、删的除颜色外还有行首记号、删除线和读屏文字。`label` 是哪个文件，读屏用。 */
export function DiffView({ rows, label }: { rows: DiffRow[]; label: string }) {
  return (
    <section
      aria-label={label}
      data-section="diff"
      className="min-w-0 rounded-card bg-card py-2 font-mono text-note text-foreground shadow-card"
    >
      {rows.length === 0 ? <p className="px-4 py-1 text-muted-foreground">（全文是空的）</p> : null}
      {rows.map((r, i) => {
        const { mark, says, where, look } = OPS[r.op]
        return (
          <div key={i} data-op={r.op} className="flex gap-2 px-4 py-0.5">
            <span aria-hidden="true" className="w-2 shrink-0 text-muted-foreground select-none">
              {mark}
            </span>
            <span className="sr-only">{says}</span>
            <span className="min-w-0 flex-1">
              <code className={cn('wrap-anywhere whitespace-pre-wrap', look)}>{r.text || ' '}</code>
              {r.noEol ? (
                <span data-no-eol="" className="block font-sans text-muted-foreground">
                  ↑ {where}到这一行就结束（末尾没有换行，一般不影响使用）
                </span>
              ) : null}
            </span>
          </div>
        )
      })}
    </section>
  )
}
