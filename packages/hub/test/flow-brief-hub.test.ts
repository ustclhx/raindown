import { expect, test } from 'bun:test'
import {
  BRIEF_MAX_BYTES,
  BRIEF_MORE_SHEETS,
  type FlowDefinition,
  jsonBytes,
  utf8Bytes,
} from '@raindown/core'
import { normHeaderOf, skillHeaderOf, writeKbFile } from '../../core/test/helpers.ts'
import { filledIn, flowBench, type Person } from './flow-hub-fixtures.ts'
import { commitBrain } from './kb-diff-fixtures.ts'

/**
 * 给 bot 的说明放不放得下（add-flows 4.2b、4.6）：建单前先试排，跑起来以后规范变长也照样建、说明不超过整包上限、
 * 照那句话读得全。真知识库、真账本，角色带自己的凭据来。
 */

const APP = 'ws/demo-app'
const id = (n: number) => `demo-${n}-${'w'.repeat(24)}`.slice(0, 24)
const WRITERS = Array.from({ length: 8 }, (_, i) => id(i + 1))
const [LEAD, REVIEWER] = [id(9), id(10)]
const people = Object.fromEntries(
  [...WRITERS, LEAD, REVIEWER].map((p, i): [string, Person] => [
    p,
    { name: `示例${i + 1}`, model: `model-${i + 1}` },
  ]),
)
const fresh = flowBench([APP], people)
type Hub = Awaited<ReturnType<typeof fresh>>

/** 八份汇合；`least` 是最少几份。 */
const eight = (least: number, over: Partial<FlowDefinition> = {}) => {
  const def = filledIn(
    'three-drafts',
    { writer: WRITERS, lead: [LEAD], reviewer: [REVIEWER] },
    { limits: { hours: 24, parallel: 8 }, ...over },
  )
  const merge = def.steps.find((s) => s.id === 'merge') as { at_least?: number }
  merge.at_least = least
  return def
}
async function attempt(h: Hub, def: FlowDefinition, ask: string) {
  const known = await h.service.get(APP, def.id)
  const saved = known.ok ? known : await h.service.save(APP, def, null)
  if (!saved.ok) throw new Error(saved.error.message)
  const { version } = saved.data
  return h.service.start({
    workspace: APP,
    flow: def.id,
    version,
    ask,
    key: `k-${h.store.seq()}-${ask.length}`,
  })
}
const problemsOf = (r: Awaited<ReturnType<typeof attempt>>) =>
  r.ok
    ? []
    : (r.error.details as { problems: { at: string; code: string; message: string }[] }).problems

/** 把项目规范写满一节，再加两个技能。 */
async function longNorms(h: Hub) {
  const text = (n: number) => `第 ${n} 条要写明的事：${'𠮷'.repeat(200)}`
  for (const n of [1, 2, 3])
    writeKbFile(
      h.home,
      `norms/rule-${n}.md`,
      normHeaderOf({ title: `规范 ${n}`, workspace: APP, effective_on: '2026-01-01' }),
      `${text(n)}\n`,
    )
  writeKbFile(
    h.home,
    'skills/first/SKILL.md',
    skillHeaderOf('first', { metadata: { workspace: APP } }),
    'first 的做法\n',
  )
  await commitBrain(h)
  return text
}

test('八份汇合：摘要各 300 字、开跑时写满 1000 字，整包放得下，八份的作者和编号都在，写的话一字不缺', async () => {
  const h = await fresh()
  const ask = '话'.repeat(1000)
  const run = await h.start(APP, eight(8), ask)
  for (const n of WRITERS.keys())
    await h.submit(run, 'draft', n + 1, {
      summary: '摘'.repeat(300),
      fields: { unsure: '没'.repeat(300) },
    })
  const { data } = await h.claim(run, 'merge')
  const { brief } = data
  expect(jsonBytes(brief)).toBeLessThanOrEqual(BRIEF_MAX_BYTES)
  expect(brief.flow.owner).toBe(ask)
  const sheets = h.sheetsOf(run, 'draft')
  for (const [n, who] of WRITERS.entries())
    expect(brief.flow.from[n]).toStartWith(`${who} ${sheets[n]} `)
  expect(brief).not.toHaveProperty('flow.missing')
  expect(brief.more).toContain(BRIEF_MORE_SHEETS)
})

