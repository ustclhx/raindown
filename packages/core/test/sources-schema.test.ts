import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  type DataSource,
  dataSourceOf,
  keyAcceptsSource,
  listSources,
  loadSource,
  parsePutDataRequest,
  probeCriteriaDigest,
  probeMinSamples,
  probeOutcomeOf,
  SOURCE_FILE_MAX_BYTES,
  SOURCE_RESERVED_IDS,
  type SourceSnapshot,
  type StatusSample,
  sameSourceIdentity,
  snapshotOf,
  sourceFile,
  sourceId,
  sourceStatus,
} from '../src/index.ts'
import { initTempHome } from './helpers.ts'

/** 数据源文件模式、收数据请求、监测状态与身份快照（add-observations-and-triage 1A.1、1A.2）。 */

const push = { name: '站点', workspace: 'ws/product-res', origin: 'internal' }
const probe = (every: number, extra: Record<string, unknown> = {}) => ({
  ...push,
  probe: { url: 'https://example.com/health', every_minutes: every },
  ...extra,
})
const ok = (raw: unknown) => sourceFile.safeParse(raw).success
const paths = (raw: unknown) => {
  const r = sourceFile.safeParse(raw)
  return r.success ? [] : r.error.issues.map((i) => i.path.join('.'))
}

describe('数据源文件模式（D2）', () => {
  test('最小文件补上缺省值；未知键整份拒绝', () => {
    const r = sourceFile.parse(push)
    expect(r.retention_days).toBe(7)
    expect(r.max_samples).toBe(10_000)
    expect(ok({ ...push, id: 'site' })).toBe(false)
    expect(ok({ ...push, provenance: { external: true, via: ['source:x'] } })).toBe(false)
  })

  test('保留期 1、2、90、91', () => {
    expect([1, 2, 90, 91].map((d) => ok({ ...push, retention_days: d }))).toEqual([
      false,
      true,
      true,
      false,
    ])
  })

  test('探测间隔只能取登记的值：7 被拒，5 通过', () => {
    expect(ok(probe(5, { max_samples: 576 }))).toBe(true)
    expect(paths(probe(7, { max_samples: 10_000 }))).toContain('probe.every_minutes')
  })

  test('探测与写入名单、expect_every_minutes 互斥；外部数据源不能探测', () => {
    expect(paths(probe(5, { writers: ['bot-a'] }))).toEqual(['writers'])
    expect(paths(probe(5, { expect_every_minutes: 5 }))).toEqual(['expect_every_minutes'])
    expect(paths(probe(5, { origin: 'external' }))).toEqual(['probe'])
    expect(ok({ ...push, origin: 'external', writers: ['bot-a'], expect_every_minutes: 30 })).toBe(
      true,
    )
  })

  test('每 5 分钟探测时 max_samples 575 被拒、576 通过（两天的探测次数）', () => {
    expect(probeMinSamples(5)).toBe(576)
    expect(paths(probe(5, { max_samples: 575 }))).toEqual(['max_samples'])
    expect(ok(probe(5, { max_samples: 576 }))).toBe(true)
  })

  test('标识规则与保留名', () => {
    expect(sourceId.safeParse('site').success).toBe(true)
    for (const bad of ['a', 'Site', '1site', `s${'a'.repeat(32)}`, 'site_1'])
      expect(sourceId.safeParse(bad).success).toBe(false)
    for (const reserved of SOURCE_RESERVED_IDS)
      expect(sourceId.safeParse(reserved).success).toBe(false)
  })

  test('探测地址与鉴权：只接受 secret:// 引用；带鉴权必须 https 或数字回环', () => {
    const auth = (url: string, authorization: string) =>
      ok({ ...push, probe: { url, every_minutes: 60, authorization } })
    expect(auth('https://example.com/h', 'secret://site/token')).toBe(true)
    expect(auth('http://127.0.0.1:8080/h', 'secret://site/token')).toBe(true)
    expect(auth('http://localhost:8080/h', 'secret://site/token')).toBe(false)
    expect(auth('http://example.com/h', 'secret://site/token')).toBe(false)
    expect(auth('https://example.com/h', ['Bearer', 'abc'].join(' '))).toBe(false)
    expect(ok({ ...push, probe: { url: 'ftp://example.com', every_minutes: 60 } })).toBe(false)
    expect(
      ok({ ...push, probe: { url: 'https://example.com', every_minutes: 60, expect_text: '' } }),
    ).toBe(false)
  })

  test('判据摘要只看地址、期望状态与文字，换鉴权引用不变', () => {
    const a = { url: 'https://example.com/h', every_minutes: 5 }
    const d = probeCriteriaDigest(a)
    expect(d).toMatch(/^[0-9a-f]{64}$/)
    expect(probeCriteriaDigest({ ...a, authorization: 'secret://x/y' })).toBe(d)
    expect(probeCriteriaDigest({ ...a, every_minutes: 10 })).toBe(d)
    expect(probeCriteriaDigest({ ...a, expect_text: 'ok' })).not.toBe(d)
    expect(probeCriteriaDigest({ ...a, expect_status: [204] })).not.toBe(d)
  })
})

