/**
 * 决策成效不开模型的端到端测试（add-decision-outcomes 第 9 节）的共用部分。不是测试文件。
 *
 * 沿用 `observations-e2e-fixtures.ts` 的世界：`mkdtemp` 沙盒、假主目录、显式环境、真实的 `raindown init`、
 * 子进程中枢（`outcomes-e2e-hub.ts`，假时钟）、`PATH` 最前面的假 `claude` / `codex`、叫醒接收端。
 * 这里只加成效要用的：按真实今天推出的假日期、数据源与决策的写法、日报与成效事件的读取、渠道实收数、
 * 账本备份的放回，以及 9.10 的数据目录留存。
 *
 * 断言只比较状态码、错误码、计数、结论、原因码、标识与摘要；给人看的句子一律由 `core/src/outcomes/words.ts`
 * 的函数按账本里的结构化字段算出来再比，不把整句抄进测试。标记串与凭据明文只用来算布尔值。
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { git, openDatabase, raindownPaths } from '../packages/core/src/index.ts'
import type {
  OutcomeFixed,
  OutcomeJudged,
  OutcomeTallied,
} from '../packages/core/src/ledger/outcome-events.ts'
import { roleOutcomeSentence, verdictSentence } from '../packages/core/src/outcomes/words.ts'
import {
  createWorld,
  DAY,
  HOUR,
  type Json,
  MIN,
  tempFile,
  type World,
  WS,
  waitFor,
} from './observations-e2e-fixtures.ts'

export const OUTCOMES_LAUNCHER = join(import.meta.dir, 'outcomes-e2e-hub.ts')
export { DAY, HOUR, MIN, WS }
export const SH = 'Asia/Shanghai'
export const NY = 'America/New_York'

/** 测试自己的 git 提交一律写明提交人，git 只读沙盒里的配置（自动检查的机器上没有全局的提交人）。 */
export const GIT_ID = ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid']
export const gitEnv = (w: World) =>
  w.sb.env({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' })

// ---------- 时间：假时钟的日期都从真实的今天往前推，不写死会过期的日期 ----------

/** 某个时刻在 `tz` 的各个本地字段。 */
function fields(t: number, tz: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(t)
      .map((x) => [x.type, x.value]),
  )
  return {
    y: Number(p.year),
    mo: Number(p.month),
    d: Number(p.day),
    h: Number(p.hour),
    mi: Number(p.minute),
    s: Number(p.second),
  }
}

/** 某个时刻在 `tz` 的本地日期 `YYYY-MM-DD`。 */
export const dayOf = (t: number, tz = SH) => {
  const f = fields(t, tz)
  return `${f.y}-${String(f.mo).padStart(2, '0')}-${String(f.d).padStart(2, '0')}`
}

/** `tz` 里某个本地日期 `YYYY-MM-DD` 的 h:mi 对应的毫秒时刻（夏令时跳过的钟点取跳过之后）。 */
export function at(date: string, h = 0, mi = 0, tz = SH): number {
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number]
  const want = Date.UTC(y, mo - 1, d, h, mi)
  let t = want
  for (let i = 0; i < 4; i++) {
    const f = fields(t, tz)
    const seen = Date.UTC(f.y, f.mo - 1, f.d, f.h, f.mi, f.s)
    if (seen === want) return t
    t += want - seen
  }
  return t
}

/** 日历日加减。 */
export const addDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10)

/** 真实今天（上海）往前 `back` 天的日期：假时钟都从这里起，留下的数据目录用真实时钟打开时都是过去的日子。 */
export const daysAgo = (back: number) => addDays(dayOf(Date.now()), -back)

/** 去年 3 月第二个星期日：纽约那天凌晨 2 点拨快一小时（只有 23 小时）。由今天推出。 */
export function lastSpringForward(): string {
  const y = Number(dayOf(Date.now()).slice(0, 4)) - 1
  const firstDow = new Date(Date.UTC(y, 2, 1)).getUTCDay()
  const day = 1 + ((7 - firstDow) % 7) + 7
  return `${y}-03-${String(day).padStart(2, '0')}`
}

// ---------- 世界 ----------