test('能放下的最长一句：正好放得下的能开，多一个字节就不开，写明至少再短几个字；最坏时说明仍不超', async () => {
  const h = await fresh({ knowledge: undefined })
  const def = eight(1)
  /** 正好这么多字节，四字节的字在前，不超过 1000 个字。 */
  const words = (bytes: number) => '𠮷'.repeat(Math.floor(bytes / 4)) + 'x'.repeat(bytes % 4)
  const limit = 4 * 1000 - 12
  let [low, high] = [1, limit]
  expect(problemsOf(await attempt(h, def, words(limit)))).toMatchObject([
    { at: 'ask', code: 'too_long' },
  ])
  // 放得下的会真的开跑，开了就停掉，免得占满。
  const fits = async (bytes: number) => {
    const r = await attempt(h, def, words(bytes))
    if (r.ok) await h.decide(r.data.run_id, { op: 'stop' })
    return r.ok ? null : problemsOf(r)
  }
  const seq = h.store.seq()
  await fits(limit)
  expect(h.store.seq()).toBe(seq)
  while (low < high) {
    // 一天开跑的位置数有上限，每次换到第二天。
    h.clock.time += 24 * 3_600_000
    const mid = Math.ceil((low + high) / 2)
    if ((await fits(mid)) === null) low = mid
    else high = mid - 1
  }
  h.clock.time += 24 * 3_600_000
  const [over] = (await fits(low + 1)) ?? []
  expect(over).toMatchObject({ at: 'ask', code: 'too_long' })
  expect(over?.message).toMatch(/至少再短 1 个字$/)

  // 用这一句开跑；八份里七份没成、原因写满，规范又变长：说明不超，话一字不缺，谁缺席都在。
  const run = await h.start(APP, def, words(low))
  await longNorms(h)
  const held = await Promise.all(WRITERS.map((_, n) => h.claim(run, 'draft', n + 1)))
  for (const { role, task } of held.slice(1))
    await h.good(
      h.report(role, task, { status: 'failed', summary: '不成', reason: '原因'.repeat(200) }),
    )
  await h.submit(run, 'draft', 1, { summary: '摘'.repeat(300) })
  const merge = await h.claim(run, 'merge')
  // 做到一半问过、答过，置顶多出来的也放得下。
  const ask = { ...h.question, question: '问'.repeat(500) }
  await h.good(h.report(LEAD, merge.task, ask))
  const block_seq = h.store.taskEvents(merge.task).findLast((e) => e.type === 'task.blocked')?.seq
  await h.good(
    h.user('POST', `/v1/tasks/${merge.task}/reply`, { text: '答'.repeat(500), block_seq }),
  )
  const { data } = await h.claim(run, 'merge')
  const { brief } = data
  expect(jsonBytes(brief)).toBeLessThanOrEqual(BRIEF_MAX_BYTES)
  expect(brief.flow.owner).toBe(words(low))
  expect(utf8Bytes(brief.flow.owner)).toBe(low)
  // 放得最满的时候，全文怎么读那一句也在。
  expect(brief.more).toContain(BRIEF_MORE_SHEETS)
  expect(brief.flow.missing.map((m: string) => m.split(' ')[0])).toEqual(WRITERS.slice(1))
  expect(brief.flow.from[0]).toStartWith(`${WRITERS[0]} ${h.sheetsOf(run, 'draft')[0]}`)
}, 60_000)

