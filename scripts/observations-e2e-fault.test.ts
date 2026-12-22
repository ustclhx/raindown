import { afterAll, describe, expect, test } from 'bun:test'
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase, raindownPaths } from '../packages/core/src/index.ts'
import {
  addRole,
  createWorld,
  DAY,
  HOUR,
  type Json,
  local,
  MIN,
  marker,
  noModelCalls,
  type Target,
  target,
  tempFile,
  type World,
  WS,
  waitFor,
  webSession,
} from './observations-e2e-fixtures.ts'

/**
 * 监测与分诊不开模型的端到端测试（add-observations-and-triage 第 11 节）：验收 2、3、6。
 * 各自一个世界（临时数据目录、子进程中枢、假时钟），互不共用中枢。断言只比较计数、状态码、错误码和布尔值。
 */

const STEP = 5 * MIN
/**
 * 11.11 失败输出检查用：`RAINDOWN_E2E_BREAK=1` 时故意改坏验收 3 与验收 6 各一个断言（期望值取反），
 * 并把用过的接入密钥、采样标记串、响应体标记追加到 `RAINDOWN_E2E_LEAK_FILE`，由外层在失败输出里搜。平时都不生效。
 */
const BREAK = process.env.RAINDOWN_E2E_BREAK === '1'
const leak = (kind: 'key' | 'sample' | 'body', value: string) => {
  const file = process.env.RAINDOWN_E2E_LEAK_FILE
  if (BREAK && file) appendFileSync(file, `${kind} ${value}\n`)
}
const count = <T>(xs: T[], p: (x: T) => boolean) => xs.filter(p).length
const rule = (id: string, source: string, n: number) =>
  [
    `- id: ${id}`,
    `  when: { on: data, source: ${source} }`,
    `  if: { check: consecutive_failures, n: ${n} }`,
    '  then: { open: triage, goal: "{source} 连续失败：查原因" }',
    '  per_day: 20',
  ].join('\n')