/** 成效端到端的世界：同一沙盒与中枢，只换启动器、可选时区与备份时刻。 */
export const outcomeWorld = (clockStart: number, o: { tz?: string; backupAt?: string } = {}) =>
  createWorld(clockStart, { launcher: OUTCOMES_LAUNCHER, ...o })

/** 对照接收端实际收到的消息数（中枢进程里的测试渠道，重启后从 0 数），避免重复发送却只记了一次账。 */
export async function deliveries(w: World): Promise<number> {
  const proc = w.hub?.proc
  if (!proc) throw new Error('中枢未启动')
  const tag = crypto.randomUUID()
  proc.write(`deliveries ${tag}\n`)
  const line = await proc.line('读取渠道收到的消息条数', (s) => s.startsWith(`deliveries ${tag} `))
  return Number(line.split(' ').at(-1))
}

// ---------- 数据源与决策 ----------

/** 计划探测的数据源（`source add`）。 */
export async function probeSource(w: World, id: string, url: string, every: number) {
  const r = await w.rd([
    'source',
    'add',
    id,
    '--name',
    `站点 ${id}`,
    '--workspace',
    WS,
    '--origin',
    'internal',
    `--probe-url=${url}`,
    '--every',
    String(every),
  ])
  if (r.code !== 0) throw new Error(`建数据源 ${id} 没有成功：${r.json?.error?.code ?? ''}`)
}

/** 推送类数据源（`source add`），登记推送间隔与保留天数。 */
export async function pushSource(
  w: World,
  id: string,
  every: number,
  o: { retention?: number; origin?: 'internal' | 'external' } = {},
) {
  const r = await w.rd([
    'source',
    'add',
    id,
    '--name',
    `推送 ${id}`,
    '--workspace',
    WS,
    '--origin',
    o.origin ?? 'internal',
    '--expect-every-minutes',
    String(every),
    ...(o.retention ? ['--retention-days', String(o.retention)] : []),
  ])
  if (r.code !== 0) throw new Error(`建数据源 ${id} 没有成功：${r.json?.error?.code ?? ''}`)
}

/** 给推送类数据源签一把接入密钥，返回明文（只在内存里）。 */
export async function sourceKey(w: World, id: string): Promise<string> {
  const issued = await w.rd(['source', 'key', 'issue', id, '--note', '端到端'])
  const file = String(issued.json?.data?.credential_file ?? '')
  if (issued.code !== 0 || !existsSync(file)) throw new Error(`给 ${id} 签接入密钥没有成功`)
  return readFileSync(file, 'utf8').trim()
}

/** 推送一批采样（接入密钥或本人凭据），返回状态码。 */
export async function push(
  w: World,
  id: string,
  samples: Record<string, unknown>[],
  token?: string,
): Promise<number> {
  const r = await w.api('POST', `/v1/data/${id}`, { samples }, token)
  const d = r.body?.data
  if (
    r.status === 200 &&
    (d?.source !== id || d.count !== samples.length || d.refs?.rows?.length !== samples.length)
  )
    throw new Error('采样回执与本次推送不符')
  return r.status
}

export interface MeasureSpec {
  metric?: 'fail_rate' | 'over_threshold'
  source: string
  subject?: string
  threshold?: { field: string; op: string; value: number }
  baseline?: number
  target?: number
  observe_days?: number
  min_samples?: number
}

/** 度量写法（缺省：失败比例，基线 5，目标 2，观察 1 天，至少 100 次）。 */
export const measureOf = (m: MeasureSpec) => ({
  metric: m.metric ?? 'fail_rate',
  source: m.source,
  ...(m.subject ? { subject: m.subject } : {}),
  ...(m.threshold ? { threshold: m.threshold } : {}),
  baseline: m.baseline ?? 5,
  target: m.target ?? 2,
  observe_days: m.observe_days ?? 1,
  min_samples: m.min_samples ?? 100,
})

export interface DecisionSpec {
  title: string
  decided_on: string
  /** 一并写 `judge_on`；不给时不写度量。 */
  measure?: MeasureSpec
  judge_on?: string
  sources?: string[]
  status?: string
  workspace?: string
}

