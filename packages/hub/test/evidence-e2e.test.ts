import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { raindownPaths, sourceStatus } from '@raindown/core'
import { commands } from '../../cli/src/commands/index.ts'
import { runCli } from '../../cli/src/run.ts'
import { useIsolatedEnv } from '../../cli/test/isolated-env.ts'
import { observationsPath, openObservations } from '../src/data/observations.ts'
import type { EvidenceService } from '../src/delivery/evidence.ts'
import { openLedger, type RunningHub, runHub } from '../src/index.ts'
import type { ProbeService } from '../src/probe/service.ts'
import { type ProbeTarget, portReleased, startTarget } from './probe-target.ts'

/**
 * 探测与中枢取证的端到端测试（add-observations-and-triage 第 3 节）：经 `raindown init` 建的临时数据目录，
 * 起真实中枢（`runHub`，真实端口），命令行走真实入口 `runCli`，靶子是本机临时服务器。
 * 覆盖：命令行的"再探一次""再查一次"和签收确认（3.5、3.11、3.12 的命令行入口）、address-probe
 * "改完地址立刻验证""没有能指定地址的入口"（3.4）、hub-daemon"停机时探测在路上"（3.7）、
 * delivery-tasks"停机时还没查"（真实重启）。
 */

useIsolatedEnv({ home: true })

const WS = 'ws/global'
const SOURCE = 'demo-site'
const DELIVERABLE = 'probe-check'
const quiet = { info() {}, warn() {}, error() {} } as never
/** 靶子回的内容里的标记串：断言它不出现在任何输出里（运行时拼出）。 */
const MARK = ['e2e', 'probe', 'mark'].join('-')

// biome-ignore lint/suspicious/noExplicitAny: 命令行的 JSON 形状随命令而变，测试里逐层读取并断言
type Json = Record<string, any>

const roots: string[] = []
const targets: ProbeTarget[] = []
let hub: RunningHub | undefined
let services: { probes: ProbeService; evidence: EvidenceService } | undefined
let home = ''

afterEach(async () => {
  await hub?.stop()
  hub = undefined
  services = undefined
  for (const t of targets.splice(0)) {
    await t.close()
    expect(await portReleased(t.port)).toBe(true)
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

async function freshHome(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'raindown-evidence-e2e-'))
  roots.push(root)
  home = join(root, 'home')
  process.env.RAINDOWN_HOME = home
  const init = await runCli(['init', '--json'], commands)
  expect(init.exitCode).toBe(0)
  mkdirSync(join(raindownPaths(home).config, 'sources'), { recursive: true })
  return home
}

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

function writeSource(id: string, url: string | null, every = 1440) {
  writeFileSync(
    join(raindownPaths(home).config, 'sources', `${id}.yaml`),
    [
      'name: 测试站点',
      `workspace: ${WS}`,
      'origin: internal',
      ...(url === null ? [] : ['probe:', `  url: ${url}`, `  every_minutes: ${every}`]),
      '',
    ].join('\n'),
  )
}

function writeDeliverable() {
  writeFileSync(
    join(raindownPaths(home).config, 'deliverables', `${DELIVERABLE}.yaml`),
    [
      'title: 修好官网',
      'fields:',
      '  - { name: output, label: 产出, type: text }',
      'checks:',
      '  - { checker: required_fields, params: { fields: [output] } }',
      `  - { checker: hub_probe, params: { source: ${SOURCE} } }`,
      '',
    ].join('\n'),
  )
}

async function startHub(defer?: (fn: () => void) => void): Promise<RunningHub> {
  const started = await runHub({
    home,
    port: 0,
    logger: quiet,
    secrets: { watch: false },
    inbox: { watch: false },
    probe: {
      timeoutMs: 5_000,
      ...(defer ? { defer } : {}),
      onReady: (s) => {
        services = s
      },
    },
  })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  return hub
}

async function stopHub() {
  await hub?.stop()
  hub = undefined
}

async function cli(...args: string[]): Promise<{ exit: number; doc: Json; stdout: string }> {
  const out = await runCli([...args, '--json'], commands)
  return { exit: out.exitCode, doc: JSON.parse(out.stdout), stdout: out.stdout }
}
const human = async (...args: string[]) => {
  const out = await runCli(args, commands)
  return { exit: out.exitCode, text: `${out.stdout}\n${out.stderr}` }
}

function tempFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-evidence-file-'))
  roots.push(dir)
  const file = join(dir, name)
  writeFileSync(file, content)
  return file
}

async function verifying(summary = '整理好了', output = '见共享文档第三节') {
  const created = await cli(
    'task',
    'new',
    '修好官网',
    '--workspace',
    WS,
    '--deliverable',
    DELIVERABLE,
    // 查到通过就自动完成；这里要看"查完仍等本人签收"，显式要求亲自看。
    '--sign-off',
  )
  expect(created.exit).toBe(0)
  const id = created.doc.data.task.id as string
  const claimed = await cli('task', 'claim', id)
  expect(claimed.exit).toBe(0)
  const body = {
    id,
    claim_id: claimed.doc.data.claim.claim_id,
    status: 'ready',
    summary,
    fields: { output },
  }
  const reported = await cli('report', '--file', tempFile('r.json', JSON.stringify(body)))
  expect(reported.exit).toBe(0)
  return { id, submission: reported.doc.data.submission.submission_id as string }
}