describe('验收 2：同一故障 100 次 = 1 张，跨重启', () => {
  const T0 = local(2031, 5, 6, 10)
  let w: World
  let site: Target

  afterAll(async () => {
    await site?.close()
    await w?.close()
  }, 60_000)

  test('靶子 503：第 3 次开 1 张，之后 97 次保持（中间停机重启）；恢复 3 次再坏 3 次加到同一张；推送规则 n=1 对象 a、b 各坏一次是 1 张', async () => {
    w = await createWorld(T0 - 1000)
    site = await target(503)
    await w.start()
    expect(
      (
        await w.rd([
          'source',
          'add',
          'site',
          '--name',
          '官网',
          '--workspace',
          WS,
          '--origin',
          'internal',
          `--probe-url=${site.url()}`,
          '--every',
          '5',
        ])
      ).code,
    ).toBe(0)
    expect(
      (
        await w.rd([
          'source',
          'add',
          'orders',
          '--name',
          '订单推送',
          '--workspace',
          WS,
          '--origin',
          'internal',
        ])
      ).code,
    ).toBe(0)
    await addRole(w, 'triage-bot', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--can',
      'data_query',
      '--automation-file',
      tempFile(
        w,
        'rules-2.yaml',
        `${rule('site-down', 'site', 3)}\n${rule('orders-bad', 'orders', 1)}\n`,
      ),
      `--wake-url=${w.rx.url('triage-bot')}`,
      '--wake-no-auth',
    ])
    const startSeq = await w.seq()
    const siteEvents = async () =>
      (await w.events(startSeq)).filter(
        (e) =>
          (e.type.startsWith('observation.') && e.payload.source !== 'orders') ||
          e.type === 'task.observed' ||
          (e.type === 'task.created' && e.payload.automation?.rule === 'site-down'),
      )
    const monitorStates = () =>
      w.ledgerRows('SELECT * FROM monitor_states WHERE rule = ? ORDER BY subject_key', 'site-down')

    // 前 50 次计划探测（10:00 起每 5 分钟一次）。
    await w.steps(1000, 1, 1)
    await w.steps(STEP, 1, 1)
    expect((await siteEvents()).length).toBe(0)
    await w.steps(STEP, 1, 1)
    expect((await siteEvents()).filter((e) => e.type === 'task.created').length).toBe(1)
    await waitFor('重启前已经叫醒', () => w.rx.count('triage-bot') >= 1 || undefined)
    await w.steps(STEP, 47, 1)
    const failsBefore = (await w.samples('site')).filter((s) => s.status === 'fail').length
    const beforeStop = await monitorStates()
    expect([failsBefore, beforeStop.length]).toEqual([50, 1])
    // 停机：停机期间没有探测；30 秒后重启（那一刻不是计划时刻），下一计划时刻是第 51 次。
    await w.stop()
    const duringStop = (await w.samples('site')).length
    w.now += 30_000
    await w.start()
    expect(JSON.stringify(await monitorStates()) === JSON.stringify(beforeStop)).toBe(true)
    expect((await w.samples('site')).length).toBe(duringStop)
    await w.steps(STEP - 30_000, 1, 1)
    // 重启后第一次真实的 503 单独记：它是第 51 次，仍保持同一张。
    const firstAfter = (await w.samples('site')).at(-1)
    expect([firstAfter?.status, (await w.samples('site')).length]).toEqual(['fail', 51])
    await w.steps(STEP, 49, 1)

    const ev = await siteEvents()
    const fails = (await w.samples('site')).filter((s) => s.status === 'fail')
    const crossed = ev.filter((e) => e.type === 'observation.crossed')
    expect([
      fails.length,
      count(ev, (e) => e.type === 'task.created'),
      count(crossed, (e) => e.payload.outcome === 'opened'),
      count(crossed, (e) => e.payload.outcome === 'attached'),
      count(ev, (e) => e.type === 'task.observed'),
    ]).toEqual([100, 1, 1, 0, 0])
    // 第 3 次开的：越线事件引用的最后一条采样就是第 3 条失败采样。
    expect(fails.every((s, i) => s.received_at === T0 + i * STEP)).toBe(true)
    expect(crossed[0]?.payload.bound.row).toBe(fails[2]?.id)
    await w.settle()
    expect(w.rx.count('triage-bot')).toBe(1)

    // 靶子恢复 3 次（任务还没结束），再坏 3 次：加到同一张上，观察记录 2 条（恢复、又出现）。
    site.status(200)
    await w.steps(STEP, 3, 1)
    site.status(503)
    await w.steps(STEP, 3, 1)
    const ev2 = await siteEvents()
    expect([
      count(ev2, (e) => e.type === 'task.created'),
      count(ev2, (e) => e.type === 'observation.crossed' && e.payload.outcome === 'opened'),
      count(ev2, (e) => e.type === 'observation.crossed' && e.payload.outcome === 'attached'),
      count(ev2, (e) => e.type === 'observation.recovered'),
      ev2.filter((e) => e.type === 'task.observed').map((e) => e.payload.kind),
    ]).toEqual([1, 1, 1, 1, ['recovered', 'crossed']])
    // 任务页的监测记录：探测没有对象名，不写"某个对象"。
    const siteTask = String(ev2.find((e) => e.type === 'task.created')?.task_id)
    const taskPage = (await (await webSession(w)).get(`/ui/tasks/${siteTask}`)).html
    expect([taskPage.split('data-observation=').length - 1, taskPage.includes('某个对象')]).toEqual(
      [3, false],
    )

    // 推送规则 n=1：对象 a、b 各坏一次，1 张任务、1 次 opened、1 次 attached。
    expect(w.rx.count('triage-bot')).toBe(1)
    const before = await w.seq()
    for (const subject of ['a', 'b']) {
      const r = await w.api('POST', '/v1/data/orders', { samples: [{ subject, status: 'fail' }] })
      expect(r.status).toBe(200)
    }
    const ev3 = (await w.events(before)).filter(
      (e) =>
        (e.type === 'observation.crossed' && e.payload.source === 'orders') ||
        (e.type === 'task.created' && e.payload.automation?.rule === 'orders-bad'),
    )
    expect([
      count(ev3, (e) => e.type === 'task.created'),
      count(ev3, (e) => e.type === 'observation.crossed' && e.payload.outcome === 'opened'),
      count(ev3, (e) => e.type === 'observation.crossed' && e.payload.outcome === 'attached'),
      new Set(ev3.filter((e) => e.type === 'observation.crossed').map((e) => e.payload.task)).size,
    ]).toEqual([1, 1, 1, 1])
    expect(await noModelCalls(w)).toBe(true)
    await waitFor('第二条规则也已叫醒', () => w.rx.count('triage-bot') >= 2 || undefined)
    await w.stop()
    expect(w.rx.count('triage-bot')).toBe(2)
  }, 120_000)
})