describe('读取数据源文件', () => {
  let home = ''
  afterEach(() => {
    if (home) rmSync(dirname(home), { recursive: true, force: true })
    home = ''
  })
  const write = (id: string, text: string) => {
    const p = join(home, 'config', 'sources', `${id}.yaml`)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, text)
  }

  test('合法、不存在、不合法（报出文件与字段）、项目不存在、超过 16 KiB', async () => {
    home = await initTempHome('raindown-sources-')
    write('site', 'name: 站点\nworkspace: ws/product-res\norigin: internal\n')
    write('bad', 'name: 站点\nworkspace: ws/product-res\norigin: internal\nretention_days: 91\n')
    write('lost', 'name: 站点\nworkspace: ws/nowhere\norigin: internal\n')
    write(
      'big',
      `name: 站点\nworkspace: ws/product-res\norigin: internal\n#${'x'.repeat(SOURCE_FILE_MAX_BYTES)}\n`,
    )
    const site = await loadSource(home, 'site')
    expect(site.ok && site.data.id).toBe('site')
    const missing = await loadSource(home, 'nope')
    expect(!missing.ok && missing.error.code).toBe('not_found')
    const bad = await loadSource(home, 'bad')
    expect(!bad.ok && bad.error.code).toBe('invalid_data_source')
    const details = !bad.ok
      ? (bad.error.details as { file: string; problems: { path: string }[] })
      : null
    expect(details?.file).toBe('config/sources/bad.yaml')
    expect(details?.problems.map((p) => p.path)).toEqual(['retention_days'])
    const lost = await loadSource(home, 'lost')
    expect(
      !lost.ok && (lost.error.details as { problems: { path: string }[] }).problems[0]?.path,
    ).toBe('workspace')
    const big = await loadSource(home, 'big')
    expect(!big.ok && big.error.code).toBe('invalid_data_source')
    // 保留名、不合法的标识当作不存在。
    const reserved = await loadSource(home, 'list')
    expect(!reserved.ok && reserved.error.code).toBe('not_found')
    const all = await listSources(home)
    expect(all.entries.map((e) => `${e.id} ${e.ok}`)).toEqual([
      'bad false',
      'big false',
      'lost false',
      'site true',
    ])
  })
})

