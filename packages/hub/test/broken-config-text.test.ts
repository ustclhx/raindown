import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { reportShowOp } from '@raindown/core'
import { entryInFile } from './entry-file.ts'
import { roleSecret } from './roles-fixtures.ts'
import { type Json, startWakeHub, type WakeHub } from './wake-hub-fixtures.ts'

/**
 * 真实中枢：设置文件写坏时，用到它的接口说"写坏了、改哪个文件"，不说"不存在、去新建"；
 * 其他身份仍只看得到"不存在"。没有日报时写实际设的时间。
 */

const roots: string[] = []
let h: WakeHub
let demo: string
let good: string
beforeAll(async () => {
  h = await startWakeHub(roots, [
    { id: 'aa', n: 1, can: ['task_create'] },
    { id: 'dd', n: 3 },
    { id: 'cc2', n: 2, workspaces: ['ws/global'], can: ['task_create'] },
  ])
  demo = join(h.home, 'config/workspaces/demo.yaml')
  good = readFileSync(demo, 'utf8')
})
afterAll(async () => {
  await h.stop()
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

const task = { workspace: 'ws/demo', goal: '测试' }
const create = (body: Json) => h.call('POST', '/v1/delivery-tasks', h.userToken, body)

test('项目写坏：建交付任务、建角色、建数据源都说改哪个文件；角色身份看不到写坏了', async () => {
  writeFileSync(demo, good.replace('kind: product', 'kind: shop'))
  const answers = [
    await create(task),
    await h.call('POST', '/v1/roles', h.userToken, {
      id: 'cc',
      name: 'c',
      kind: 'human',
      workspaces: ['ws/demo'],
    }),
    await h.call('POST', '/v1/sources', h.userToken, {
      id: 'site',
      name: '官网',
      workspace: 'ws/demo',
      origin: 'internal',
    }),
  ]
  for (const a of answers) {
    expect(JSON.stringify(a.body)).toContain(
      '项目 ws/demo 的设置文件写坏了，改好 config/workspaces/demo.yaml 就能用，不用新建',
    )
    expect(JSON.stringify(a.body)).not.toContain('不存在')
  }
  const other = await h.call('POST', '/v1/delivery-tasks', roleSecret(2), task)
  expect(other.body.error.code).toBe('unknown_workspace')
  expect(JSON.stringify(other.body)).not.toMatch(/写坏|config\//)
  writeFileSync(demo, good)
  const missing = await create({ ...task, workspace: 'ws/gone' })
  expect(missing.body.error.message).toContain('项目不存在：ws/gone')
})

test('指给写坏了的角色：说改角色文件，不说没有这个角色', async () => {
  const file = join(h.home, 'config/principals/aa.yaml')
  const before = readFileSync(file, 'utf8')
  writeFileSync(file, `${before}\nnmae: x\n`)
  const r = await create({ ...task, assignee: 'aa' })
  expect(r.body.error.code).toBe('role_not_authorized')
  expect(r.body.error.message).toContain('角色 aa 现在不能用，不用新建')
  expect(r.body.error.message).toContain('nmae：不认识的设置项')
  writeFileSync(file, before)
})

test('总入口用的约定写坏了和缺了：它建任务时回答一致，不写是哪个文件', async () => {
  entryInFile(h.home, 'ws/demo', 'aa', { deliverable: 'broken' })
  const file = join(h.home, 'config/deliverables/broken.yaml')
  const body = { ...task, deliverable: 'broken' }
  const ask = () =>
    h.call('POST', '/v1/delivery-tasks', roleSecret(1), {
      ...task,
      assignee: 'dd',
      idempotency_key: 'k1',
    })
  const absent = await ask()
  expect(absent.body.error.code).toBe('invalid_arguments')
  expect(absent.body.error.message).toContain('请到项目页选一页做法')
  expect(JSON.stringify(absent.body)).not.toContain('config/')
  writeFileSync(file, 'bad: [')
  expect(await ask()).toEqual(absent)
  expect((await create(body)).body.error.code).toBe('invalid_deliverable')
  rmSync(file)
  writeFileSync(demo, good)
})

test('间隔写成 0：接口（网页新建走同一处）只说间隔，不出现 Infinity', async () => {
  const r = await h.call('POST', '/v1/sources', h.userToken, {
    id: 'site',
    name: '官网',
    workspace: 'ws/demo',
    origin: 'internal',
    probe: { url: 'https://example.com/', every_minutes: 0 },
  })
  expect(r.status).toBe(422)
  expect(JSON.stringify(r.body)).toContain('probe.every_minutes')
  expect(JSON.stringify(r.body)).not.toMatch(/Infinity|null 条|两天就是/)
})

test('没有日报：写 inbox.yaml 里实际设的时间', async () => {
  writeFileSync(join(h.home, 'config/inbox.yaml'), 'digest:\n  time: "17:15"\n')
  await h.restart()
  const r = await h.call('GET', '/v1/reports/daily', h.userToken)
  expect(r.body.data).toEqual({
    report: null,
    stored: false,
    digest_time: '17:15',
    task_titles: {},
    task_questions: {},
    knowledge_changes: {},
  })
  const text = String(reportShowOp.human?.(r.body.data))
  expect(text).toContain('日报每天 17:15 算前一天的')
  const today = await h.call('GET', '/v1/reports/daily?today=true', h.userToken)
  expect(reportShowOp.human?.(today.body.data)).toContain('明天 17:15 出正式日报')
  expect(text).not.toContain('08:30')
})
