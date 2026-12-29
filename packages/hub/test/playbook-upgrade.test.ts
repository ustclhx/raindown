import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { copyFileSync, cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, openDatabase, raindownPaths } from '@raindown/core'
import { PROJECTION_KEYS, PROJECTION_TABLES } from '../src/index.ts'
import { hubBrowser } from './hub-browser.ts'
import { type ProbeTarget, startTarget } from './probe-target.ts'
import {
  cleanRoots,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'
import { type Json, startWakeHub, type WakeHub } from './wake-hub-fixtures.ts'

/**
 * 从没有做法页的那一版升级上来（add-playbook-pages 5.2）。夹具是旧程序真的造出来的，见 `fixtures/before-playbook/README.md`，
 * 只在临时副本上打开。要检出旧程序的那几样（照文档退回、旧程序打开新数据）在 `scripts/upgrade-check.ts`。
 */

setDefaultTimeout(60_000)
const FIXTURE = join(import.meta.dir, 'fixtures', 'before-playbook')
const old: Json = JSON.parse(readFileSync(join(FIXTURE, 'before.json'), 'utf8'))
const PEOPLE = Object.keys(old.credentials)
const secretOf = (role: string) => roleSecret(PEOPLE.indexOf(role) + 1)

const roots: string[] = []
let h: WakeHub
let target: ProbeTarget | undefined
afterEach(async () => {
  await h?.stop()
  await target?.close()
  cleanRoots(roots)
})

const rows = async (sql: string): Promise<Json[]> => {
  const db = await openDatabase(raindownPaths(h.home).ledgerDb)
  try {
    return db.prepare(sql).all()
  } finally {
    db.close()
  }
}
const eventRows = () => rows('SELECT * FROM events ORDER BY seq')

/** 旧数据放进一份新建的数据目录，再启动。凭据编号沿用旧的，明文换成测试的。 */
async function upgraded() {
  h = await startWakeHub(
    roots,
    PEOPLE.map((id, i) => ({ id, n: i + 1 })),
  )
  await h.hub.stop()
  const { ledgerDb, brain, config } = raindownPaths(h.home)
  for (const f of [ledgerDb, `${ledgerDb}-wal`, `${ledgerDb}-shm`]) rmSync(f, { force: true })
  copyFileSync(join(FIXTURE, 'ledger.db'), ledgerDb)
  const events = await eventRows()
  cpSync(join(FIXTURE, 'config'), config, { recursive: true })
  // 样本里的探测地址是造它时的本机端口，现在可能被别的程序占着：换成自己起的靶子。
  target = await startTarget()
  const site = join(config, 'sources', 'site.yaml')
  const probed = readFileSync(site, 'utf8').replace(/^( *url: ).+$/m, `$1${target.url('/healthz')}`)
  expect(probed).toContain(target.url('/healthz'))
  writeFileSync(site, probed)
  rmSync(brain, { recursive: true })
  const cloned = await git(h.home, ['clone', '-q', join(FIXTURE, 'brain.bundle'), brain])
  if (cloned.code !== 0) throw new Error(cloned.stderr)
  writeRegistry(
    h.home,
    PEOPLE.map((id, i) => ({ ...roleRecord(i + 1, id, 'automated'), id: old.credentials[id] })),
  )
  await h.restart()
  return events
}
const get = (path: string) => h.call('GET', path, h.userToken)
const post = (path: string, body: Json, token = h.userToken) => h.call('POST', path, token, body)
const said = (r: { status: number; body: Json }) =>
  r.body?.ok === true ? 'ok' : r.body?.error?.code
const now = async (name: string) => {
  const { task } = (await get(`/v1/tasks/${old.tasks[name]}`)).body.data
  return [task.status, task.stage ?? null]
}
let keys = 0
/** 拿着升级前领的那份领取交结果。 */
async function hand(name: string, over: Json = {}) {
  const { role, task, claim } = old.held[name]
  const r = await post(
    `/v1/tasks/${task}/report`,
    {
      claim_id: claim,
      status: 'ready',
      summary: '做好了',
      fields: { output: '见示例文档' },
      idempotency_key: `after-${++keys}`,
      ...over,
    },
    secretOf(role),
  )
  return [said(r), ...(await now(name))]
}
const DONE = ['ok', 'done', null]
const OWNER = ['ok', 'verifying', 'waiting-human-review']

test('旧事件逐条不变，重建前后一致；旧任务、运行、日报、规范、技能都读得进，页面都打得开', async () => {
  const events = await upgraded()
  expect((await eventRows()).slice(0, events.length)).toEqual(events)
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
  expect((await hand('global_skill'))[0]).toBe('pages_unreadable')
  writePrincipal(h.home, 'near', { kind: 'automated', workspaces: ['ws/demo', 'ws/global'] })
  expect(await hand('global_skill')).toEqual(DONE)
})

test('待批的能批；只有旧写法的规范要写明怎么核，批不了，写明怎么改', async () => {
  await upgraded()
  for (const [name, id] of Object.entries(old.suggestions)) {
    const { data } = (await get(`/v1/suggestions/${id}`)).body
    const fingerprint = data.kb_review?.fingerprint ?? data.candidate?.fingerprint
    const r = await post(`/v1/suggestions/${id}/approve`, { fingerprint })
    expect([name, said(r)]).toEqual([name, name === 'norm' ? 'validation_failed' : 'ok'])
    if (name === 'norm') expect(r.body.error.message).toContain('check 只有三种写法')
  }
})