describe('收数据请求（D3）', () => {
  const now = Date.parse('2026-12-21T08:00:00.000Z')
  const parse = (raw: unknown) => parsePutDataRequest(raw, now)

  test('合法批次；四项至少一个；未知键整批拒绝', () => {
    expect(parse({ samples: [{ subject: 'home', status: 'ok' }, { value: 1.5 }] }).ok).toBe(true)
    expect(parse({ samples: [{ subject: 'home' }] }).ok).toBe(false)
    expect(parse({ samples: [{ status: 'ok' }, { status: 'ok', source: 'x' }] }).ok).toBe(false)
    expect(parse({ samples: [] }).ok).toBe(false)
    expect(parse({ samples: [{ status: 'unknown' }] }).ok).toBe(false)
    expect(parse({ samples: [{ value: Number.POSITIVE_INFINITY }] }).ok).toBe(false)
  })

  test('观测时间窗口：早于 7 天、晚于 5 分钟都拒绝', () => {
    const at = (ms: number) =>
      parse({ samples: [{ status: 'ok', observed_at: new Date(ms).toISOString() }] }).ok
    expect(at(now - 7 * 86_400_000)).toBe(true)
    expect(at(now - 7 * 86_400_000 - 1)).toBe(false)
    expect(at(now + 5 * 60_000)).toBe(true)
    expect(at(now + 5 * 60_000 + 1)).toBe(false)
  })

  test('错误说明不回显动态键和值：fields 的键名带标记串时，整份错误里找不到它', () => {
    const marker = ['MARK', 'ER', '-7f3a'].join('')
    const r = parse({
      samples: [
        {
          status: 'ok',
          fields: { [`${marker}`]: 1, __proto__x: 2 },
          text: marker,
          [`${marker}k`]: 1,
        },
      ],
    })
    const dump = JSON.stringify(r)
    expect(r.ok).toBe(false)
    expect(dump.includes(marker)).toBe(false)
    // 值同样不回显：超长原文。
    const long = parse({ samples: [{ text: `${marker}${'字'.repeat(2000)}` }] })
    expect(long.ok).toBe(false)
    expect(JSON.stringify(long).includes(marker)).toBe(false)
  })

  test('fields 自带 __proto__ 键被拒，不污染原型', () => {
    const raw = JSON.parse('{"samples":[{"status":"ok","fields":{"__proto__":{"x":1}}}]}')
    expect(parse(raw).ok).toBe(false)
    expect(({} as Record<string, unknown>).x).toBeUndefined()
  })
})

describe('探测结果码分类（D6）', () => {
  test('三类与 http_<码>', () => {
    expect(
      [
        'ok',
        'http_503',
        'http_302',
        'timeout',
        'text_missing',
        'secret_missing',
        'local_network',
      ].map(probeOutcomeOf),
    ).toEqual(['ok', 'fail', 'fail', 'fail', 'fail', 'unknown', 'unknown'])
    expect(probeOutcomeOf('http_999')).toBeNull()
    expect(probeOutcomeOf('weird')).toBeNull()
  })
})