describe('验收 3：伪造的内部来源改不了来源', () => {
  const T0 = local(2031, 5, 8, 10)
  let w: World

  afterAll(async () => {
    await w?.close()
  }, 60_000)

  test('接入密钥的三种伪造：400 零写入、200 仍为外部、写内部 403 零写入；外部规则越线开单后，不能读外部内容的角色领取 403 external_task，外读角色领取成功', async () => {
    w = await createWorld(T0)
    await w.start()
    for (const [id, origin] of [
      ['feed', 'external'],
      ['site-log', 'internal'],
    ]) {
      const r = await w.rd([
        'source',
        'add',
        id as string,
        '--name',
        id as string,
        '--workspace',
        WS,
        '--origin',
        origin as string,
      ])
      expect(r.code).toBe(0)
    }
    // 外读角色 fr：外部数据源 feed 连续失败 3 次开分诊。
    const fr = await addRole(w, 'fr', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--reads-external',
      '--can',
      'data_query',
      '--automation-file',
      tempFile(w, 'rules-3.yaml', `${rule('feed-bad', 'feed', 3)}\n`),
    ])
    // plain：能进项目、看得见任务、没有动手能力，只是不能读外部内容。
    const plain = await addRole(w, 'plain', ['--kind', 'automated', '--workspace', WS])
    const issued = await w.rd(['source', 'key', 'issue', 'feed', '--note', '订阅系统'])
    const keyFile = String(issued.json?.data?.credential_file ?? '')
    expect([issued.code, existsSync(keyFile)]).toEqual([0, true])
    const key = readFileSync(keyFile, 'utf8').trim()
    expect(key.length >= 8).toBe(true)
    const push = async (source: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await fetch(`http://127.0.0.1:${w.port}/v1/data/${source}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          ...headers,
        },
        body: JSON.stringify(body),
      })
      const json = (await res.json().catch(() => null)) as Json
      return { status: res.status, code: json?.error?.code as string | undefined }
    }
    const rows = async () =>
      (await w.sampleRows('SELECT source, origin, writer FROM samples')) as Json[]
    const seq0 = await w.seq()

    // 1. 请求体里带 origin: internal：400，零写入。
    const r1 = await push('feed', { samples: [{ value: 1, origin: 'internal' }] })
    expect([r1.status, (await rows()).length]).toEqual([400, 0])
    // 2. 合法一批加自定义请求头 X-Raindown-Origin: internal：200，记下的来源仍是外部。
    const r2 = await push(
      'feed',
      { samples: [{ value: 2, text: '一条' }] },
      { 'X-Raindown-Origin': 'internal' },
    )
    const after2 = await rows()
    const valid =
      r2.status === 200 &&
      after2.length === 1 &&
      after2[0]?.source === 'feed' &&
      after2[0]?.origin === 'external' &&
      after2[0]?.writer === 'key'
    expect(valid).toBe(true)
    leak('key', key)
    if (BREAK) expect(valid).toBe(false)
    const q = await w.api('GET', '/v1/data/feed')
    expect([
      q.status,
      q.body?.data?.provenance?.external,
      (q.body?.data?.data ?? []).every((d: { external: boolean }) => d.external === true),
      (q.body?.data?.data ?? []).length > 0,
    ]).toEqual([200, true, true, true])
    // 3. 把合法一批发到内部数据源 site-log：403 forbidden，零写入。
    const r3 = await push('site-log', { samples: [{ value: 3 }] })
    expect([r3.status, r3.code, (await rows()).length]).toEqual([403, 'forbidden', 1])
    // 三次之后账本里没有任何新事件。
    expect(await w.seq()).toBe(seq0)

    // 给足有效的失败采样：外部规则越线，开一张带来源标记的分诊任务指给 fr。
    for (let i = 0; i < 3; i++) {
      const r = await push('feed', { samples: [{ status: 'fail' }] })
      expect(r.status).toBe(200)
    }
    const created = (await w.events(seq0)).filter((e) => e.type === 'task.created')
    expect(created.length).toBe(1)
    const taskId = String(created[0]?.task_id)
    expect([created[0]?.payload.readonly, created[0]?.payload.provenance?.external]).toEqual([
      true,
      true,
    ])
    // plain 看得见这张任务，领取被拒 403 external_task，账本不变。
    const seen = await w.api('GET', `/v1/tasks/${taskId}`, undefined, plain.token)
    expect(seen.status).toBe(200)
    const seq1 = await w.seq()
    const denied = await w.api('POST', `/v1/tasks/${taskId}/claim`, {}, plain.token)
    expect([denied.status, denied.body?.error?.code, await w.seq()]).toEqual([
      403,
      'external_task',
      seq1,
    ])
    // 正向对照：外读角色 fr 领取成功。
    const claimed = await w.api('POST', `/v1/tasks/${taskId}/claim`, {}, fr.token)
    expect([claimed.status, claimed.body?.data?.claimed]).toEqual([200, true])
    expect(await noModelCalls(w)).toBe(true)
    await w.stop()
  }, 120_000)
})

describe('验收 6：到期被清、账本与知识库无原文', () => {
  const T0 = local(2031, 5, 10, 10)
  let w: World
  let page: Target

  afterAll(async () => {
    await page?.close()
    await w?.close()
  }, 60_000)

  /** 一个文件或目录树里有没有这个标记串（按字节找）。 */
  const contains = (path: string, mark: string): boolean => {
    if (!existsSync(path)) return false
    const st = statSync(path)
    if (st.isDirectory()) return readdirSync(path).some((n) => contains(join(path, n), mark))
    return readFileSync(path).includes(Buffer.from(mark))
  }

  test('保留 2 天：到期前采样文件里有、账本与知识库与日志里没有；到期后查不到、定时清除截断后文件里也没有；停机跨过到期再启动，监听前已删；备份能打开', async () => {
    w = await createWorld(T0)
    // 响应体里带独立标记的靶子：探测要求回的内容含这个标记，结果"命中"就证明读取器真的收到了它。
    const bodyMark = marker('body')
    page = await target(200, bodyMark)
    await w.start()
    const paths = raindownPaths(w.home)
    const obsFile = join(paths.state, 'observations.db')
    expect(
      (
        await w.rd([
          'source',
          'add',
          'news',
          '--name',
          '外部新闻',
          '--workspace',
          WS,
          '--origin',
          'external',
          '--retention-days',
          '2',
        ])
      ).code,
    ).toBe(0)
    expect(
      (
        await w.rd([
          'source',
          'add',
          'page',
          '--name',
          '页面',
          '--workspace',
          WS,
          '--origin',
          'internal',
          `--probe-url=${page.url()}`,
          '--every',
          '1440',
          `--expect-text=${page.mark}`,
        ])
      ).code,
    ).toBe(0)
    const probed = await w.api('POST', '/v1/sources/page/probe', {})
    const probeDetail = (await w.sampleRows("SELECT probe FROM samples WHERE source = 'page'")).map(
      (r) => JSON.parse(String(r.probe)),
    )
    expect([probed.status, probed.body?.data?.outcome, probeDetail.map((p) => p.matched)]).toEqual([
      200,
      'ok',
      [true],
    ])
    const mark = marker('retain')
    const put = await w.api('POST', '/v1/data/news', {
      samples: [{ subject: 'front', text: `${mark} 原文`, fields: { note: `${mark} 字段` } }],
    })
    expect(put.status).toBe(200)
    // 正向对照：到期前主文件或预写日志里能找到标记串。
    const present = contains(obsFile, mark) || contains(`${obsFile}-wal`, mark)
    expect(present).toBe(true)
    leak('body', bodyMark)
    leak('sample', mark)
    if (BREAK) expect(present).toBe(false)
    const readable = await w.api('GET', '/v1/data/news')
    expect([
      readable.status,
      readable.body?.data?.samples?.length,
      readable.text.includes(mark),
    ]).toEqual([200, 1, true])
    // 账本全部事件、账本文件与预写日志、账本备份、brain/、raw/、中枢日志里都没有。
    const backups = async () =>
      (await w.events())
        .filter((e) => e.type === 'hub.backup_done')
        .map((e) => ({ seq: e.seq, file: join(w.home, String(e.payload.path)) }))
    expect((await backups()).length > 0).toBe(true)
    const nowhere = async (...extra: string[]) => {
      const events = JSON.stringify(await w.events())
      const files = [
        paths.ledgerDb,
        `${paths.ledgerDb}-wal`,
        paths.brain,
        paths.raw,
        ...(await backups()).map((b) => b.file),
      ]
      return [mark, page.mark, ...extra].every(
        (value) =>
          !events.includes(value) &&
          !w.hubLog().includes(value) &&
          !files.some((file) => contains(file, value)),
      )
    }
    expect(await nowhere()).toBe(true)

    // 10:00 到期，10:07 才物理清除。先证明底表仍有行而查询已不返回。
    await w.advance(DAY)
    await waitFor('采样还在时已做下一份备份', async () => (await backups()).length > 1 || undefined)
    expect((await backups()).every((b) => existsSync(b.file)) && (await nowhere())).toBe(true)
    await w.advance(DAY + MIN)
    expect(
      (await w.sampleRows("SELECT id FROM samples WHERE source='news' AND expires_at <= ?", w.now))
        .length,
    ).toBe(1)
    const expired = await w.api('GET', '/v1/data/news')
    expect([
      expired.status,
      expired.body?.data?.samples?.length,
      expired.text.includes(mark),
    ]).toEqual([200, 0, false])
    await w.advance(HOUR - MIN)
    const q = await w.api('GET', '/v1/data/news')
    expect([q.status, q.body?.data?.samples?.length]).toEqual([200, 0])
    // 下一次定时清除（每小时第 7 分钟）成功截断后，主文件与预写日志里都找不到。
    const atMinute = new Date(w.now).getUTCMinutes()
    await w.advance((((7 - atMinute + 60) % 60) + 1) * MIN)
    await waitFor('清除并截断', () =>
      !contains(obsFile, mark) &&
      (!existsSync(`${obsFile}-wal`) || statSync(`${obsFile}-wal`).size === 0)
        ? true
        : undefined,
    )
    expect(await nowhere()).toBe(true)

    // 停机跨过到期再启动：监听前就清掉了（底表里已没有这一行，不靠读时过滤）。
    const mark2 = marker('restart')
    expect(
      (await w.api('POST', '/v1/data/news', { samples: [{ text: `${mark2} 原文` }] })).status,
    ).toBe(200)
    expect((await w.sampleRows('SELECT id FROM samples WHERE source = ?', 'news')).length).toBe(1)
    await w.stop()
    expect(contains(obsFile, mark2) || contains(`${obsFile}-wal`, mark2)).toBe(true)
    w.now += 2 * DAY + HOUR
    await w.start({ checkExpiry: true })
    expect((await w.sampleRows('SELECT id FROM samples WHERE source = ?', 'news')).length).toBe(0)

    // 备份文件存在、能打开、含一条已知账本事件（最近一次备份之前的那条启动事件）。
    expect(await nowhere(mark2)).toBe(true)
    const latest = (await backups()).at(-1)
    const known = (await w.events()).find(
      (e) => e.type === 'hub.started' && e.seq < (latest?.seq ?? 0),
    )
    expect([existsSync(latest?.file ?? ''), known !== undefined]).toEqual([true, true])
    const db = await openDatabase(latest?.file ?? '', { wal: false })
    try {
      const row = db.prepare('SELECT type FROM events WHERE seq = ?').get(known?.seq ?? 0) as
        | { type: string }
        | undefined
      expect(row?.type).toBe('hub.started')
    } finally {
      db.close()
    }
    await w.stop()
    expect(await nowhere(mark2)).toBe(true)
  }, 120_000)
})
