import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { PROJECTION_KEYS, PROJECTION_TABLES } from '../src/index.ts'
import { hubBrowser } from './hub-browser.ts'
import { DONE, type OldHome, OWNER, openOldHome, said } from './old-home-fixtures.ts'
import { writePrincipal } from './roles-fixtures.ts'

/**
 * 从没有做法页的那一版升级上来（add-playbook-pages 5.2）：旧数据逐条不变，旧任务照旧交得成。
 * 旧设置怎么列、怎么改写在 `playbook-rewrite.test.ts`；要检出旧程序的那几样（照文档退回、旧程序打开新数据）在 `scripts/upgrade-check.ts`。
 */

setDefaultTimeout(60_000)
let o: OldHome
afterEach(() => o?.close())
const upgraded = async () => {
  o = await openOldHome('before-playbook')
}

test('旧事件逐条不变，重建前后一致；旧任务、运行、日报、规范、技能都读得进，页面都打得开', async () => {
  await upgraded()
  const { h, old, before, rows, eventRows, get, post, now, secretOf } = o
  expect((await eventRows()).slice(0, before.length)).toEqual(before)
  const tables = () =>
    Promise.all(
      PROJECTION_TABLES.map((t) => rows(`SELECT * FROM ${t} ORDER BY ${PROJECTION_KEYS[t]}`)),
    )
  const opened = await tables()
  expect(said(await post('/v1/hub/rebuild', {}))).toBe('ok')
  expect(await tables()).toEqual(opened)

  const web = await hubBrowser(h.hub.url, h.userToken)
  for (const [name, id] of Object.entries(old.tasks)) {
    expect([name, (await now(name))[0]]).toEqual([name, old.statuses[name]])
    expect([name, (await web.get(`/ui/tasks/${id}`)).status]).toEqual([name, 200])
  }
  const report = await get(`/v1/reports/daily?date=${old.reportDate}`)
  expect(report.body.data.report).toEqual(old.report)
  for (const path of [`/ui/runs/${old.run}`, `/ui/reports/${old.reportDate}`, '/ui/knowledge'])
    expect([path, (await web.get(path)).status]).toEqual([path, 200])
  const pages = [
    'norms/report-how-verified',
    'norms/report-output',
    'skills/plain',
    'skills/numbered',
  ]
  for (const id of pages)
    expect([id, said(await post('/v1/kb/get', { id }, secretOf('aa')))]).toEqual([id, 'ok'])
})

test('旧任务照旧交得成，标着“需要人核对”的规范不拦它们；读不到知识库时建的等使用者', async () => {
  await upgraded()
  const { old, rows, post, now, hand, secretOf } = o
  expect(await hand('running')).toEqual(DONE)
  expect(await hand('returned')).toEqual(OWNER)
  expect(await hand('no_kb')).toEqual(OWNER)
  expect(await hand('flow_check', { fields: { verdict: 'ok' }, model: 'model-b' })).toEqual(DONE)
  const got = await post(`/v1/tasks/${old.tasks.queued}/claim`, {}, secretOf('bb'))
  const { claim } = got.body.data
  old.held.queued = { role: 'bb', task: old.tasks.queued, claim: claim.claim_id }
  expect(await hand('queued')).toEqual(DONE)
  expect(await now('evidence')).toEqual(OWNER.slice(1))
  const [probe] = await rows(`SELECT evidence FROM tasks WHERE id = '${old.tasks.evidence}'`)
  expect(JSON.parse(probe?.evidence)).toMatchObject({ outcome: 'unknown', code: 'interrupted' })
})

test('只能进一个项目的角色交不了带全局技能的旧任务，给它加上全局就行', async () => {
  await upgraded()
  const { h, hand } = o
  expect((await hand('global_skill'))[0]).toBe('pages_unreadable')
  writePrincipal(h.home, 'near', { kind: 'automated', workspaces: ['ws/demo', 'ws/global'] })
  expect(await hand('global_skill')).toEqual(DONE)
})

test('待批的能批；只有旧写法的规范要写明怎么核，批不了，写明怎么改', async () => {
  await upgraded()
  const { old, get, post } = o
  for (const [name, id] of Object.entries(old.suggestions)) {
    const { data } = (await get(`/v1/suggestions/${id}`)).body
    const fingerprint = data.kb_review?.fingerprint ?? data.candidate?.fingerprint
    const r = await post(`/v1/suggestions/${id}/approve`, { fingerprint })
    expect([name, said(r)]).toEqual([name, name === 'norm' ? 'validation_failed' : 'ok'])
    if (name === 'norm') expect(r.body.error.message).toContain('check 只有三种写法')
  }
})
