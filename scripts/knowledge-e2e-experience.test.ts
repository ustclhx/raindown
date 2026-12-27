import { afterAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { accept, call, deliver, kbWorld, OTHER, WS } from './knowledge-e2e-fixtures.ts'
import {
  addRole,
  type Json,
  local,
  marker,
  newTask,
  type World,
} from './observations-e2e-fixtures.ts'

/**
 * 知识库不开模型的端到端测试（add-reviewed-knowledge 第 10 节）：验收 4"经验"。
 *
 * 本例单独一份库（与验收 3 的普通角色分开）：能读外部内容的 aa 用凭据 1 完成并经本人签收两张只读 `ws/demo` 任务，
 * 结果单与目标都带运行时标记串；另有一张被退回、一张等验收。吊销凭据 1、给另一种工具签发凭据 2，经领取接口领下一张。
 *
 * 已有中枢级测试覆盖、这里不重写的组合：本人自己交的、试单、自动结束的审查任务不算，最近 5 张与 1024 字节
 * （`hub/test/task-knowledge.test.ts`"角色经验"、`core/test/kb-experience.test.ts`）。
 */

const T0 = local(2031, 1, 6, 10)

describe('验收 4：经验', () => {
  let w: World
  afterAll(async () => {
    await w?.close()
  }, 60_000)

  test('换了凭据和工具照常有，恰好那两张且目标与结论只在 data 里；普通角色的经验不包；换项目为空；撤掉项目时不出现在别处，加回后又有', async () => {
    w = await kbWorld(T0)
    await w.start()
    const aa1 = await addRole(
      w,
      'aa',
      ['--kind', 'automated', '--workspace', WS, '--workspace', OTHER, '--reads-external'],
      { maxActive: 20 },
    )
    const bb = await addRole(w, 'bb', ['--kind', 'automated', '--workspace', WS], { maxActive: 20 })
    const goalMark = marker('goal')
    const resultMark = marker('result')
    const readonlyTask = async (goal: string, workspace = WS, assignee = 'aa') => {
      const t = await newTask(w, { goal, workspace, assignee, readonly: true })
      expect(t.status).toBe(201)
      return t.id
    }

    // 两张签收、一张退回、一张等验收（都用凭据 1）。
    const done1 = await readonlyTask(`第一张 ${goalMark}`)
    await accept(w, done1, (await deliver(w, done1, aa1.token, `做完了 ${resultMark}`)).submission)
    const done2 = await readonlyTask(`第二张 ${goalMark}`)
    await accept(
      w,
      done2,
      (await deliver(w, done2, aa1.token, `整理完成 ${resultMark}`)).submission,
    )
    const returned = await readonlyTask('被退回的那张')
    const r = await deliver(w, returned, aa1.token, '交了')
    expect(
      (
        await w.api('POST', `/v1/tasks/${returned}/return`, {
          submission_id: r.submission,
          reason: '不对',
        })
      ).status,
    ).toBe(200)
    const pending = await readonlyTask('等验收的那张')
    await deliver(w, pending, aa1.token, '等你看')
    // 两张签收的结果单都带外部标记（能读外部内容的角色交的）。
    const submitted = (await w.events()).filter(
      (e) => e.type === 'task.submitted' && (e.task_id === done1 || e.task_id === done2),
    )
    expect(submitted.map((e) => e.payload?.provenance?.external === true)).toEqual([true, true])

    // 吊销凭据 1，给另一种工具签发凭据 2；凭据 1 不能再用（对照）。
    const shown = await w.rd(['role', 'show', 'aa'])
    const cred1 = shown.json?.data?.credentials?.find((c: Json) => !c.revoked_at)?.id
    expect((await w.rd(['role', 'credential', 'revoke', String(cred1)])).code).toBe(0)
    const issued = await w.rd(['role', 'credential', 'issue', 'aa', '--note', '给 codex 用'])
    const aa2 = readFileSync(String(issued.json?.data?.credential?.file), 'utf8').trim()
    expect([
      (await w.api('GET', '/v1/tasks', undefined, aa1.token)).status,
      (await w.api('GET', '/v1/tasks', undefined, aa2)).status,
    ]).toEqual([401, 200])

    /** 经领取接口领一张，返回任务说明里的经验与包住的数据。 */
    const experienceOf = async (task: string, token: string) => {
      // 领取协议没有工具字段。换掉客户端标识，凭据备注只供人查看。
      const c = await call(w, 'POST', `/v1/tasks/${task}/claim`, {
        token,
        body: {},
        headers: { 'User-Agent': token === aa2 ? 'codex' : 'bun' },
      })
      expect(c.status).toBe(200)
      const brief = c.body.data.brief
      const trusted = JSON.stringify({ ...brief, data: undefined })
      return {
        // 没有经验时这一节不出现（与空节同义）。
        items: (brief.experience?.items ?? []) as Json[],
        omitted: (brief.experience?.omitted ?? 0) as number,
        trusted,
        data: JSON.stringify(brief.data ?? null),
      }
    }

    // 下一张只读 ws/demo：恰好那两张（后签收的在前），可信字段只有任务编号与签收时间，目标与结论只在包住的 data 里。
    const nextTask = await readonlyTask('下一张')
    expect((await w.api('POST', `/v1/tasks/${nextTask}/claim`, {}, aa1.token)).status).toBe(401)
    const next = await experienceOf(nextTask, aa2)
    expect([
      next.items.map((i) => i.task),
      next.items.map((i) => Object.keys(i).sort()),
      next.omitted,
    ]).toEqual([
      [done2, done1],
      [
        ['decided_at', 'task'],
        ['decided_at', 'task'],
      ],
      0,
    ])
    expect([
      next.trusted.includes(goalMark),
      next.trusted.includes(resultMark),
      next.data.includes(goalMark),
      next.data.includes(resultMark),
      /⟦外部内容 RD-/.test(next.data),
    ]).toEqual([false, false, true, true, true])

    for (const piece of [
      `第一张 ${goalMark}`,
      `第二张 ${goalMark}`,
      `做完了 ${resultMark}`,
      `整理完成 ${resultMark}`,
    ])
      expect(next.data.includes(piece)).toBe(true)
    // 普通角色 bb：没有外部标记的经验，目标与结论在可信字段里。
    const plain = await newTask(w, { goal: '普通的那张', assignee: 'bb' })
    await accept(w, plain.id, (await deliver(w, plain.id, bb.token, '普通地做完了')).submission)
    const bbNext = await newTask(w, { goal: '普通的下一张', assignee: 'bb' })
    const bbExp = await experienceOf(bbNext.id, bb.token)
    expect(bbExp.items.map((i) => [i.task, i.goal, i.result])).toEqual([
      [plain.id, '普通的那张', '普通地做完了'],
    ])

    // 换项目不带：只读 ws/demo-other 的任务，经验为空。
    const checkOther = async (goal: string) => {
      const c = await experienceOf(await readonlyTask(goal, OTHER), aa2)
      const text = c.trusted + c.data
      expect([
        c.items.length,
        c.omitted,
        [done1, done2, goalMark, resultMark].some((m) => text.includes(m)),
      ]).toEqual([0, 0, false])
    }
    await checkOther('另一个项目')

    // 撤掉 aa 的 ws/demo：领 ws/demo-other 的任务，那两张不出现。
    expect((await w.rd(['role', 'edit', 'aa', '--workspace', OTHER])).code).toBe(0)
    await checkOther('撤掉之后')
    // 加回之后：ws/demo 的下一张又有那两张（正向对照）。
    expect((await w.rd(['role', 'edit', 'aa', '--workspace', WS, '--workspace', OTHER])).code).toBe(
      0,
    )
    const back = await experienceOf(await readonlyTask('加回之后'), aa2)
    expect(back.items.map((i) => i.task)).toEqual([done2, done1])
    await w.stop()
  }, 120_000)
})
