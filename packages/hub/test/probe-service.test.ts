import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  initRaindownHome,
  type ProbeSnapshot,
  probeCriteriaDigest,
  raindownPaths,
  readSource,
  sourceStatus,
} from '@raindown/core'
import {
  type ObservationsStore,
  observationsPath,
  openObservations,
} from '../src/data/observations.ts'
import { queryPage } from '../src/data/query.ts'
import { statusOf } from '../src/data/sources.ts'
import { createProbeService, type ProbeService } from '../src/probe/service.ts'
import { type ProbeTarget, portReleased, startTarget } from './probe-target.ts'

/**
 * 探测服务与监测状态（add-observations-and-triage 第 3 节 3.2、3.8、3.10）：真实的读取器、采样文件和
 * 数据源文件，靶子是本机临时服务器，采样文件的时间可以拨。监测状态用 core 的同一个纯函数算
 * （数据源列表与详情的接线等第 2 节合并后接上）。覆盖 monitoring"监测状态"、address-probe"密钥缺失"
 * "探测结果"（途中改设置丢弃、取证记 source_changed）。
 */

const WS = 'ws/global'
const SOURCE = 'demo-site'
const MARK = ['svc', 'probe', 'mark'].join('-')

const roots: string[] = []
const targets: ProbeTarget[] = []
const closers: (() => void)[] = []
afterEach(async () => {
  for (const c of closers.splice(0)) c()
  for (const t of targets.splice(0)) {
    await t.close()
    expect(await portReleased(t.port)).toBe(true)
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

async function target(status = 200) {
  let code = status
  const t = await startTarget((_q, res) => {
    res.statusCode = code
    res.end(`${MARK} ok`)
  })
  targets.push(t)
  return Object.assign(t, {
    status(n: number) {
      code = n
    },
  })
}

interface Env {
  home: string
  store: ObservationsStore
  probes: ProbeService
  clock: { t: number }
  write(url: string | null, extra?: string[]): void
  samples(): ReturnType<ObservationsStore['read']>
  status(): ReturnType<typeof sourceStatus>
}

async function env(o: { secret?: string | null } = {}): Promise<Env> {
  const root = mkdtempSync(join(tmpdir(), 'raindown-probe-svc-'))
  roots.push(root)
  const home = join(root, 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  mkdirSync(join(raindownPaths(home).config, 'sources'), { recursive: true })
  const clock = { t: Date.parse('2026-12-01T08:00:00Z') }
  const store = await openObservations(observationsPath(home), { now: () => clock.t })
  const probes = createProbeService({
    home,
    observations: () => store,
    secret: () => o.secret ?? undefined,
    timeoutMs: 3_000,
  })
  closers.push(() => {
    probes.stop()
    store.close()
  })
  const file = join(raindownPaths(home).config, 'sources', `${SOURCE}.yaml`)
  const write = (url: string | null, extra: string[] = []) =>
    writeFileSync(
      file,
      [
        'name: 官网',
        `workspace: ${WS}`,
        'origin: internal',
        ...(url === null
          ? ['expect_every_minutes: 10']
          : ['probe:', `  url: ${url}`, '  every_minutes: 5', ...extra]),
        '',
      ].join('\n'),
    )
  const samples = () => store.read({ id: SOURCE, workspace: WS, origin: 'internal' })
  const status = () =>
    sourceStatus(
      samples().map((s) => ({
        row: s.row,
        received_at: s.received_at,
        expires_at: s.expires_at,
        workspace: s.workspace,
        origin: s.origin,
        subject_key: s.subject_key,
        status: s.status,
        code: typeof s.probe?.code === 'string' ? s.probe.code : null,
      })),
      currentSource(home),
      clock.t,
    )
  return { home, store, probes, clock, write, samples, status }
}

let sourceCache: Parameters<typeof sourceStatus>[1] | null = null
function currentSource(_home: string) {
  if (!sourceCache) throw new Error('先读数据源')
  return sourceCache
}
async function loadCurrent(home: string) {
  const r = await readSource(home, SOURCE)
  if (r.state !== 'ok') throw new Error('数据源读不到')
  sourceCache = r.source
  return r.source
}

const MIN = 60_000

describe('计划与手动探测写采样', () => {
  test('写入者是中枢；只留状态、结果码、状态码、用时、是否命中、字节数，不含响应内容', async () => {
    const e = await env()
    const t = await target(200)
    e.write(t.url(), ['  expect_text: ok'])
    const r = await e.probes.probe(SOURCE, 'planned')
    expect(r.ok).toBe(true)
    const [s] = e.samples()
    expect(s).toMatchObject({ writer: 'hub', status: 'ok', text: null })
    expect(s?.probe).toMatchObject({
      code: 'ok',
      http_status: 200,
      matched: true,
      manual: false,
      every_minutes: 5,
    })
    expect(s?.value).toBe(s?.probe?.duration_ms as number)
    expect(JSON.stringify(e.samples()).includes(MARK)).toBe(false)
    // 再探一次：同样写一条，标"手动"。
    expect((await e.probes.probe(SOURCE, 'manual')).ok).toBe(true)
    expect(e.samples().at(-1)?.probe?.manual).toBe(true)
  })

  test('采样记下探测判据：改地址前后不同，只改间隔相同；手动探测也记；角色与本人查到的里没有它', async () => {
    const e = await env()
    const a = await target(200)
    const b = await target(200)
    const file = join(raindownPaths(e.home).config, 'sources', `${SOURCE}.yaml`)
    const put = (url: string, every: number) =>
      writeFileSync(
        file,
        `name: 官网\nworkspace: ${WS}\norigin: internal\nprobe:\n  url: ${url}\n  every_minutes: ${every}\n`,
      )
    put(a.url(), 5)
    await e.probes.probe(SOURCE, 'planned')
    put(a.url(), 10)
    await e.probes.probe(SOURCE, 'planned')
    put(b.url(), 10)
    await e.probes.probe(SOURCE, 'planned')
    await e.probes.probe(SOURCE, 'manual')
    const rows = e.samples()
    const crit = rows.map((r) => r.probe?.criteria)
    expect(crit.every((c) => typeof c === 'string' && /^[0-9a-f]{64}$/.test(c))).toBe(true)
    expect(crit[0] === crit[1]).toBe(true) // 只改间隔：相同
    expect(crit[1] === crit[2]).toBe(false) // 改地址：不同
    expect(crit[2]).toBe(crit[3])
    expect(rows.map((r) => r.probe?.every_minutes)).toEqual([5, 10, 10, 10])
    expect(rows[3]?.probe?.manual).toBe(true)

    // 角色与本人查数据走同一个装页函数：返回里没有 criteria；监测状态也没有。
    const secret = crit[0] as string
    const page = queryPage(
      { id: SOURCE, origin: 'internal' },
      e.store.libraryId,
      [...rows].reverse(),
      10,
    )
    expect(JSON.stringify(page).includes('criteria')).toBe(false)
    expect(JSON.stringify(page).includes(secret)).toBe(false)
    expect(page.samples).toHaveLength(4)
    const src = await loadCurrent(e.home)
    expect(crit[2]).toBe(probeCriteriaDigest(src.probe as NonNullable<typeof src.probe>))
    expect(JSON.stringify(statusOf(e.store, src, e.clock.t)).includes(secret)).toBe(false)
  })

  test('探测途中数据源的地址改了：这次丢弃，不写采样；取证记没测成 source_changed', async () => {
    const e = await env()
    const a = await target(200)
    const b = await target(200)
    e.write(a.url())
    a.hold()
    const pending = e.probes.probe(SOURCE, 'manual')
    await a.waitRequests(1)
    e.write(b.url())
    a.release()
    const r = await pending
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.code).toBe('invalid_data_source')
    expect(e.samples()).toHaveLength(0)
    expect(b.connections()).toBe(0)

    // 取证：按 a 时固定的快照出发，返回时地址已是 b。
    e.write(a.url())
    const src = await loadCurrent(e.home)
    const snap: ProbeSnapshot = {
      id: SOURCE,
      workspace: WS,
      origin: 'internal',
      criteria: probeCriteriaDigest(src.probe as NonNullable<typeof src.probe>),
    }
    a.hold()
    const ev = e.probes.evidence(snap)
    await a.waitRequests(2)
    e.write(b.url())
    a.release()
    expect(await ev).toEqual({ code: 'source_changed', outcome: 'unknown' })
    // 出发前就不一致：不发请求。
    expect(await e.probes.evidence(snap)).toEqual({ code: 'source_changed', outcome: 'unknown' })
    expect(b.connections()).toBe(0)
    // 不写采样、不动监测状态。
    expect(e.samples()).toHaveLength(0)
  })

  test('停止后取消在途探测，不写结果', async () => {
    const e = await env()
    const t = await target(200)
    e.write(t.url())
    t.hold()
    const pending = e.probes.probe(SOURCE, 'planned')
    await t.waitRequests(1)
    e.probes.stop()
    const r = await pending
    expect(r.ok).toBe(false)
    expect(e.samples()).toHaveLength(0)
    expect(e.probes.inflight()).toBe(0)
  })
})

describe('监测状态（monitoring）', () => {
  test('中枢停了两小时：下一次计划探测前显示监测中断和停机前最后一条的时间、不写原因；探测成功后正常', async () => {
    const e = await env()
    const t = await target(200)
    e.write(t.url())
    await loadCurrent(e.home)
    expect(e.status()).toEqual({ state: 'no_data' })
    expect((await e.probes.probe(SOURCE, 'planned')).ok).toBe(true)
    const last = e.clock.t
    e.clock.t += 120 * MIN
    expect(e.status()).toEqual({ state: 'interrupted', since: last, last_received_at: last })
    expect((await e.probes.probe(SOURCE, 'planned')).ok).toBe(true)
    expect(e.status()).toEqual({ state: 'ok', last_received_at: e.clock.t })
  })

  test('密钥缺失：不发请求，采样 unknown、结果码 secret_missing；监测中断，原因取不到登记的密钥', async () => {
    const e = await env({ secret: null })
    const t = await target(200)
    e.write(t.url(), ['  authorization: secret://probe/token'])
    await loadCurrent(e.home)
    const r = await e.probes.probe(SOURCE, 'planned')
    expect(r.ok).toBe(true)
    expect(t.connections()).toBe(0)
    expect(e.samples().at(-1)).toMatchObject({
      status: 'unknown',
      probe: { code: 'secret_missing' },
    })
    expect(e.status()).toMatchObject({ state: 'interrupted', reason: 'secret_missing' })
  })

  test('对方回 503：失败中', async () => {
    const e = await env()
    const t = await target(503)
    e.write(t.url())
    await loadCurrent(e.home)
    expect((await e.probes.probe(SOURCE, 'planned')).ok).toBe(true)
    expect(e.status()).toMatchObject({ state: 'failing' })
  })

  test('推送方不推了：每 10 分钟的推送数据源 30 分钟没收到，监测中断和最后一条的时间', async () => {
    const e = await env()
    e.write(null)
    await loadCurrent(e.home)
    const src = sourceCache as NonNullable<typeof sourceCache>
    e.store.write(
      { id: SOURCE, workspace: WS, origin: 'internal', retention_days: 7, max_samples: 10_000 },
      'key',
      [{ status: 'ok' }],
    )
    const last = e.clock.t
    e.clock.t += 30 * MIN
    expect(sourceStatus(statusSamples(e), src, e.clock.t)).toEqual({
      state: 'interrupted',
      since: last,
      last_received_at: last,
    })
  })

  test('安静运行 10 小时后停 1 分钟：不显示中断，也不推算停过', async () => {
    const e = await env()
    const t = await target(200)
    e.write(t.url())
    await loadCurrent(e.home)
    for (let i = 0; i < 120; i++) {
      expect((await e.probes.probe(SOURCE, 'planned')).ok).toBe(true)
      e.clock.t += 5 * MIN
    }
    // 最后一次之后多停 1 分钟（总共 6 分钟没新数据，不到间隔的 2.5 倍）。
    e.clock.t += 1 * MIN
    expect(e.status()).toMatchObject({ state: 'ok' })
  })
})

function statusSamples(e: Env) {
  return e.samples().map((s) => ({
    row: s.row,
    received_at: s.received_at,
    expires_at: s.expires_at,
    workspace: s.workspace,
    origin: s.origin,
    subject_key: s.subject_key,
    status: s.status,
    code: null,
  }))
}
