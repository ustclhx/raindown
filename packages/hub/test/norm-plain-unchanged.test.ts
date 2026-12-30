import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { invokeOperation, raindownReportOp, toJsonDocument, writeKnowledge } from '@raindown/core'
import { readPages, specPage } from './brain-pages.ts'
import { deliveryEnv, type Env, WS } from './delivery-fixtures.ts'
import { normText } from './norm-review-fixtures.ts'
import { type ProbeTarget, startTarget } from './probe-target.ts'
import { roleSecret } from './roles-fixtures.ts'

/**
 * 合格的普通任务从交到完成，写下的事件和返回的内容（add-playbook-pages 第 3 组）：加了规范复核之后一样都没变。
 * 期望值是在加规范复核之前的代码上录的，命令行和 MCP 交结果时看到的字也是。
 */

const BOT = 2
const envs: Env[] = []
const targets: ProbeTarget[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
  for (const t of targets.splice(0)) await t.close()
})

/** 每次都不同的编号换成固定的记号。 */
const steady = (value: unknown, ids: Record<string, string>): unknown => {
  let text = JSON.stringify(value)
  for (const [name, id] of Object.entries(ids)) text = text.replaceAll(id, `<${name}>`)
  return JSON.parse(text.replace(/"\d{4}-\d\d-\d\dT[^"]+"/g, '"<ts>"'))
}

test.each([
  ['没有规范', false],
  ['只有提醒的规范', true],
])('%s：交了当场完成，事件和回执与原来一样', async (_name, hint) => {
  const e = await deliveryEnv({ roles: true, reactor: true })
  envs.push(e)
  if (hint)
    e.must(
      await writeKnowledge(e.home, { id: 'norms/tidy', content: normText() }, { actor: 'user' }),
    )
  const task = (await e.create({ owner_sign_off: false })).id
  const claimed = await e.roleCall(BOT, 'POST', `/v1/tasks/${task}/claim`, {})
  const claim = claimed.body.data.claim.claim_id
  const before = e.events(task).length
  const sent = await e.roleCall(BOT, 'POST', `/v1/tasks/${task}/report`, {
    claim_id: claim,
    status: 'ready',
    summary: '写好了',
    fields: { output: '见共享文档第三节' },
    idempotency_key: 'k-1',
  })
  const sub = sent.body.data?.submission?.submission_id
  const ids = { task, claim, sub }
  const events = e
    .events(task)
    .slice(before)
    .map(({ type, actor, payload }) => ({ type, actor, payload }))
  const credential = { id: 'tok_000000000002', role_id: 'bot', kind: 'automated', delegate: false }
  const results = [{ index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' }]
  expect(steady(sent.body, ids)).toEqual({
    ok: true,
    data: {
      seq: 3,
      submission: {
        task_id: '<task>',
        claim_id: '<claim>',
        submission_id: '<sub>',
        state: 'auto_accepted',
        duplicate: false,
        status: 'done',
        checks: results,
        waiting: null,
      },
      remaining: 0,
    },
  })
  expect(steady(events, ids)).toEqual([
    {
      type: 'task.submitted',
      actor: 'role:bot',
      payload: {
        submission_id: '<sub>',
        claim_id: '<claim>',
        submit_key: 'k:7c35c5a1785d20704e44d5de4beb81c1fce91b6fe48ed7c3159af6f7f832078b',
        credential,
        on_behalf_of: null,
        digest: '39f4478bdf70882dc5a2508a9ab776e0ff0096685db3b39cf010aaab3f3636e2',
        summary: '写好了',
        fields: [{ name: 'output', type: 'text', text: '见共享文档第三节' }],
        deliverable_version: '6584c6d6fc1d3184',
      },
    },
    { type: 'task.checked', actor: 'hub', payload: { submission_id: '<sub>', results } },
    { type: 'task.auto_accepted', actor: 'hub', payload: { submission_id: '<sub>' } },
  ])
  expect(e.store.listInboxItems({ limit: -1 })).toEqual([])
})

test.each([
  [
    '当场完成',
    { owner_sign_off: false },
    '结果单已入账：<sub>\n任务状态：done\n自动完成：通过了必填项，没有经过使用者确认。',
    '{"ok":true,"data":{"seq":0,"submission":{"task_id":"<task>","claim_id":"<claim>","submission_id":"<sub>","state":"auto_accepted","duplicate":false,"status":"done","checks":[{"index":0,"checker":"required_fields","phase":"intake","outcome":"pass"}],"waiting":null},"remaining":0}}',
  ],
  [
    '只等中枢查',
    { owner_sign_off: false, playbook: 'probed' },
    '结果单已入账：<sub>\n任务状态：verifying\n正在等中枢查，通过就自动完成；没通过会交给使用者处理。',
    '{"ok":true,"data":{"seq":0,"submission":{"task_id":"<task>","claim_id":"<claim>","submission_id":"<sub>","state":"pending","duplicate":false,"status":"verifying","checks":[{"index":0,"checker":"required_fields","phase":"intake","outcome":"pass"},{"index":1,"checker":"hub_probe","phase":"review","outcome":"pending"}],"waiting":"evidence"},"remaining":0}}',
  ],
  [
    '等使用者',
    { owner_sign_off: true },
    '结果单已入账：<sub>\n任务状态：verifying\n等你签收或退回：raindown task accept <task> --submission-id <sub>',
    '{"ok":true,"data":{"seq":0,"submission":{"task_id":"<task>","claim_id":"<claim>","submission_id":"<sub>","state":"pending","duplicate":false,"status":"verifying","checks":[{"index":0,"checker":"required_fields","phase":"intake","outcome":"pass"}],"waiting":"owner"},"remaining":0}}',
  ],
])('%s：命令行和 MCP 看到的回执一个字都没变', async (_name, over, cli, mcp) => {
  const t = await startTarget((_q, res) => res.end('ok'))
  targets.push(t)
  t.hold()
  const e = await deliveryEnv({ roles: true, reactor: true, probe: { timeoutMs: 20_000 } })
  envs.push(e)
  const config = join(e.home, 'config')
  mkdirSync(join(config, 'sources'), { recursive: true })
  writeFileSync(
    join(config, 'sources', 'site.yaml'),
    `name: 站点\nworkspace: ${WS}\norigin: internal\nprobe:\n  url: ${t.url()}\n  every_minutes: 5\n`,
  )
  specPage(
    { home: e.home, workspace: WS },
    'probed',
    `title: 测试约定
fields:
  - { name: output, label: 产出, type: text }
checks:
  - { checker: required_fields, params: { fields: [output] } }
  - { checker: hub_probe, params: { source: site } }
`,
  )
  const seen: string[] = []
  for (const via of ['cli', 'mcp'] as const) {
    const task = (await e.create(over)).id
    const claimed = await e.roleCall(BOT, 'POST', `/v1/tasks/${task}/claim`, {})
    const claim = claimed.body.data.claim.claim_id
    readPages(e.store, task)
    const r = await invokeOperation(
      raindownReportOp,
      {
        id: task,
        claim_id: claim,
        status: 'ready',
        summary: '写好了',
        fields: { output: '见共享文档第三节' },
        idempotency_key: 'k-1',
      },
      {
        home: e.home,
        actor: 'role:bot',
        via,
        token: roleSecret(BOT),
        fetch: async (req: Request) => e.app.fetch(req),
      } as never,
    )
    const data = e.must(r) as { seq: number; submission: { submission_id: string } }
    const sub = data.submission.submission_id
    const text =
      via === 'cli'
        ? (raindownReportOp.human?.(data as never) ?? '')
        : JSON.stringify(toJsonDocument(r))
    seen.push(
      text
        .replaceAll(task, '<task>')
        .replaceAll(claim, '<claim>')
        .replaceAll(sub, '<sub>')
        .replace(`"seq":${data.seq}`, '"seq":0'),
    )
  }
  t.release()
  await e.evidence?.idle()
  expect(seen).toEqual([cli, mcp])
})