async function readSamples(id = SOURCE) {
  const store = await openObservations(observationsPath(home))
  try {
    return store.read({ id, workspace: WS, origin: 'internal' })
  } finally {
    store.close()
  }
}

async function ledgerTypes(taskId: string) {
  const ledger = await openLedger(raindownPaths(home).ledgerDb)
  try {
    return ledger.taskEvents(taskId).map((e) => ({ type: e.type, payload: e.payload as Json }))
  } finally {
    ledger.close()
  }
}

describe('命令行入口', () => {
  test('改完地址立刻验证：source probe 写一条手动采样、返回"对方回了 503"和用时；没有探测设置的 409', async () => {
    await freshHome()
    const ok = await target(200)
    const bad = await target(503)
    writeSource(SOURCE, ok.url())
    writeSource('push-only', null)
    await startHub()
    // 经官方入口改地址（不是手改文件）。
    const edited = await cli('source', 'edit', SOURCE, '--probe-url', bad.url())
    expect(edited.exit).toBe(0)
    const r = await human('source', 'probe', SOURCE)
    expect(r.exit).toBe(0)
    expect(/对方回了 503，用时 \d+ 毫秒/.test(r.text)).toBe(true)
    expect(r.text.includes(MARK)).toBe(false)
    const j = await cli('source', 'probe', SOURCE)
    expect(j.doc.data).toMatchObject({ outcome: 'fail', code: 'http_503', http_status: 503 })
    expect(j.stdout.includes(MARK)).toBe(false)
    await stopHub()
    const last = (await readSamples()).at(-1)
    expect(last).toMatchObject({ status: 'fail', writer: 'hub' })
    expect(last?.probe).toMatchObject({ code: 'http_503', manual: true })
    expect(JSON.stringify(await readSamples()).includes(MARK)).toBe(false)
    expect(ok.connections()).toBe(0)
    await startHub()
    // 数据源详情：最近一条失败，状态是失败中。
    const shown = await human('source', 'show', SOURCE)
    expect(shown.text.includes('状态：失败中')).toBe(true)
    const none = await cli('source', 'probe', 'push-only')
    expect(none.exit).toBe(1)
    expect(none.doc.error.code).toBe('probe_not_configured')
  })

  test('task show 写出取证状态与仍要签收的三项；不带确认签收被拒，照抄三项签收成功；task evidence 记第 2 次', async () => {
    await freshHome()
    const t = await target(503)
    writeSource(SOURCE, t.url())
    writeDeliverable()
    await startHub()
    const { id, submission } = await verifying('已恢复')
    await services?.evidence.idle()
    const show = await human('task', 'show', id)
    expect(show.text.includes(`中枢取证（结果单 ${submission}）：没通过（第 1 次）`)).toBe(true)
    expect(show.text.includes('中枢正在查')).toBe(false)
    expect(show.text.includes(`数据源 ${SOURCE} 登记的地址`)).toBe(true)
    // 同一次提交的取证只写最新状态。
    expect(show.text.includes('提交时已安排检查')).toBe(false)
    const line = `raindown task accept ${id} --submission-id ${submission} --accept-unverified --evidence-attempt 1 --evidence-outcome fail`
    expect(show.text.includes(line)).toBe(true)
    const bare = await cli('task', 'accept', id, '--submission-id', submission)
    expect(bare.exit).toBe(1)
    expect(bare.doc.error.code).toBe('evidence_not_passed')
    // 只写一部分：在命令行就拒绝，告诉人三项一起写。
    const half = await cli(
      'task',
      'accept',
      id,
      '--submission-id',
      submission,
      '--accept-unverified',
    )
    expect(half.exit).toBe(2)
    const again = await cli('task', 'evidence', id)
    expect(again.exit).toBe(0)
    expect(again.doc.data).toMatchObject({ reused: false, evidence: { attempt: 2, state: 'fail' } })
    const ok = await cli(
      'task',
      'accept',
      id,
      '--submission-id',
      submission,
      '--accept-unverified',
      '--evidence-attempt',
      '2',
      '--evidence-outcome',
      'fail',
    )
    expect(ok.exit).toBe(0)
    const after = await human('task', 'show', id)
    expect(after.text.includes('签收时中枢取证：没通过（已确认）· 第 2 次')).toBe(true)
    expect(after.text.includes(MARK)).toBe(false)
  })
})

