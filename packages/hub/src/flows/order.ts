import type { FlowStep } from '@raindown/core'

/** 步骤的先后只由 `after` 定；写在文件里的次序不算。 */

/** 从上到下一行一行：前面没有的在第一行，其余在它最靠下的上游的下一行。绕成圈、接不上的放最后。 */
export function rowsOf(steps: readonly FlowStep[]): FlowStep[][] {
  const rows: FlowStep[][] = []
  const placed = new Set<string>()
  let left = [...steps]
  while (left.length > 0) {
    const ready = left.filter((s) => (s.after ?? []).every((id) => placed.has(id)))
    const row = ready.length > 0 ? ready : left
    rows.push(row)
    for (const s of row) placed.add(s.id)
    left = left.filter((s) => !row.includes(s))
  }
  return rows
}
export const inOrder = (steps: readonly FlowStep[]): FlowStep[] => rowsOf(steps).flat()

/** 最后一步：没有谁接着它的那一步。能存的工作流恰好有一个。 */
export const lastStep = (steps: readonly FlowStep[]): FlowStep =>
  steps.find((s) => !steps.some((x) => x.after?.includes(s.id))) as FlowStep
