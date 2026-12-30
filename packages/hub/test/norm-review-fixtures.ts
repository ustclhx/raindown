import { writeKnowledge } from '@raindown/core'
import { stringify } from 'yaml'
import { normHeaderOf } from '../../core/test/helpers.ts'
import { readPages } from './brain-pages.ts'
import { deliveryEnv, type Env, type ResponseJson, WS } from './delivery-fixtures.ts'
import { stepClock } from './ledger-helpers.ts'

/** 一条规范的全文；生效日期早于夹具的时钟。 */
export const normText = (over: Record<string, unknown> = {}, body = '交之前自己先看一遍。') =>
  `---\n${stringify(normHeaderOf({ effective_on: '2026-10-01', ...over }))}---\n${body}\n`
export const reviewedBy = (reviewer: string) => ({ check: { reviewer } })

/** 做的人、另一个同项目的角色、两个复核角色、两个能读外部内容的角色。 */
export const [DOER, OTHER, EDITOR, LEGAL, SCOUT, RANGER] = [2, 3, 21, 22, 23, 24] as const
const reviewer = (n: number, over: Record<string, unknown> = {}) => ({
  file: { name: `复核 ${n}`, kind: 'automated' as const, workspaces: [WS], ...over },
  creds: [n],
})

export type NormBench = Awaited<ReturnType<typeof normBench>>

/**
 * 规范复核的测试环境（add-playbook-pages 第 3 组）：`norms` 是规范标识（不带 `norms/`）到由谁核。
 */
export async function normBench(
  envs: Env[],
  norms: Record<string, string | null>,
  opts: Parameters<typeof deliveryEnv>[0] = {},
) {
  // 秒数不自己走：到没到时间由测试定。
  const clock = stepClock(Date.parse('2026-10-24T00:00:00.000Z'), 1)
  const e = await deliveryEnv({
    roles: true,
    reactor: true,
    clock,
    extraRoles: {
      editor: reviewer(EDITOR, { claim_minutes: 60 }),
      legal: reviewer(LEGAL, { claim_minutes: 120 }),
      scout: reviewer(SCOUT, { reads_external: true }),
      ranger: reviewer(RANGER, { reads_external: true }),
    },
    ...opts,
  })
  envs.push(e)
  const save = async (id: string, by: string | null, body?: string) =>
    e.must(
      await writeKnowledge(
        e.home,
        { id: `norms/${id}`, content: normText(by === null ? {} : reviewedBy(by), body) },
        { actor: 'user' },
      ),
    )
  for (const [id, by] of Object.entries(norms)) await save(id, by)
  let keys = 0
  const must = (r: { body: ResponseJson }) => {
    if (r.body.ok !== true) throw new Error(JSON.stringify(r.body))
    return r.body.data
  }
  const claim = async (n: number, id: string): Promise<string> =>
    must(await e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})).claim.claim_id
  const report = (n: number, id: string, claim_id: string, body: Record<string, unknown>) =>
    e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, {
      claim_id,
      idempotency_key: `k-${++keys}`,
      ...body,
    })
  const submit = (n: number, id: string, claim_id: string, output = '见共享文档第三节') =>
    report(n, id, claim_id, { status: 'ready', summary: '写好了', fields: { output } })
  /** 核这张任务、还没结束的复核编号，按角色。 */
  const open = (id: string): Record<string, string> =>
    Object.fromEntries(e.store.openNormReviews(id).map((r) => [r.role, r.id]))
  const answers = (picks: readonly (readonly [string, string])[]) =>
    Object.fromEntries(
      picks.flatMap(([result, reason], i) => [
        [`n${i + 1}_result`, result],
        [`n${i + 1}_reason`, reason],
      ]),
    )
  return {
    e,
    save,
    must,
    claim,
    report,
    submit,
    open,
    answers,
    /** 建一张、做的人交上来；返回任务、领取和回执。 */
    async sent(over: Record<string, unknown> = {}) {
      const task = (await e.create({ owner_sign_off: false, ...over })).id
      const claim_id = await claim(DOER, task)
      readPages(e.store, task)
      const got = must(await submit(DOER, task, claim_id))
      return { task, claim_id, receipt: got.submission as ResponseJson }
    },
    /** 复核角色领走它那张、交结论。 */
    async judge(n: number, id: string, picks: readonly (readonly [string, string])[]) {
      const claim_id = await claim(n, id)
      return report(n, id, claim_id, { status: 'ready', summary: '核过了', fields: answers(picks) })
    },
    status: (id: string) => e.store.getTask(id)?.status,
    settle(id: string) {
      const sub = e.store.taskSubmissions(id).at(-1)?.submission_id ?? ''
      return e.store.submissionSettlement(id, sub)
    },
    returns: (id: string) =>
      e.events(id).flatMap((ev) => (ev.type === 'task.returned' ? [ev] : [])),
    async inbox() {
      await e.reactor?.idle()
      return e.store.listInboxItems({ state: 'open', limit: -1 })
    },
    stage: async (id: string) => (await e.show(id)).task.stage,
  }
}