/** 头部 + 正文拼成一个 Markdown 文件。头部每个值写成 JSON（JSON 是合法的 YAML）。 */
export const docOf = (header: Record<string, unknown>, body = '正文\n') =>
  `---\n${Object.entries(header)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}\n`)
    .join('')}---\n${body}`

export const decisionDoc = (s: DecisionSpec) =>
  docOf({
    type: 'decision',
    title: s.title,
    summary: `${s.title}（摘要）`,
    workspace: s.workspace ?? WS,
    sources: s.sources ?? ['https://example.invalid/why'],
    verified_on: s.decided_on,
    status: s.status ?? 'approved',
    expected_outcome: '故障率降下来',
    decided_on: s.decided_on,
    ...(s.measure ? { measure: measureOf(s.measure), judge_on: s.judge_on } : {}),
  })

/** 本人直接写一条决策（`raindown kb write <标识> --file`），失败时抛出错误码。 */
export async function writeDecision(w: World, id: string, s: DecisionSpec) {
  const file = tempFile(
    w,
    `kb-${id.replaceAll('/', '_')}-${crypto.randomUUID()}.md`,
    decisionDoc(s),
  )
  const r = await w.rd(['kb', 'write', id, '--file', file])
  if (r.code !== 0) throw new Error(`写决策 ${id} 没有成功：${r.json?.error?.code ?? ''}`)
  return r.json?.data
}

/** 在 brain 里跑一条 git（沙盒环境）。 */
export async function brainGit(w: World, args: string[]) {
  const r = await git(raindownPaths(w.home).brain, args, { env: gitEnv(w) })
  return { code: r.code, out: r.stdout.trim() }
}

// ---------- 日报与成效 ----------

/** 等某天的日报入账（日报要读文件和知识库，与假时钟不同步），返回那一条日报事件。 */
export async function reportOf(w: World, date: string) {
  const rows = await waitFor(`${date} 的日报入账`, async () => {
    const reports = (await w.events()).filter(
      (e) => e.type === 'report.daily' && e.payload.date === date,
    )
    return reports.length ? reports : undefined
  })
  if (rows.length !== 1 || !rows[0]) throw new Error('同一日期应恰好一份日报')
  return rows[0]
}

export interface OutcomeRecord {
  record: string
  decision: string
  fixed: OutcomeFixed
  tallies: OutcomeTallied[]
  judged: OutcomeJudged | null
  /** 三种事件的序号。 */
  seqs: { fixed: number; tallied: number[]; judged: number | null }
}

/** 账本里全部成效（按定下的先后），每份带它的计数与判定。 */
export async function outcomes(w: World): Promise<OutcomeRecord[]> {
  const events = (await w.events()).filter((e) => e.type.startsWith('outcome.'))
  return events
    .filter((e) => e.type === 'outcome.fixed')
    .map((f) => {
      const fixed = f.payload as OutcomeFixed
      const mine = events.filter((e) => e.payload.record === fixed.record)
      const tallied = mine.filter((e) => e.type === 'outcome.tallied')
      const judgments = mine.filter((e) => e.type === 'outcome.judged')
      if (
        judgments.length > 1 ||
        new Set(tallied.map((e) => e.payload.date)).size !== tallied.length
      )
        throw new Error('同一份成效重复判定或同一天重复计数')
      const judged = judgments[0]
      return {
        record: fixed.record,
        decision: fixed.decision,
        fixed,
        tallies: tallied.map((e) => e.payload as OutcomeTallied),
        judged: (judged?.payload as OutcomeJudged | undefined) ?? null,
        seqs: { fixed: f.seq, tallied: tallied.map((e) => e.seq), judged: judged?.seq ?? null },
      }
    })
}

/** 某条决策的全部成效（按定下的先后）。 */
export const outcomesOf = async (w: World, decision: string) =>
  (await outcomes(w)).filter((o) => o.decision === decision)

export async function singleOutcome(w: World, decision: string) {
  const rows = await outcomesOf(w, decision)
  if (rows.length !== 1 || !rows[0]) throw new Error('应恰好一份成效')
  return rows[0]
}

/** 核对本人看到的完整判定结果，只返回原文供调用处检查标记串。 */
export async function checkedDetail(w: World, o: OutcomeRecord) {
  const r = await w.api('GET', `/v1/outcomes/${o.record}`)
  const d = r.body?.data
  if (
    !o.judged ||
    r.status !== 200 ||
    d?.id !== o.record ||
    d.decision !== o.decision ||
    d.state !== 'judged' ||
    d.verdict !== o.judged.verdict ||
    d.judged_on !== o.judged.judged_on ||
    d.judge_on !== o.fixed.judge_on ||
    d.late !== false ||
    d.summary !== sentenceOf(o)
  )
    throw new Error('本人看到的按期判定与账本不符')
  if (
    !Array.isArray(d.days) ||
    d.days.length !== o.tallies.length ||
    o.tallies.some((t, i) => {
      const day = d.days[i]
      return (
        day?.date !== t.date ||
        day.recorded !== true ||
        day.complete !== t.complete ||
        day.counted !== t.counted ||
        day.bad !== t.bad ||
        day.unknown !== t.unknown
      )
    })
  )
    throw new Error('本人看到的每日计数与账本不符')
  return r.text
}

/** 结论那句话：按账本里的结构化字段由共享的人话函数算出（不抄整句）。 */
export const sentenceOf = (o: OutcomeRecord) => {
  if (!o.judged) throw new Error('还没判')
  return verdictSentence(o.fixed, o.tallies, o.judged)
}
/** 角色读决策时那句话（同上）。 */
export const roleSentenceOf = (o: OutcomeRecord) =>
  roleOutcomeSentence(o.fixed, o.tallies, o.judged)

/** 一天的计数摘要：完整与否、原因、三项计数、空档。 */
export const dayOfTally = (t: OutcomeTallied | undefined) =>
  t
    ? {
        date: t.date,
        complete: t.complete,
        reasons: [...t.reasons],
        counted: t.counted,
        bad: t.bad,
        unknown: t.unknown,
        gaps: [...(t.gaps ?? [])],
      }
    : null

/** 本人收件箱里来源为成效的条目（开着的与关了的），按编号。 */
export async function outcomeItems(w: World) {
  const all: Json[] = []
  for (const state of ['open', 'closed']) {
    const r = await w.api('GET', `/v1/inbox?state=${state}`)
    if (r.status !== 200) throw new Error('读收件箱没有成功')
    if (!Array.isArray(r.body?.data?.items)) throw new Error('收件箱未返回条目列表')
    all.push(...r.body.data.items)
  }
  return all
    .filter((i) => i.source === 'outcome')
    .map((i) => ({
      id: String(i.id),
      state: String(i.state),
      level: i.level,
      title: String(i.title),
      body: String(i.body ?? ''),
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

/** 账本里新建的收件箱条目编号（`after` 之后）。 */
export const createdItems = async (w: World, after = 0) =>
  (await w.events(after))
    .filter((e) => e.type === 'inbox.item_created')
    .map((e) => String(e.payload.item_id))

// ---------- 账本备份的放回 ----------

/** 最近一份账本备份（`hub.backup_done` 记下的路径）。 */
export async function latestBackup(w: World): Promise<{ seq: number; file: string }> {
  const done = (await w.events()).filter((e) => e.type === 'hub.backup_done').at(-1)
  if (!done) throw new Error('还没有账本备份')
  return { seq: done.seq, file: join(w.home, String(done.payload.path)) }
}

/** 在一份账本备份里查（只读，另开连接）。 */
export async function inBackup<T>(file: string, sql: string, ...params: (string | number)[]) {
  const db = await openDatabase(file, { wal: false })
  try {
    return db.prepare(sql).all(...params) as T[]
  } finally {
    db.close()
  }
}

/**
 * 放回一份账本备份（design D10 的做法）：中枢必须已停；把原账本连同 WAL、SHM 挪到一旁，复制备份为
 * `state/ledger-v2.db`。凭据登记表、配置、知识库、采样文件都不动。
 */
export function restoreBackup(w: World, file: string) {
  if (w.hub) throw new Error('放回备份前要先停中枢')
  const ledger = raindownPaths(w.home).ledgerDb
  const aside = join(w.sb.root, `ledger-aside-${crypto.randomUUID()}`)
  mkdirSync(aside, { recursive: true })
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${ledger}${suffix}`))
      renameSync(`${ledger}${suffix}`, join(aside, `x${suffix}`))
  }
  cpSync(file, ledger)
}

