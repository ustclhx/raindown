import { fail, ok, type Result } from '@raindown/core'

/** 同一个重发号开过的那一次。 */
export interface PriorStart {
  run_id: string
  page: string
  ask: string
  /** 当时看的是哪一版；升级前开始的没有。 */
  seen?: string
}

/** 整个请求都一样才是同一次，不然报冲突并写明原来那次；没带看过的版本的，不比这一项。开始和建任务都用它。 */
export const sameStart = (
  prior: PriorStart,
  want: { page: string | undefined; ask: string; seen: string | undefined },
): Result<{ run_id: string; created: false }> =>
  prior.page === want.page &&
  prior.ask === want.ask.trim() &&
  (want.seen === undefined || want.seen === prior.seen)
    ? ok({ run_id: prior.run_id, created: false })
    : fail(
        'failure',
        'idempotency_conflict',
        '这个重发号已经开过一次运行，这次的内容或看过的版本不一样，没有开；要另开一次请换一个号',
        { run_id: prior.run_id },
      )