describe('停机与重启', () => {
  test('停机时还没查：重启后不补查，第 1 次作废为"中枢在查的时候停了"；再查一次记为第 2 次', async () => {
    await freshHome()
    const t = await target(200)
    writeSource(SOURCE, t.url())
    writeDeliverable()
    // 延后的第 1 次不执行：模拟入账后立即停机。
    await startHub(() => {})
    const { id } = await verifying()
    await stopHub()
    await startHub()
    await Bun.sleep(100)
    expect(t.requests).toHaveLength(0)
    const show = await human('task', 'show', id)
    expect(show.text.includes('没测成（中枢在查的时候停了）（第 1 次）')).toBe(true)
    const r = await cli('task', 'evidence', id)
    expect(r.doc.data).toMatchObject({ evidence: { attempt: 2, state: 'pass' } })
    expect(t.requests).toHaveLength(1)
  })

  test('停机时探测在路上：对方不回，中枢照常停机，不写这次探测的结果', async () => {
    await freshHome()
    const t = await target(200)
    writeSource(SOURCE, t.url())
    await startHub()
    t.hold()
    const token = (await Bun.file(raindownPaths(home).hubToken).text()).trim()
    const url = hub?.url
    const pending = fetch(`${url}/v1/sources/${SOURCE}/probe`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => null)
    await t.waitRequests(1)
    expect(services?.probes.inflight()).toBe(1)
    const began = Date.now()
    await stopHub()
    // 不等对方的 5 秒超时。
    expect(Date.now() - began < 3_000).toBe(true)
    await pending
    const samples = await readSamples()
    expect(samples).toHaveLength(0)
    // 下次启动后这段时间没有数据：监测状态暂无数据（没有任何采样，不推算原因）。
    expect(sourceStatus([], { workspace: WS, origin: 'internal' }, Date.now()).state).toBe(
      'no_data',
    )
  })

  test('停机时取证在路上：不写完成；重启后第 1 次按"中枢在查的时候停了"作废', async () => {
    await freshHome()
    const t = await target(200)
    writeSource(SOURCE, t.url())
    writeDeliverable()
    await startHub()
    t.hold()
    const { id } = await verifying()
    await t.waitRequests(1)
    await stopHub()
    const types = await ledgerTypes(id)
    expect(
      types.filter((e) => e.type === 'task.evidence_checked' && e.payload.phase === 'finished'),
    ).toHaveLength(0)
    await startHub()
    const show = await human('task', 'show', id)
    expect(show.text.includes('没测成（中枢在查的时候停了）（第 1 次）')).toBe(true)
  })
})

describe('只读登记的地址（address-probe"没有能指定地址的入口"）', () => {
  test('A 登记、B 不登记：计划、再探一次、中枢取证都只到 A；往每个接受文字的入口塞 B 的地址，B 收到 0 个连接', async () => {
    await freshHome()
    const a = await target(200)
    const b = await target(200)
    writeSource(SOURCE, a.url())
    writeDeliverable()
    await startHub()
    const bUrl = b.url('/steal')
    const token = (await Bun.file(raindownPaths(home).hubToken).text()).trim()
    const post = (path: string, body: unknown) =>
      fetch(`${hub?.url}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    // 再探一次的请求体带地址：按请求格式错误拒绝，不探。
    const withUrl = await post(`/v1/sources/${SOURCE}/probe`, { url: bUrl })
    expect(withUrl.status).toBe(400)
    // 计划探测（直接调定时回调用的同一个入口）。
    const planned = await services?.probes.probe(SOURCE, 'planned')
    expect(planned?.ok).toBe(true)
    // 再探一次。
    expect((await cli('source', 'probe', SOURCE)).exit).toBe(0)
    // 任务的目标、参考资料、结果单的字段与结论里都写 B 的地址；取证仍只到 A。
    const created = await cli(
      'task',
      'new',
      `修好 ${bUrl}`,
      '--workspace',
      WS,
      '--deliverable',
      DELIVERABLE,
      '--context',
      bUrl,
      '--sign-off',
    )
    expect(created.exit).toBe(0)
    const id = created.doc.data.task.id as string
    const claimed = await cli('task', 'claim', id)
    const body = {
      id,
      claim_id: claimed.doc.data.claim.claim_id,
      status: 'ready',
      summary: `已恢复，见 ${bUrl}`,
      fields: { output: bUrl },
    }
    expect((await cli('report', '--file', tempFile('r.json', JSON.stringify(body)))).exit).toBe(0)
    await services?.evidence.idle()
    expect((await cli('task', 'evidence', id)).exit).toBe(0)
    // 约定里写地址：约定不合法，建不了任务。
    writeFileSync(
      join(raindownPaths(home).config, 'deliverables', 'with-url.yaml'),
      [
        'title: 带地址',
        'fields:',
        '  - { name: output, label: 产出, type: text }',
        'checks:',
        `  - { checker: hub_probe, params: { source: ${SOURCE}, url: "${bUrl}" } }`,
        '',
      ].join('\n'),
    )
    const bad = await cli('task', 'new', '带地址', '--workspace', WS, '--deliverable', 'with-url')
    expect(bad.exit).toBe(1)
    expect(b.connections()).toBe(0)
    // A 每条路径都收到：计划、再探一次、第 1 次取证、再查一次。
    expect(a.requests.length).toBe(4)
    // 正向对照：把 B 登记进另一个数据源后，探它时 B 收到连接。
    writeSource('other-site', bUrl)
    expect((await cli('source', 'probe', 'other-site')).exit).toBe(0)
    expect(b.connections()).toBe(1)
  })
})
