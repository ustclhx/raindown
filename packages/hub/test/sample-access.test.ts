import { afterEach, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { loadPrincipal, type Principal, raindownPaths } from '@raindown/core'
import { openObservations, type SampleSource } from '../src/data/observations.ts'
import { hubSampleAccess } from '../src/data/sources.ts'
import { openLedger } from '../src/index.ts'
import { dataHome, handEditSource, startDataHub, WS } from './data-fixtures.ts'
import { hubTriage } from './hub-task-fixtures.ts'
import { ACCEPT, callMsg, toolDoc } from './mcp-entry-fixtures.ts'
import { roleHome, writePrincipal } from './roles-fixtures.ts'

/**
 * 中枢给任务说明"观察"一节用的采样入口（add-observations-and-triage 5.7、D12）：现读数据源文件，
 * 查询权与数据查询同一条规则；数据源没了或身份变了按已清除处理。断言先算布尔值再比，失败时不打印原文。
 */

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

const FEED = { name: '外部订阅', workspace: WS, origin: 'external', writers: ['fr'] }
const SNAPSHOT: SampleSource = {
  id: 'feed',
  workspace: WS,
  origin: 'external',
  retention_days: 30,
  max_samples: 100,
}

async function setup() {
  const home = await dataHome(roots)
  mkdirSync(join(raindownPaths(home).config, 'sources'), { recursive: true })
  handEditSource(home, 'feed', FEED)
  const store = await openObservations(join(roots[0] as string, 'observations.db'))
  const mark = `mk${randomBytes(12).toString('hex')}`
  const [row] = store.write(SNAPSHOT, 'role', [{ subject: 'home', text: mark, status: 'fail' }])
  const principal = async (id: string): Promise<Principal> => {
    const r = await loadPrincipal(home, id)
    if (!r.ok) throw new Error(r.error.code)
    return r.data
  }
  return { home, store, mark, row: row as number, principal }
}

describe('任务说明读采样的入口', () => {
  test('能读外部内容的写入者看得到原文；不能读的角色没有查询权', async () => {
    const s = await setup()
    // fr 的证据与角色文件一致（能读外部内容）。
    const access = hubSampleAccess({
      home: s.home,
      store: () => s.store,
      readsExternal: (id) => (id === 'fr' ? true : null),
    })
    const fr = await access.open('feed', await s.principal('fr'))
    expect([fr?.canQuery, fr?.external]).toEqual([true, true])
    const got = fr?.lookup(s.store.libraryId, [s.row]).get(s.row)
    expect(got?.text === s.mark).toBe(true)
    const aa = await access.open('feed', await s.principal('aa'))
    expect([aa?.canQuery, aa?.external]).toEqual([false, true])
    s.store.close()
  })

  test('证据与角色文件不一致时按不能读外部内容判，没有查询权', async () => {
    const s = await setup()
    const access = hubSampleAccess({
      home: s.home,
      store: () => s.store,
      readsExternal: () => false,
    })
    expect((await access.open('feed', await s.principal('fr')))?.canQuery).toBe(false)
    s.store.close()
  })

  test('数据源没了为 null；身份变了（改成内部）旧采样按已清除处理', async () => {
    const s = await setup()
    const access = hubSampleAccess({
      home: s.home,
      store: () => s.store,
      readsExternal: (id) => (id === 'fr' ? true : null),
    })
    expect(await access.open('gone', await s.principal('fr'))).toBeNull()
    handEditSource(s.home, 'feed', { ...FEED, origin: 'internal' })
    const view = await access.open('feed', await s.principal('fr'))
    expect(view?.external).toBe(false)
    expect(view?.lookup(s.store.libraryId, [s.row]).get(s.row) ?? null).toBeNull()
    s.store.close()
  })
})

test('真实中枢：签发前登记写入者，签发后查询、领取和读说明按当前权限', async () => {
  const home = await roleHome(roots)
  let h = await startDataHub(home)
  try {
    const reader = {
      name: '读订阅',
      kind: 'automated',
      workspaces: [WS],
      can: ['data_put', 'data_query'],
    }
    for (const id of ['fr', 'aa']) {
      const add = await h.user('/v1/roles', { ...reader, id, reads_external: id === 'fr' })
      expect(add.status).toBe(201)
    }
    await h.addSource('feed', FEED)
    const issue = async (id: string) => {
      const reply = await h.user(`/v1/roles/${id}/credentials`, {})
      expect(reply.status).toBe(201)
      return reply.body.data.secret as string
    }
    const fr = await issue('fr')
    const aa = await issue('aa')
    const mark = randomBytes(12).toString('hex')
    const body = { samples: [{ text: mark, status: 'fail' }] }
    const put = await h.call('/v1/data/feed', fr, { body })
    expect(put.status).toBe(200)
    expect((await h.call('/v1/data/feed', aa, { body })).status).toBe(404)
    const { lib, rows } = put.body.data.refs
    await h.stop()
    // 第 4 节尚未接线，只用夹具补上同一批采样对应的越线和建单。
    const ledger = await openLedger(raindownPaths(home).ledgerDb)
    const { id } = (() => {
      try {
        return hubTriage(ledger, { workspace: WS, role: 'fr', source: 'feed', lib, rows })
      } finally {
        ledger.close()
      }
    })()
    h = await startDataHub(home)
    const task = `/v1/tasks/${id}`
    for (const token of [aa, fr]) {
      const q = await h.call('/v1/data/feed', token)
      expect([q.status, q.text.includes(mark)]).toEqual(token === fr ? [200, true] : [404, false])
      const claim = await h.call(`${task}/claim`, token, { body: {} })
      expect([claim.status, claim.text.includes(mark)]).toEqual(
        token === fr ? [200, true] : [403, false],
      )
      const shown = await h.call(task, token)
      expect([shown.status, shown.text.includes(mark)]).toEqual([200, token === fr])
      const rpc = await h.call('/v1/mcp', token, {
        body: callMsg('task_show', { id }),
        headers: { Accept: ACCEPT },
      })
      expect(rpc.status).toBe(200)
      const network = toolDoc(rpc.body)
      const normalize = (value: unknown) =>
        JSON.stringify(value).replaceAll(/RD-[0-9a-f]{16}/g, 'RD-tag')
      expect([
        network.isError,
        normalize(network.body.data) === normalize(shown.body.data),
      ]).toEqual([false, true])
    }
    expect((await h.call('/v1/sources', fr)).text.includes('feed')).toBe(true)
    expect((await h.call(`${task}?section=history`, fr)).status).toBe(200)
    writePrincipal(home, 'fr', { ...reader, reads_external: false })
    for (const [path, o] of [
      ['/v1/data/feed', {}],
      ['/v1/data/feed', { body }],
      ['/v1/sources', {}],
      [task, {}],
      [`${task}?section=history`, {}],
    ] as const) {
      const r = await h.call(path, fr, o)
      expect([r.body.error?.code, r.text.includes(mark)]).toEqual(['role_unavailable', false])
    }
    const bad = await h.user('/v1/sources', { ...FEED, origin: 'internal', id: 'inside' })
    expect(bad.body.error?.code).toBe('invalid_data_source')
    writePrincipal(home, 'fr', { ...reader, reads_external: true })
    expect((await h.call(task, fr)).text.includes(mark)).toBe(true)
  } finally {
    await h.stop()
  }
}, 15000)
