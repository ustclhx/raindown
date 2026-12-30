import { expect } from 'bun:test'
import { copyFileSync, cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type DoctorReport, git, openDatabase, raindownPaths, runDoctor } from '@raindown/core'
import { doctorOptions } from '../../core/test/doctor-helpers.ts'
import { type ProbeTarget, startTarget } from './probe-target.ts'
import { cleanRoots, roleRecord, roleSecret, writeRegistry } from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'
import { type Json, startWakeHub, type WakeHub } from './wake-hub-fixtures.ts'

/**
 * 旧程序真的造出来的数据，放进一份新建的数据目录，再用现在的程序启动（样本的来历见 `fixtures/before-playbook/README.md`）。
 * 只在临时副本上打开。凭据编号沿用旧的，明文换成测试的；`at` 是启动时的时刻，不写就是样本停下以后一小时。
 */
export async function openOldHome(sample: 'before-playbook' | 'before-playbook-plain', at?: Date) {
  const from = join(import.meta.dir, 'fixtures', sample)
  const old: Json = JSON.parse(readFileSync(join(from, 'before.json'), 'utf8'))
  const people = Object.keys(old.credentials)
  const secretOf = (role: string) => roleSecret(people.indexOf(role) + 1)

  const roots: string[] = []
  const h: WakeHub = await startWakeHub(
    roots,
    people.map((id, i) => ({ id, n: i + 1 })),
    at === undefined ? {} : { clock: new FakeClock(at.getTime()) },
  )
  let target: ProbeTarget | undefined
  const close = async () => {
    await h.stop()
    await target?.close()
    cleanRoots(roots)
  }
  const { ledgerDb, brain, config } = raindownPaths(h.home)
  const rows = async (sql: string): Promise<Json[]> => {
    const db = await openDatabase(ledgerDb)
    try {
      return db.prepare(sql).all()
    } finally {
      db.close()
    }
  }
  const eventRows = () => rows('SELECT * FROM events ORDER BY seq')

  let before: Json[]
  try {
    await h.hub.stop()
    for (const f of [ledgerDb, `${ledgerDb}-wal`, `${ledgerDb}-shm`]) rmSync(f, { force: true })
    copyFileSync(join(from, 'ledger.db'), ledgerDb)
    before = await eventRows()
    cpSync(join(from, 'config'), config, { recursive: true })
    const site = join(config, 'sources', 'site.yaml')
    if (existsSync(site)) {
      // 样本里的探测地址是造它时的本机端口，现在可能被别的程序占着：换成自己起的靶子。
      target = await startTarget()
      const url = target.url('/healthz')
      const probed = readFileSync(site, 'utf8').replace(/^( *url: ).+$/m, `$1${url}`)
      expect(probed).toContain(url)
      writeFileSync(site, probed)
    }
    rmSync(brain, { recursive: true })
    const cloned = await git(h.home, ['clone', '-q', join(from, 'brain.bundle'), brain])
    if (cloned.code !== 0) throw new Error(cloned.stderr)
    writeRegistry(
      h.home,
      people.map((id, i) => ({ ...roleRecord(i + 1, id, 'automated'), id: old.credentials[id] })),
    )
    await h.restart()
  } catch (e) {
    await close()
    throw e
  }

  const get = (path: string) => h.call('GET', path, h.userToken)
  const post = (path: string, body: Json, token = h.userToken) => h.call('POST', path, token, body)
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
  /** 体检里没过的几条的编号；`text` 是全部说明。 */
  async function doctor() {
    const r = await runDoctor(h.home, 'RAINDOWN_HOME', doctorOptions(h.home))
    const report = r.ok ? r.data : (r.error.details as DoctorReport)
    const failed = report.checks.filter((c) => !c.ok)
    return {
      ids: failed.map((c) => c.id).sort(),
      text: failed.map((c) => `${c.message}\n${c.hint}`).join('\n'),
    }
  }
  return { h, old, before, rows, eventRows, secretOf, get, post, now, hand, doctor, close }
}
export type OldHome = Awaited<ReturnType<typeof openOldHome>>

export const said = (r: { status: number; body: Json }) =>
  r.body?.ok === true ? 'ok' : r.body?.error?.code
export const DONE = ['ok', 'done', null]
export const OWNER = ['ok', 'verifying', 'waiting-human-review']