describe('监测状态 sourceStatus（D7）', () => {
  const now = Date.parse('2026-12-21T08:00:00.000Z')
  const src: Pick<DataSource, 'workspace' | 'origin' | 'probe' | 'expect_every_minutes'> = {
    workspace: 'ws/demo',
    origin: 'internal',
    probe: { url: 'https://example.com', every_minutes: 5 },
  }
  const s = (
    agoMs: number,
    status: StatusSample['status'],
    extra: Partial<StatusSample> = {},
  ): StatusSample => ({
    row: 1,
    received_at: now - agoMs,
    expires_at: now + 86_400_000,
    workspace: 'ws/demo',
    origin: 'internal',
    subject_key: 'aaaaaaaaaaaa',
    status,
    code: status === 'ok' ? 'ok' : status === 'fail' ? 'http_503' : 'timeout',
    ...extra,
  })
  const interval = 5 * 60_000

  test('同毫秒按行号取最后一条，不依赖查询顺序', () => {
    const rows = [s(0, 'ok', { row: 2 }), s(0, 'fail')]
    expect(sourceStatus(rows, src, now).state).toBe('ok')
    expect(sourceStatus(rows.reverse(), src, now).state).toBe('ok')
  })
  test('四种状态逐行', () => {
    expect(sourceStatus([], src, now)).toEqual({ state: 'no_data' })
    expect(sourceStatus([s(60_000, 'ok')], src, now).state).toBe('ok')
    expect(sourceStatus([s(60_000, 'fail')], src, now)).toEqual({
      state: 'failing',
      failing_subjects: ['aaaaaaaaaaaa'],
      last_received_at: now - 60_000,
    })
    expect(sourceStatus([s(interval * 10, 'ok')], src, now).state).toBe('interrupted')
  })

  test('恰好 2.5 倍不算中断，多 1 毫秒算', () => {
    expect(sourceStatus([s(2.5 * interval, 'ok')], src, now).state).toBe('ok')
    const late = sourceStatus([s(2.5 * interval + 1, 'ok')], src, now)
    expect(late).toEqual({
      state: 'interrupted',
      since: now - 2.5 * interval - 1,
      last_received_at: now - 2.5 * interval - 1,
    })
  })

  test('"自 <时间> 起没收到新数据"取最后一条真正测到的；只有采样自带的本机原因才写原因', () => {
    const r = sourceStatus(
      [
        s(3 * interval, 'ok'),
        s(2 * interval, 'unknown', { code: 'local_network' }),
        s(interval, 'unknown', { code: 'secret_missing' }),
      ],
      src,
      now,
    )
    expect(r).toEqual({
      state: 'interrupted',
      since: now - 3 * interval,
      reason: 'secret_missing',
      last_received_at: now - interval,
    })
    // 超时这类对方原因不算本机原因，不写原因。
    const t = sourceStatus([s(interval, 'unknown', { code: 'timeout' })], src, now)
    expect(t.state === 'interrupted' && 'reason' in t).toBe(false)
  })

  test('只算快照一致、没过期的采样', () => {
    expect(sourceStatus([s(60_000, 'fail', { origin: 'external' })], src, now)).toEqual({
      state: 'no_data',
    })
    expect(sourceStatus([s(60_000, 'fail', { workspace: 'ws/other' })], src, now)).toEqual({
      state: 'no_data',
    })
    expect(sourceStatus([s(60_000, 'fail', { expires_at: now })], src, now)).toEqual({
      state: 'no_data',
    })
  })
})

describe('身份快照 sameSourceIdentity（D2）', () => {
  const a: SourceSnapshot = { id: 'site', workspace: 'ws/demo', origin: 'internal' }

  test('改项目、改来源、改标识各返回不同；不存在也不同', () => {
    expect(sameSourceIdentity(a, { ...a, workspace: 'ws/other' })).toBe(false)
    expect(sameSourceIdentity(a, { ...a, origin: 'external' })).toBe(false)
    expect(sameSourceIdentity(a, { ...a, id: 'site2' })).toBe(false)
    expect(sameSourceIdentity(a, null)).toBe(false)
  })

  test('同名同项目同来源重建、A→B→A 都算相同；已撤销的密钥仍拒绝', () => {
    const rebuilt = dataSourceOf(
      'site',
      sourceFile.parse({
        name: '新名字',
        workspace: 'ws/demo',
        origin: 'internal',
        retention_days: 30,
      }),
    )
    expect(sameSourceIdentity(a, snapshotOf(rebuilt))).toBe(true)
    // A→B→A：只比出发与返回两个时刻。
    const b = { ...a, workspace: 'ws/other' }
    const start = a
    const middle = b
    const end = { ...a }
    expect(sameSourceIdentity(start, middle)).toBe(false)
    expect(sameSourceIdentity(start, end)).toBe(true)
    expect(keyAcceptsSource({ revoked: false, source: a }, rebuilt)).toBe(true)
    expect(keyAcceptsSource({ revoked: true, source: a }, rebuilt)).toBe(false)
    expect(keyAcceptsSource({ revoked: false, source: a }, null)).toBe(false)
    const probed = dataSourceOf(
      'site',
      sourceFile.parse({
        name: '站点',
        workspace: 'ws/demo',
        origin: 'internal',
        probe: { url: 'https://example.com', every_minutes: 60 },
      }),
    )
    expect(keyAcceptsSource({ revoked: false, source: a }, probed)).toBe(false)
  })
})
