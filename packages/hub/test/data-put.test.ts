import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { existsSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { dataPutOp, dataQueryOp, parseOperationInput, raindownPaths } from '@raindown/core'
import { createSourceService } from '../src/data/sources.ts'
import type { HubTokenStore } from '../src/server/tokens.ts'
import {
  type DataHub,
  dataHome,
  handEditSource,
  OTHER_WS,
  ROLE_TOKENS,
  sampleRows,
  slowPost,
  startDataHub,
  WS,
} from './data-fixtures.ts'
import { cleanRoots } from './roles-fixtures.ts'

/**
 * 收数据口（add-observations-and-triage 2.3–2.5，D3、D4）：三种写入者、读完请求体再核、整批原子、
 * 来源不能伪造、接入密钥只能写自己的数据源。被拒时断言采样行数与账本序号都不变。
 * 断言先算布尔值再比：失败时不打印采样原文和密钥。
 */

const roots: string[] = []
afterAll(() => cleanRoots(roots))
const running: DataHub[] = []
afterEach(async () => {
  for (const h of running.splice(0)) await h.stop()
})

const FEED = { name: '外部订阅', workspace: WS, origin: 'external', writers: ['fr'] }
const SITE_LOG = { name: '站点日志', workspace: WS, origin: 'internal', writers: ['logbot'] }

async function setup(): Promise<DataHub> {
  const home = await dataHome(roots)
  const h = await startDataHub(home)
  running.push(h)
  await h.addSource('feed', FEED)
  await h.addSource('site-log', SITE_LOG)
  return h
}

const put = (h: DataHub, source: string, token: string, body: unknown) =>
  h.call(`/v1/data/${source}`, token, { body })
const one = { samples: [{ subject: 'home', status: 'ok', value: 1 }] }

/** 被拒的写：行数与账本序号都不变。 */
async function unchanged(h: DataHub, run: () => Promise<unknown>) {
  const rows = await sampleRows(h.home)
  const seq = await h.seq()
  await run()
  expect([await sampleRows(h.home), await h.seq()]).toEqual([rows, seq])
}

describe('三种写入者', () => {
  test('本人用命令行推一条：写入者为本人，查数据能读到它', async () => {
    const h = await setup()
    // 命令行按 config/hub.yaml 的端口找中枢。
    writeFileSync(raindownPaths(h.home).hubConfig, `port: ${h.hub.port}\n`)
    const ctx = { home: h.home, actor: 'user', via: 'cli' as const }
    const put = await dataPutOp.run({ source: 'feed', status: 'fail', text: '第一条' }, ctx)
    expect(put.ok && put.data.count).toBe(1)
    const q = await dataQueryOp.run({ source: 'feed' }, ctx)
    if (!q.ok) throw new Error(q.error.code)
    expect(q.data.samples.map((s) => [s.writer, s.status])).toEqual([['user', 'fail']])
    const text = q.data.samples[0]?.text ?? []
    expect(text.map((i) => q.data.data[i]?.text.includes('第一条'))).toEqual([true])
  })

  test('一批里有一条不合法：整批 400，说明指出 samples.1.fields，不含键名和值，行数不变', async () => {
    const h = await setup()
    const secretKey = `k${randomBytes(6).toString('hex')}`
    const secretValue = `v${randomBytes(6).toString('hex')}`
    const fields = Object.fromEntries(
      Array.from({ length: 17 }, (_, i) => [`${secretKey}${i}`, `${secretValue}${i}`]),
    )
    await unchanged(h, async () => {
      const r = await put(h, 'feed', h.userToken, {
        samples: [{ value: 1 }, { value: 2, fields }, { value: 3 }],
      })
      expect([r.status, r.body.error?.code]).toEqual([400, 'invalid_arguments'])
      expect(r.text.includes('samples.1.fields')).toBe(true)
      expect([r.text.includes(secretKey), r.text.includes(secretValue)]).toEqual([false, false])
    })
  })

  test('不在写入名单的角色：403 source_not_writable，零写入；名单里的角色写成功且不触发规则', async () => {
    const h = await setup()
    await unchanged(h, async () => {
      const r = await put(h, 'site-log', ROLE_TOKENS.aa, one)
      expect([r.status, r.body.error?.code]).toEqual([403, 'source_not_writable'])
    })
    const ok = await put(h, 'site-log', ROLE_TOKENS.logbot, one)
    expect(ok.status).toBe(200)
    expect(ok.body.data).toMatchObject({ source: 'site-log', count: 1, judged: false })
    expect(typeof ok.body.data.note).toBe('string')
  })

  test('角色看不到的数据源与不存在的返回逐字相同的 404', async () => {
    const h = await setup()
    // bb 进不了 ws/demo：site-log 对它不存在。
    const hidden = await put(h, 'site-log', ROLE_TOKENS.bb, one)
    const missing = await put(h, 'nowhere', ROLE_TOKENS.bb, one)
    expect(hidden.status).toBe(404)
    expect(hidden.text.length > 0).toBe(true)
    expect(hidden.text).toBe(missing.text)
  })

  test('探测数据源不接受任何写入', async () => {
    const h = await setup()
    await h.addSource('site-health', {
      name: '官网',
      workspace: WS,
      origin: 'internal',
      probe: { url: 'http://127.0.0.1:9/healthz', every_minutes: 5 },
    })
    await unchanged(h, async () => {
      const r = await put(h, 'site-health', h.userToken, one)
      expect([r.status, r.body.error?.code]).toEqual([403, 'source_not_writable'])
    })
  })

  test('请求体不是 JSON 415，超过 256 KiB 413，都零写入', async () => {
    const h = await setup()
    await unchanged(h, async () => {
      const r = await h.call('/v1/data/feed', h.userToken, {
        body: one,
        headers: { 'Content-Type': 'text/plain' },
      })
      expect([r.status, r.body.error?.code]).toEqual([415, 'unsupported_media_type'])
      const big = await put(h, 'feed', h.userToken, {
        samples: [{ text: 'x'.repeat(300 * 1024) }],
      })
      expect([big.status, big.body.error?.code]).toEqual([413, 'body_too_large'])
    })
  })
})

describe('来源不能伪造（D3）', () => {
  test('伪装成内部来源：请求体带 origin 400；请求头带来源照常收下但仍是外部；写内部数据源 403', async () => {
    const h = await setup()
    const key = await h.issueKey('feed')
    const seq = await h.seq()
    const rows = await sampleRows(h.home)
    const a = await put(h, 'feed', key.secret, { ...one, origin: 'internal' })
    expect(a.status).toBe(400)
    const b = await h.call('/v1/data/feed', key.secret, {
      body: one,
      headers: { 'X-Raindown-Origin': 'internal' },
    })
    expect(b.status).toBe(200)
    const c = await put(h, 'site-log', key.secret, one)
    expect([c.status, c.body.error?.code]).toEqual([403, 'forbidden'])
    expect([await sampleRows(h.home), await h.seq()]).toEqual([rows + 1, seq])
    const q = await h.call('/v1/data/feed', h.userToken)
    expect(q.body.data.provenance).toEqual({ external: true, via: ['source:feed'] })
    expect(q.body.data.data.every((d: { external: boolean }) => d.external)).toBe(true)
    expect(q.body.data.samples.map((s: { writer: string }) => s.writer)).toEqual(['key'])
  })

  test('角色绕道写内部：能读外部内容的角色写内部数据源 403 source_not_writable，零写入', async () => {
    const h = await setup()
    await unchanged(h, async () => {
      const r = await put(h, 'site-log', ROLE_TOKENS.fr, one)
      expect([r.status, r.body.error?.code]).toEqual([403, 'source_not_writable'])
    })
    // 它能写外部数据源 feed（在写入名单里）。
    expect((await put(h, 'feed', ROLE_TOKENS.fr, one)).status).toBe(200)
  })

  test('手改来源：读不到之前的 5 条；那把密钥推送 401、零写入', async () => {
    const h = await setup()
    const key = await h.issueKey('feed')
    const five = { samples: Array.from({ length: 5 }, (_, i) => ({ value: i })) }
    expect((await put(h, 'feed', key.secret, five)).status).toBe(200)
    handEditSource(h.home, 'feed', { ...FEED, origin: 'internal', writers: [] })
    const q = await h.call('/v1/data/feed', h.userToken)
    expect([q.status, q.body.data.samples.length]).toEqual([200, 0])
    await unchanged(h, async () => {
      const r = await put(h, 'feed', key.secret, one)
      expect([r.status, r.body.error?.code]).toEqual([401, 'unauthorized'])
    })
  })

  test('删掉后换项目同名重建：新的显示暂无数据；能进新项目、不能进旧项目的角色查不到旧采样', async () => {
    const h = await setup()
    expect((await put(h, 'feed', h.userToken, one)).status).toBe(200)
    expect((await h.user('/v1/sources/feed/remove', {})).status).toBe(200)
    await h.addSource('feed', { name: '换了项目', workspace: OTHER_WS, origin: 'internal' })
    const show = await h.user('/v1/sources/feed')
    expect(show.body.data.status).toEqual({ state: 'no_data' })
    const q = await h.call('/v1/data/feed', ROLE_TOKENS.bb)
    expect([q.status, q.body.data.samples.length]).toEqual([200, 0])
    expect((await h.call('/v1/data/feed', h.userToken)).body.data.samples).toEqual([])
  })
})

describe('接入密钥（D4）', () => {
  test('删除数据源：两把密钥立即失效（推送 401），文件删除，已存的采样不当场删', async () => {
    const h = await setup()
    const k1 = await h.issueKey('feed')
    const k2 = await h.issueKey('feed')
    expect((await put(h, 'feed', k1.secret, one)).status).toBe(200)
    const removed = await h.user('/v1/sources/feed/remove', {})
    expect(removed.status).toBe(200)
    expect(removed.body.data.revoked_keys.sort()).toEqual([k1.id, k2.id].sort())
    expect(existsSync(`${raindownPaths(h.home).config}/sources/feed.yaml`)).toBe(false)
    const rows = await sampleRows(h.home)
    for (const k of [k1, k2]) {
      const r = await put(h, 'feed', k.secret, one)
      expect([r.status, r.body.error?.code]).toEqual([401, 'unauthorized'])
    }
    expect(await sampleRows(h.home)).toBe(rows)
    expect(rows).toBe(1)
  })

  test('用密钥读任务、连网络入口：都 403 forbidden，不执行任何操作', async () => {
    const h = await setup()
    const key = await h.issueKey('feed')
    await unchanged(h, async () => {
      const tasks = await h.call('/v1/tasks', key.secret)
      expect([tasks.status, tasks.body.error?.code]).toEqual([403, 'forbidden'])
      const mcp = await h.call('/v1/mcp', key.secret, {
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        headers: { Accept: 'application/json, text/event-stream' },
      })
      expect([mcp.status, mcp.body.error?.code]).toEqual([403, 'forbidden'])
    })
  })

  test('撤销后推送：401 unauthorized，零写入；密钥文件删掉', async () => {
    const h = await setup()
    const key = await h.issueKey('feed')
    expect((await h.user(`/v1/source-keys/${key.id}/revoke`, {})).status).toBe(200)
    expect(existsSync(key.file)).toBe(false)
    await unchanged(h, async () => {
      const r = await put(h, 'feed', key.secret, one)
      expect([r.status, r.body.error?.code]).toEqual([401, 'unauthorized'])
    })
  })

  test('签发：201 只这一次带明文、不缓存；文件 0600、目录 0700；重启中枢后密钥仍有效、文件仍在', async () => {
    const home = await dataHome(roots)
    const first = await startDataHub(home)
    await first.addSource('feed', FEED)
    const issued = await first.user('/v1/sources/feed/keys', { note: '订阅系统' })
    expect(issued.status).toBe(201)
    const secret = issued.body.data.secret as string
    const file = issued.body.data.credential_file as string
    expect(secret.startsWith('fhk_')).toBe(true)
    expect((statSync(file).mode & 0o777).toString(8)).toBe('600')
    expect((statSync(dirname(file)).mode & 0o777).toString(8)).toBe('700')
    // 之后再看这个数据源：只有编号，没有明文。
    const show = await first.user('/v1/sources/feed')
    expect(show.text.includes(secret)).toBe(false)
    expect(show.body.data.keys.map((k: { id: string }) => k.id)).toEqual([issued.body.data.key.id])
    await first.stop()
    const second = await startDataHub(home)
    running.push(second)
    expect(existsSync(file)).toBe(true)
    expect((await put(second, 'feed', secret, one)).status).toBe(200)
  })

  test('只能签给推送类数据源：探测类、不存在的都拒绝', async () => {
    const h = await setup()
    await h.addSource('site-health', {
      name: '官网',
      workspace: WS,
      origin: 'internal',
      probe: { url: 'http://127.0.0.1:9/healthz', every_minutes: 5 },
    })
    const probe = await h.user('/v1/sources/site-health/keys', {})
    expect([probe.status, probe.body.error?.code]).toEqual([422, 'invalid_data_source'])
    expect((await h.user('/v1/sources/nowhere/keys', {})).status).toBe(404)
  })

  test('放行只看路径逐字：百分号编码、多余斜杠、结尾斜杠、HEAD、OPTIONS、网页与网络入口都拒绝', async () => {
    const h = await setup()
    const key = await h.issueKey('feed')
    await unchanged(h, async () => {
      for (const [method, path] of [
        ['POST', '/v1/data/%66eed'],
        ['POST', '/v1/data/FEED'],
        ['POST', '/v1//data/feed'],
        ['POST', '/v1/data//feed'],
        ['POST', '/v1/data/feed/'],
        ['HEAD', '/v1/data/feed'],
        ['OPTIONS', '/v1/data/feed'],
        ['GET', '/v1/data/feed'],
        ['GET', '/ui'],
        ['GET', '/ui/tasks'],
        ['POST', '/v1/mcp'],
      ] as const) {
        const res = await fetch(`${h.hub.url}${path}`, {
          method,
          headers: { Authorization: `Bearer ${key.secret}`, 'Content-Type': 'application/json' },
          ...(method === 'POST' ? { body: JSON.stringify(one) } : {}),
        })
        await res.body?.cancel()
        expect(
          `${method} ${path} ${res.status >= 400 && res.status !== 405 ? 'rejected' : res.status}`,
        ).toBe(`${method} ${path} rejected`)
      }
    })
  })

  test('三种凭据互相冒充（大小写、空格变体）：一律拒绝，零写入', async () => {
    const h = await setup()
    const key = await h.issueKey('feed')
    const keyActor = `key:${key.id}`
    const cases: [string, string][] = []
    for (const variant of [keyActor, keyActor.toUpperCase(), ` ${keyActor}`, `${keyActor} `]) {
      cases.push([h.userToken, variant], [ROLE_TOKENS.fr, variant])
    }
    for (const variant of ['user', 'USER', ' user', 'user ', 'role:fr', 'ROLE:fr', ' role:fr']) {
      cases.push([key.secret, variant])
    }
    for (const variant of ['user', 'User', ' user']) cases.push([ROLE_TOKENS.fr, variant])
    await unchanged(h, async () => {
      for (const [token, actor] of cases) {
        const r = await h.call('/v1/data/feed', token, {
          body: one,
          headers: { 'X-Raindown-Actor': actor },
        })
        expect(`${JSON.stringify(actor)} ${r.status >= 400}`).toBe(`${JSON.stringify(actor)} true`)
      }
    })
  })
})

describe('读完请求体再核（D3）', () => {
  const body = JSON.stringify({
    samples: Array.from({ length: 20 }, (_, i) => ({ subject: `s${i}`, value: i })),
  })

  test('慢请求途中撤销密钥：整批拒绝、行数不变', async () => {
    const h = await setup()
    const key = await h.issueKey('feed')
    await unchanged(h, async () => {
      const r = await slowPost(h.hub.url, '/v1/data/feed', key.secret, body, async () => {
        expect((await h.user(`/v1/source-keys/${key.id}/revoke`, {})).status).toBe(200)
      })
      expect([r.status, r.body.error?.code]).toEqual([401, 'unauthorized'])
    })
  })

  test('慢请求途中改来源：整批拒绝、行数不变', async () => {
    const h = await setup()
    await unchanged(h, async () => {
      const r = await slowPost(h.hub.url, '/v1/data/feed', h.userToken, body, async () => {
        handEditSource(h.home, 'feed', { ...FEED, origin: 'internal', writers: [] })
      })
      expect([r.status, r.body.error?.code]).toEqual([403, 'source_not_writable'])
    })
  })

  test('慢请求途中把角色移出写入名单：整批拒绝、行数不变', async () => {
    const h = await setup()
    await unchanged(h, async () => {
      const r = await slowPost(h.hub.url, '/v1/data/feed', ROLE_TOKENS.fr, body, async () => {
        handEditSource(h.home, 'feed', { ...FEED, writers: [] })
      })
      expect([r.status, r.body.error?.code]).toEqual([403, 'source_not_writable'])
    })
  })

  test('反例：途中改了又改回（A→B→A），结束时与开始相同，照常写入', async () => {
    const h = await setup()
    const key = await h.issueKey('feed')
    const rows = await sampleRows(h.home)
    const r = await slowPost(h.hub.url, '/v1/data/feed', key.secret, body, async () => {
      handEditSource(h.home, 'feed', { ...FEED, origin: 'internal', writers: [] })
      handEditSource(h.home, 'feed', FEED)
    })
    expect(r.status).toBe(200)
    expect(await sampleRows(h.home)).toBe(rows + 20)
  })
})

test('命令行和工具校验不回显未知键，不能在送到中枢之前静默丢弃字段', () => {
  const marker = `x${randomBytes(10).toString('hex')}`
  for (const args of [{ [marker]: true }, { fields: JSON.parse('{"__proto__":1}') }]) {
    const r = parseOperationInput(dataPutOp, { source: 'feed', status: 'ok', ...args })
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r).includes(marker)).toBe(false)
  }
})

