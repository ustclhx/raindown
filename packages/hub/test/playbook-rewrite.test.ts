// biome-ignore-all lint/suspicious/noThenProperty: then 是规则里定死的字段名
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { parse, stringify } from 'yaml'
import { makeAndCheck, pageText, setPosts } from './flow-page-fixtures.ts'
import { savePageAt, turn } from './flow-schedule-fixtures.ts'
import { hubBrowser } from './hub-browser.ts'
import { type OldHome, OWNER, openOldHome, said } from './old-home-fixtures.ts'
import { principalPath } from './roles-fixtures.ts'
import { type Json, WS } from './wake-hub-fixtures.ts'

/**
 * 升级前写过工作流、到点就开的规则、自己的约定（add-playbook-flows 6.4）：体检列出每一处，照着改完就能用；
 * 没走完的旧运行只能看和停掉，按自己的约定开的任务照收。每日检查那一页用的就是 `docs/install.md` 里的样例。
 */

setDefaultTimeout(30_000)
let o: OldHome
afterEach(() => o?.close())
const MIN = 60_000
const RETIRED = [
  'retired.deliverables',
  'retired.entry.ws/demo',
  'retired.flows.ws/demo',
  'retired.rule.helper.always',
  'retired.rule.helper.deliverable',
]
const retired = async () => (await o.doctor()).ids.filter((id) => /^(retired|auto)\./.test(id))
const events = async (type: string) => (await o.h.events()).filter((e) => e.type === type)

test('体检列出每一处旧设置，写着是哪个文件、哪条规则；到点就开的规则没有再开', async () => {
  // 那条规则写的是 15:00。
  o = await openOldHome('before-playbook', new Date(2026, 11, 21, 14, 59))
  expect(await retired()).toEqual(RETIRED)
  const { text } = await o.doctor()
  for (const what of ['make-and-check.yaml', 'long-text.yaml', 'morning', 'site-long'])
    expect(text).toContain(what)
  // 照常的那条规则不算在里面。
  expect(text).not.toContain('site-down')
  const count = (await events('task.created')).length
  await o.h.clock.advance(2 * MIN)
  expect((await events('task.created')).length).toBe(count)
})

test('没走完的旧运行：页面和数据都读得出，写明是升级前开始的，推不动，停得掉', async () => {
  o = await openOldHome('before-playbook')
  const { old, h } = o
  const web = await hubBrowser(h.hub.url, h.userToken)
  const path = `/ui/runs/${old.run}`
  const page = await web.get(path)
  expect([page.status, page.html.includes('升级前开始的')]).toEqual([200, true])
  for (const at of [
    '/ui/board',
    '/ui/projects/demo',
    '/ui/inbox',
    `/ui/tasks/${old.tasks.flow_make}`,
  ])
    expect([at, (await web.get(at)).status]).toEqual([at, 200])

  // 第二步领着的交得成，但第三步不再往下走。
  const steps = (await events('flow.step_opened')).length
  expect((await o.hand('flow_check', { fields: { verdict: 'ok' }, model: 'model-b' }))[0]).toBe(
    'ok',
  )
  await h.clock.advance(2 * MIN)
  expect((await events('flow.step_opened')).length).toBe(steps)
  await web.get(path)
  expect((await web.post(`${path}/decide?op=stop`)).status).toBe(303)
  expect((await events('flow.ended')).map((e) => e.payload.how)).toEqual(['stopped'])
})

test('按自己写的约定开的旧任务，照那份约定收：缺项不收，填齐了等使用者看', async () => {
  o = await openOldHome('before-playbook')
  const { old, h } = o
  const web = await hubBrowser(h.hub.url, h.userToken)
  expect((await web.get(`/ui/tasks/${old.tasks.custom}`)).html).toContain('写一段说明')
  expect((await o.hand('custom', { fields: {} }))[0]).toBe('submission_rejected')
  expect(await o.hand('custom', { fields: { words: '写好了' } })).toEqual(OWNER)
})

/** 照体检和安装说明写的，把旧设置改成做法页。 */
async function rewrite() {
  const { h } = o
  const install = readFileSync(join(import.meta.dir, '../../../docs/install.md'), 'utf8')
  const sample = /^````markdown\n([\s\S]*?)^````$/m.exec(install)?.[1] as string
  const longText = `---
name: long-text
description: 写一段说明
metadata: { workspace: ${WS} }
---
写清楚给谁看、说明什么。

\`\`\`yaml raindown-run
kind: long-text
gives:
  - { name: words, label: 说明, type: text, required: true }
checks: [human_confirm]
\`\`\`
`
  await savePageAt(h.home, 'site-check', sample, h.clock.time)
  await savePageAt(h.home, 'long-text', longText, h.clock.time)
  await savePageAt(h.home, 'make-and-check', pageText(makeAndCheck('aa', 'helper')), h.clock.time)
  setPosts(h.home, WS, { checker: ['helper', 'bb'], maker: ['aa'] })
  turn(h.home, 'site-check', h.clock.time, WS)

  // 复核的要和做的用不同模型，做的那个旧文件里已经写了 model-a。
  const helper = principalPath(h.home, 'helper')
  const role: Json = parse(readFileSync(helper, 'utf8'))
  role.model = 'model-b'
  role.automation = role.automation
    .filter((r: Json) => r.id !== 'morning')
    .map(({ then, ...r }: Json) => {
      const { deliverable, ...rest } = then
      return { ...r, then: { ...rest, ...(deliverable ? { playbook: deliverable } : {}) } }
    })
  writeFileSync(helper, stringify(role))
  const { config } = raindownPaths(h.home)
  const project = join(config, 'workspaces', 'demo.yaml')
  const text = readFileSync(project, 'utf8')
  writeFileSync(project, text.replace('deliverable: long-text', 'playbook: long-text'))
  for (const dir of readdirSync(config).filter((d) => d === 'flows' || d === 'deliverables'))
    rmSync(join(config, dir), { recursive: true })
}

test('照着改完：体检不再列，总入口照新的一页派活，几步的开得了，到点自己开一次', async () => {
  // 安装说明里的样例写的是 09:00。
  o = await openOldHome('before-playbook', new Date(2026, 11, 22, 8, 58))
  const { h, post, secretOf } = o
  await rewrite()
  // 手改的文件约半分钟后才生效，重启一次就不用等。
  await h.restart()
  // 知识库是从样本克隆出来的，没装提交前的检查；别的都要过。
  expect((await o.doctor()).ids).toEqual(['hook.brain'])

  const sent = { goal: '写一段', workspace: WS, assignee: 'aa', idempotency_key: 'k-1' }
  const made = await post('/v1/delivery-tasks', sent, secretOf('lead'))
  expect(made.body.data?.task?.deliverable?.name).toBe('long-text')
  const run = await post('/v1/delivery-tasks', {
    goal: '写介绍',
    workspace: WS,
    playbook: 'make-and-check',
  })
  expect([said(run), typeof run.body.data?.run_id]).toEqual(['ok', 'string'])

  const started = (await events('flow.started')).length
  for (let i = 0; i < 6; i++) await h.clock.advance(MIN / 2)
  // 到点以后要读一遍知识库才记下来，那一段是真的时间。
  for (let i = 0; i < 200 && (await events('flow.started')).length === started; i++)
    await Bun.sleep(20)
  const more = (await events('flow.started')).slice(started)
  expect(more.map((e) => e.payload.definition.id)).toEqual(['site-check'])
})
