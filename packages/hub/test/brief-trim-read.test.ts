import { afterEach, expect, test } from 'bun:test'
import {
  BRIEF_MAX_BYTES,
  type BriefExtra,
  type EventOf,
  jsonBytes,
  leastBriefApproval,
} from '@raindown/core'
import { normHeaderOf, skillHeaderOf, writeKbFile } from '../../core/test/helpers.ts'
import { joinDeliveryHooks } from '../src/delivery/hooks.ts'
import { deliveryEnv, type Env, WS } from './delivery-fixtures.ts'
import { commitBrain } from './kb-diff-fixtures.ts'

/**
 * 说明放不下、规范和技能让位以后，照 `more` 开头那句话真的读得全（add-conversation 5.1b）：
 * 真实知识库、角色凭据，领取、读合同、读技能都从接口走。
 */
const BOT2 = 3
const envs: Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

test('照那句话用 section=contract 读得到全部规范，用 kb_get 带任务编号读得到技能；固定的副本不变', async () => {
  let extra: BriefExtra | null = null
  const e = await deliveryEnv({
    roles: true,
    hooks: { ...joinDeliveryHooks(), briefExtra: () => extra },
  })
  envs.push(e)
  const text = (n: number) => `第 ${n} 条要写明的事：${'𠮷'.repeat(150)}`
  for (const n of [1, 2, 3])
    writeKbFile(
      e.home,
      `norms/rule-${n}.md`,
      normHeaderOf({ title: `规范 ${n}`, workspace: WS, effective_on: '2026-01-01' }),
      `${text(n)}\n`,
    )
  for (const name of ['first', 'second'])
    writeKbFile(
      e.home,
      `skills/${name}/SKILL.md`,
      skillHeaderOf(name, { metadata: { workspace: WS } }),
      `${name} 的做法\n`,
    )
  await commitBrain(e)
  const task = await e.create({
    goal: '目'.repeat(3900),
    assignee: 'bot2',
    skills: ['first', 'second'],
  })
  const created = () => JSON.stringify(e.store.taskEvents(task.id)[0])
  const before = created()
  const { knowledge } = (e.store.taskEvents(task.id)[0] as EventOf<'task.created'>).payload
  expect([knowledge?.norms.length, knowledge?.skills.length]).toEqual([3, 2])

  extra = { approval: leastBriefApproval([]), notes: { unread: ['𠮷'.repeat(900)] } }
  const claimed = await e.roleCall(BOT2, 'POST', `/v1/tasks/${task.id}/claim`, {})
  expect(claimed.status).toBe(200)
  const { brief } = claimed.body.data
  expect(jsonBytes(brief)).toBeLessThanOrEqual(BRIEF_MAX_BYTES)
  expect(brief.notes).toEqual(extra.notes)
  expect(brief.approval).toEqual(extra.approval)
  expect(brief.more).toMatch(
    /^还有 [1-3] 条规范和2 项技能没列全。先用 task_show 的 section=contract /,
  )
  expect(created()).toBe(before)

  const contract = await e.roleCall(BOT2, 'GET', `/v1/tasks/${task.id}?section=contract`)
  const read = contract.body.data.knowledge
  expect(read.norms.map((n: { text: string }) => n.text.trim())).toEqual([1, 2, 3].map(text))
  expect(read.skills.map((s: { id: string }) => s.id)).toEqual(['skills/first', 'skills/second'])
  for (const { id } of read.skills) {
    const got = await e.roleCall(BOT2, 'POST', '/v1/kb/get', { id, task: task.id })
    expect([got.status, got.body.data.body.trim()]).toEqual([
      200,
      `${id.slice('skills/'.length)} 的做法`,
    ])
  }

  // 没有另加的一段，就都列着。
  extra = null
  const plain = await e.roleCall(BOT2, 'GET', `/v1/tasks/${task.id}`)
  expect(plain.body.data.more).not.toContain('没列全')
  expect(plain.body.data.norms.items).toHaveLength(3)
}, 30_000)