test('分块发送多字节文字，按收到的字节限制整批大小', async () => {
  const h = await setup()
  const chunk = new TextEncoder().encode('中'.repeat(1024))
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"samples":[{"text":"'))
      for (let i = 0; i < 86; i++) controller.enqueue(chunk)
      controller.enqueue(new TextEncoder().encode('"}]}'))
      controller.close()
    },
  })
  await unchanged(h, async () => {
    const r = await fetch(`${h.hub.url}/v1/data/feed`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${h.userToken}`, 'Content-Type': 'application/json' },
      body,
    })
    expect(r.status).toBe(413)
  })
})

test('删除重试时仍保存登记表，只有保存成功才能删源', async () => {
  const h = await setup()
  // 仅模拟持久化结果。第一次操作已修改内存状态，第二次仍须写盘。
  let saved = false
  let calls = 0
  const tokens = {
    sourceKeys: () => [{ id: 'demo', revoked_at: calls === 0 ? null : '已撤销' }],
    exclusive: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        revoke: async () => {
          calls++
          return { saved, outcomes: [] }
        },
      }),
  } as unknown as HubTokenStore
  const service = createSourceService({
    home: h.home,
    tokens,
    store: () => {
      throw new Error('删除不读采样')
    },
    readsExternal: () => false,
    now: Date.now,
  })
  for (let i = 0; i < 2; i++) {
    const r = await service.remove('feed')
    expect(r).toMatchObject({ ok: false, error: { code: 'hub_tokens_write_failed' } })
    expect((await h.user('/v1/sources/feed')).status).toBe(200)
  }
  saved = true
  expect((await service.remove('feed')).ok).toBe(true)
  expect(calls).toBe(3)
})
