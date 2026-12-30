import { impactSeen, type PlaybookImpact } from '../kb/impact.ts'
import type { Result } from '../result.ts'

/** 改一页在用的做法时，命令行带上看到的是哪一版影响（add-playbook-flows F3）。 */
export const impactParam = impactSeen
  .optional()
  .meta({ description: '改的做法有地方在用时才要：上一次给出的影响编号，影响变了就不写入' })

/** 没写入是因为影响没看过或变了：接一句怎么照着再运行。 */
export function withImpactHint<T>(r: Result<T>): Result<T> {
  if (r.ok || r.error.code !== 'impact_changed') return r
  const { impact } = r.error.details as { impact: PlaybookImpact | null }
  const how =
    impact === null
      ? '同意就去掉 --impact 再运行一次'
      : `同意就再运行一次，加上 --impact ${impact.seen}`
  return { ok: false, error: { ...r.error, message: `${r.error.message}\n${how}` } }
}
