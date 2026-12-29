import { afterAll, beforeAll, expect, test } from 'bun:test'
import { raindownPaths } from '@raindown/core'
import { stringify } from 'yaml'
import { openLedger } from '../src/ledger/store.ts'
import { oldSpecTask, specPage } from './brain-pages.ts'
import {
  AA,
  BB,
  callMsg,
  type EntryHub,
  type RpcDoc,
  roleSecret,
  startEntryHub,
  toolDoc,
} from './mcp-entry-fixtures.ts'
import { cleanRoots } from './roles-fixtures.ts'

/**
 * 经网络入口、真实中枢核对"不用再读"（role-session "领到的任务说明不超过 8 KB"）：约定里的限制、
 * 换手留言与退回原因的末句，要么就在领取的返回里，要么照提示去读就能读到。
 */

const WS = 'ws/demo'
const RESTRICTION = '只交脱敏后的摘要，不要带上原话'
const roots: string[] = []
let h: EntryHub
/** 自己写说明的约定只有升级前有；这两张是那时开的。 */
let short: string
let long: string

beforeAll(async () => {
  h = await startEntryHub(roots, {
    beforeStart: async (home) => {
      const spec = (description: string) =>
        stringify({
          title: '摘要',
          description,
          fields: [{ name: 'output', label: '摘要', type: 'text', max_length: 2000 }],
          checks: [
            { checker: 'required_fields', params: { fields: ['output'] } },
            { checker: 'human_confirm' },
          ],
        })
      specPage({ home, workspace: WS }, 'digest', spec(RESTRICTION))
      const ledger = await openLedger(raindownPaths(home).ledgerDb)
      short = oldSpecTask(ledger, 'digest', spec(RESTRICTION), WS).id
      long = oldSpecTask(ledger, 'long', spec(`${'说'.repeat(480)}。${RESTRICTION}`), WS, {
        goal: '目'.repeat(4000),
        context: Array.from({ length: 20 }, () => '文'.repeat(500)),
      }).id
      ledger.close()
    },
  })
}, 60_000)
afterAll(async () => {
  await h?.hub.stop()
  cleanRoots(roots)
})

const call = async (cred: number, name: string, args: Record<string, unknown>): Promise<RpcDoc> => {
  const doc = toolDoc((await h.rpc(callMsg(name, args), { token: roleSecret(cred) })).json())
  if (doc.isError) throw new Error(JSON.stringify(doc.body))
  return doc.body.data
}
const user = async (path: string, body: unknown): Promise<RpcDoc> => {
  const r = await h.user(path, body)
  if (r.status >= 300) throw new Error(JSON.stringify(r.body))
  return r.body.data
}
const newTask = async (over: Record<string, unknown>): Promise<string> =>
  (await user('/v1/delivery-tasks', { goal: '按约定整理文档', workspace: WS, ...over })).task.id

test('约定的说明里有限制：领取就看得到，不用再读', async () => {
  const { brief } = await call(AA, 'task_claim', { id: short })
  expect(brief.deliverable.description).toBe(RESTRICTION)
  expect(brief.more).toContain('不用再读')
}, 30_000)

test('约定的说明放不下：照提示读合同能读到限制', async () => {
  const id = long
  const { brief } = await call(AA, 'task_claim', { id })
  // 说明放下了就看得到，放不下就指向合同；两种都不能丢了限制。
  expect(brief.more).not.toContain('不用再读')
  expect(brief.more).toContain('section=contract')
  const contract = await call(AA, 'task_show', { id, section: 'contract' })
  expect(contract.deliverable.spec.description).toContain(RESTRICTION)
}, 30_000)

test('换手留言与退回原因的末句被截掉：不说不用再读，照提示读历史能读到', async () => {
  const id = await newTask({ playbook: 'digest' })
  const first = await call(AA, 'task_claim', { id })
  await user(`/v1/tasks/${id}/handoff`, {
    mode: 'reassign',
    to: 'bb',
    seen_claim_id: first.claim.claim_id,
    stop_confirmed: true,
    note: `${'前情'.repeat(200)}。末句：请勿发布`,
  })
  const taken = await call(BB, 'task_claim', { id })
  const check = async (brief: RpcDoc, tail: string) => {
    expect(JSON.stringify(brief)).not.toContain(tail)
    expect(brief.more).not.toContain('不用再读')
    expect(brief.more).toContain('没放全：全部记录用 section=history')
    const history = await call(BB, 'task_show', { id, section: 'history' })
    expect(JSON.stringify(history)).toContain(tail)
  }
  await check(taken.brief, '请勿发布')
  await call(BB, 'kb_get', { id: 'skills/digest', task: id })
  const report = await call(BB, 'raindown_report', {
    id,
    claim_id: taken.claim.claim_id,
    status: 'ready',
    summary: '写好了',
    fields: { output: '一页摘要' },
  })
  await user(`/v1/tasks/${id}/return`, {
    submission_id: report.submission.submission_id,
    reason: `${'还差一点'.repeat(100)}。末句：勿公开`,
  })
  await check((await call(BB, 'task_claim', { id })).brief, '勿公开')
}, 30_000)