test('缺席的原因最先缩，谁缺席都在；没放全就写明去哪里读，读得到；放得下就一样不省', async () => {
  const h = await fresh({ knowledge: undefined })
  const read = await longNorms(h)
  const claimed = async (ask: string, lost: number, reason: string, goal?: string) => {
    const def = eight(1, goal === undefined ? {} : { id: 'long-goal' })
    if (goal) (def.steps.find((s) => s.id === 'merge') as { goal: string }).goal = goal
    // 太长的照报错说的缩短，正好放得下。
    const said = problemsOf(await attempt(h, def, ask))[0]
    const cut = Number(/至少再短 (\d+) 个字/.exec(said?.message ?? '')?.[1] ?? 0)
    if (cut === 0) await h.decide(h.service.runs(APP, 1)[0]?.run_id as string, { op: 'stop' })
    const run = await h.start(APP, def, ask.slice(0, ask.length - cut))
    const held = await Promise.all(WRITERS.map((_, n) => h.claim(run, 'draft', n + 1)))
    for (const [n, { role, task }] of held.entries())
      if (n < lost)
        await h.good(h.report(role, task, { status: 'failed', summary: '不成', reason }))
    for (const n of WRITERS.keys()) if (n >= lost) await h.submit(run, 'draft', n + 1)
    let { task, data } = await h.claim(run, 'merge')
    if (goal) {
      // 问过、答过的置顶又占一截。
      await h.good(h.report(LEAD, task, { ...h.question, question: '问'.repeat(500) }))
      const block_seq = h.store.taskEvents(task).findLast((e) => e.type === 'task.blocked')?.seq
      await h.good(h.user('POST', `/v1/tasks/${task}/reply`, { text: '答'.repeat(500), block_seq }))
      ;({ task, data } = await h.claim(run, 'merge'))
    }
    // 照说明里那句话读得到全部规范：固定进任务的一条不少。
    const contract = await h.as(LEAD, 'GET', `/v1/tasks/${data.brief.id}?section=contract`)
    const norms = contract.body.data.knowledge.norms as { text: string }[]
    expect(norms.map((n) => n.text.trim())).toEqual([1, 2, 3].map(read))
    await h.decide(run, { op: 'stop' })
    expect(jsonBytes(data.brief)).toBeLessThanOrEqual(BRIEF_MAX_BYTES)
    return data.brief
  }
  const plain = await claimed('写一份', 1, '额度用完')
  expect(plain.more).not.toContain('没列全')
  expect(plain.norms.items.map((n: { text: string }) => n.text.trim())).toEqual([1, 2, 3].map(read))
  expect(plain.flow.missing).toEqual([`${WRITERS[0]} 报失败：额度用完`])

  const reason = '原因'.repeat(40)
  const some = await claimed('话'.repeat(500), 7, reason)
  // 原因先缩了，规范还在。
  expect(some.flow.missing).toHaveLength(7)
  expect(some.flow.missing.join('')).not.toContain(reason)
  expect(some.norms?.items?.length ?? 0).toBeGreaterThan(0)
  h.clock.time += 24 * 3_600_000
  const most = await claimed('话'.repeat(1000), 7, reason, '标'.repeat(300))
  expect(most.more).toContain('先用 task_show 加 section=contract 读全部')
  expect(most.flow.missing.map((m: string) => m.split(' ')[0])).toEqual(WRITERS.slice(0, 7))
}, 60_000)

test('一步要做的写得太长，一句话不写也放不下：问题写在那一步', async () => {
  const h = await fresh()
  const def = eight(1)
  const merge = def.steps.find((s) => s.id === 'merge') as { goal: string }
  merge.goal = '𠮷'.repeat(1000)
  const checked = await h.service.check(APP, def)
  // 定义本身的上限先拦下的，也算在这一步。
  const problems = checked.ok ? checked.data.problems : []
  const found = problems.length > 0 ? problems : problemsOf(await attempt(h, def, '写'))
  expect(found.map((p) => p.at.startsWith('steps.merge'))).toEqual([true])
})

test('退回时写的话太长：不收，写明再短几个字；照着缩短就收', async () => {
  const h = await fresh()
  const ask = '𠮷'.repeat(690)
  const run = await h.start(APP, eight(1), ask)
  for (const n of WRITERS.keys()) await h.submit(run, 'draft', n + 1)
  await h.submit(run, 'merge')
  const v = h.view(run)
  const back = (n: number) => {
    const d = { op: 'rework', step: 'merge', seat: 1, note: '𠮷'.repeat(n) } as const
    return h.service.decide(run, d, v.seq)
  }
  const no = await back(300)
  expect(no).toMatchObject({ ok: false, error: { code: 'flow_not_allowed' } })
  const cut = Number(/至少再短 (\d+) 个字/.exec(no.ok ? '' : no.error.message)?.[1])
  expect(cut).toBeGreaterThan(0)
  expect(h.view(run)).toEqual(v)
  expect((await back(300 - cut + 1)).ok).toBe(false)
  expect((await back(300 - cut)).ok).toBe(true)
  const { data } = await h.claim(run, 'merge')
  expect(jsonBytes(data.brief)).toBeLessThanOrEqual(BRIEF_MAX_BYTES)
  expect(data.brief.flow).toMatchObject({
    owner: ask,
    back: `使用者：${'𠮷'.repeat(300 - cut)}`,
  })
})