/** 采样文件整份换成空库（文件损坏换过）：中枢必须已停。 */
export function dropObservations(w: World) {
  if (w.hub) throw new Error('换采样文件前要先停中枢')
  const file = join(raindownPaths(w.home).state, 'observations.db')
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true })
}

// ---------- 9.10 留下的数据目录 ----------

export const KEEP_ROOT = process.env.RAINDOWN_E2E_KEEP_HOME ?? ''

export interface KeptScenario {
  /** 子目录名。 */
  dir: string
  /** 标题：这一组是什么。 */
  title: string
  /** 观察日（假时钟里的本地日期）。 */
  observe_days: string[]
  /** 判定日。 */
  judge_day: string
  timezone: string
  /** 其他要紧的日子与动作（生效、停机、放回备份……）。 */
  timeline: string
  /** 该打开哪一页、在那里看什么。 */
  pages: { page: string; shows: string }[]
}

/**
 * 设了 `RAINDOWN_E2E_KEEP_HOME` 时，把这个世界的数据目录（中枢已停）复制到 `<目录>/<子目录>`，端口照原样留在中枢设置里；
 * 再按全部子目录里的 `scenario.json` 重写一份场景清单。不设时什么也不做。
 */
export async function keepHome(w: World, s: KeptScenario) {
  if (KEEP_ROOT === '') return
  if (w.hub) throw new Error('留存前要先停中枢')
  const dest = join(KEEP_ROOT, s.dir)
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(KEEP_ROOT, { recursive: true })
  cpSync(w.home, dest, { recursive: true, preserveTimestamps: true })
  const port = /port:\s*(\d+)/.exec(readFileSync(raindownPaths(dest).hubConfig, 'utf8'))?.[1] ?? ''
  if (Number(port) < 1 || Number(port) > 65535 || Number(port) !== w.port)
    throw new Error('留存的中枢端口与运行时不一致')
  const ledger = raindownPaths(dest).ledgerDb
  if (!existsSync(ledger)) throw new Error('留存目录没有账本')
  const rows = await inBackup<{ fixed: number; judged: number }>(
    ledger,
    `SELECT sum(type='outcome.fixed') AS fixed,sum(type='outcome.judged') AS judged
    FROM events WHERE type IN ('outcome.fixed','outcome.judged') GROUP BY json_extract(payload_json,'$.record')`,
  )
  if (!rows.length || rows.some((r) => r.fixed !== 1 || r.judged !== 1))
    throw new Error('留存数据应有成效且全部判定一次')
  writeFileSync(join(dest, 'scenario.json'), `${JSON.stringify({ ...s, port }, null, 2)}\n`)
  const all = readdirSync(KEEP_ROOT)
    .filter((d) => existsSync(join(KEEP_ROOT, d, 'scenario.json')))
    .sort()
    .map((d) => JSON.parse(readFileSync(join(KEEP_ROOT, d, 'scenario.json'), 'utf8')))
  writeFileSync(
    join(KEEP_ROOT, '场景清单.md'),
    [
      '# 决策成效端到端留下的数据目录',
      '',
      '每个子目录是一份完整的数据目录，各组结束时都没有观察中的记录。逐组启动、逐组停掉再换下一组：',
      '',
      '```sh',
      'RAINDOWN_HOME="<本目录>/<子目录>" raindown hub start',
      '```',
      '',
      '端口写在各自的 `config/hub.yaml` 里。日期是假时钟里的日期（由跑测试那天往前推），用真实时钟打开时都是过去的日子；',
      '页面地址前面加 `http://127.0.0.1:<端口>`，先用 `raindown ui` 取登录链接。测试用的靶子已经关掉，计划探测会记连不上；',
      '用真实时钟启动后中枢只补算昨天那一份日报（更早的不补）、记下连不上，收件箱可能因此多出几条提醒，下面列的是测试结束时的样子。',
      '',
      ...all.flatMap((x) => [
        `## ${x.dir}`,
        '',
        `- 是什么：${x.title}`,
        `- 观察日：${x.observe_days.join('、')}；判定日：${x.judge_day}（时区 ${x.timezone}）`,
        `- 经过：${x.timeline}`,
        `- 端口：${x.port}`,
        ...x.pages.map((p: { page: string; shows: string }) => `- 打开 ${p.page}：${p.shows}`),
        '',
      ]),
    ].join('\n'),
  )
}
