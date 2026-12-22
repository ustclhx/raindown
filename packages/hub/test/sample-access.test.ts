import { afterEach, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { loadPrincipal, type Principal, raindownPaths } from '@raindown/core'
import { openObservations, type SampleSource } from '../src/data/observations.ts'
import { hubSampleAccess } from '../src/data/sources.ts'
import { dataHome, handEditSource, WS } from './data-fixtures.ts'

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
