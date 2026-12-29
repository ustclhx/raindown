#!/usr/bin/env bun
/**
 * 升级与退回的检查（add-playbook-pages 5.2）：`bun scripts/upgrade-check.ts [--old <提交>] [--freeze <目录>]`。
 *
 * 旧程序是真的检出旧提交，新程序是当前的 HEAD（没提交的改动不算）。升级和退回跑的是 `docs/install.md` 里那两段原文，
 * 主目录、数据目录、代码都在临时沙盒里，只把装系统服务的 `raindown daemon` 换成空操作。不进常规测试：要检出旧提交、装依赖。
 * `--freeze` 把旧程序造的那份数据（去掉令牌和凭据）存成 `packages/hub/test/playbook-upgrade.test.ts` 用的样本。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { openDatabase, raindownPaths } from '../packages/core/src/index.ts'
import { treeDigest } from './bot-access-e2e-fixtures.ts'
import type { Json, World } from './observations-e2e-fixtures.ts'
import { NOTE, type OldFixtures, type Seeded, seedEvidence, seedOld } from './upgrade-check-seed.ts'

const { values: flags } = parseArgs({
  options: { old: { type: 'string', default: 'd31ae79c' }, freeze: { type: 'string' } },
})
const REPO = join(import.meta.dir, '..')
const HEAD = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
for (const k of Object.keys(process.env)) if (/_proxy$/i.test(k)) delete process.env[k]

let failed = 0
const began = Date.now()
const phase = (what: string) =>
  console.log(`==== ${what}（第 ${Math.round((Date.now() - began) / 1000)} 秒）`)
const check = (what: string, got: unknown, want: unknown) => {
  const same = Bun.deepEquals(got, want)
  if (!same) failed++
  console.log(
    `${same ? '通过' : '不对'}  ${what}${same ? '' : `\n      得到 ${JSON.stringify(got)?.slice(0, 900)}\n      应为 ${JSON.stringify(want)?.slice(0, 400)}`}`,
  )
}
const note = (what: string, seen: unknown) =>
  console.log(`记录  ${what}：${typeof seen === 'string' ? seen : JSON.stringify(seen)}`)

// ---------- 沙盒：主目录下的 raindown-app 是旧提交，它的上游 main 是当前 HEAD ----------

const stage = join(tmpdir(), `raindown-upgrade-${process.pid}`)
const app0 = join(stage, 'app')
const run = (cwd: string, cmd: string, args: string[]) =>
  execFileSync(cmd, args, { cwd, stdio: ['ignore', 'ignore', 'inherit'] })
mkdirSync(stage)
run(stage, 'git', ['clone', '-q', '--bare', REPO, 'origin.git'])
run(join(stage, 'origin.git'), 'git', ['update-ref', 'refs/heads/main', HEAD])
run(stage, 'git', ['clone', '-q', '-b', 'main', join(stage, 'origin.git'), app0])
run(app0, 'git', ['reset', '-q', '--hard', flags.old])
run(app0, 'bun', ['install'])

const old = (await import(join(app0, 'scripts/observations-e2e-fixtures.ts'))) as OldFixtures
const EVENING = Date.UTC(2026, 11, 20, 14)
const w: World = await old.createWorld(EVENING)
const paths = raindownPaths(w.home)
const site = await old.target(200)

/** 照文档里的那段原文跑一遍。 */
const doc = readFileSync(join(REPO, 'docs/install.md'), 'utf8')
const blocks = [...doc.matchAll(/^```sh\n([\s\S]*?)^```/gm)].map((m) => m[1] ?? '')
const stubs = join(stage, 'bin')
mkdirSync(stubs)
writeFileSync(
  join(stubs, 'raindown'),
  `#!/bin/sh\n[ "$1" = daemon ] && exit 0\nexec bun '${app0}/packages/cli/src/main.ts' "$@"\n`,
  { mode: 0o755 },
)
// 文档里的代码目录写死在主目录下；沙盒的主目录里放一个指过去的链接，旧夹具用的路径就不用跟着变。
run(w.sb.home, 'ln', ['-s', app0, 'raindown-app'])
function runDoc(what: string, marker: string, input = '') {
  const block = blocks.find((b) => b.includes(marker))
  if (block === undefined) throw new Error(`docs/install.md 里找不到这一段：${what}`)
  const env = w.sb.env({
    RAINDOWN_HOME: w.home,
    BUN_INSTALL_CACHE_DIR: join(homedir(), '.bun/install/cache'),
  })
  const r = spawnSync('/bin/zsh', ['-f', '-c', block], {
    cwd: w.sb.home,
    env: { ...env, PATH: `${stubs}:${env.PATH}` },
    input,
    encoding: 'utf8',
  })
  if (r.status !== 0) throw new Error(`${what}没有做完：${r.stdout}\n${r.stderr}`)
}
const version = () =>
  execFileSync('git', ['-C', app0, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const backups = () =>
  readdirSync(w.sb.home)
    .filter((n) => n.startsWith('raindown-backup-'))
    .map((n) => join(w.sb.home, n))

/** 把数据目录整份换成 `from`。 */
function putHome(from: string) {
  rmSync(w.home, { recursive: true, force: true })
  cpSync(from, w.home, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
}
const keepHome = (name: string) => {
  const to = join(stage, name)
  cpSync(w.home, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
  return to
}
const get = async (path: string, token?: string) =>
  (await w.api('GET', path, undefined, token)).body
const post = (path: string, body: unknown = {}, token?: string) => w.api('POST', path, body, token)
const said = (r: { status: number; body: Json }) =>
  r.body?.ok === true ? 'ok' : `${r.status} ${r.body?.error?.code}`
const status = async (id: string) => (await get(`/v1/tasks/${id}`)).data?.task?.status as string

const PROJECTIONS = [
  'tasks',
  'task_claims',
  'task_submissions',
  'claim_reports',
  'suggestions',
  'daily_reports',
  'flow_runs',
  'chat_turns',
  'inbox_items',
]
const projections = async () =>
  JSON.stringify(
    await Promise.all(PROJECTIONS.map((t) => w.ledgerRows(`SELECT * FROM ${t} ORDER BY 1, 2`))),
  )

let keys = 0
const hand = (s: Seeded, name: string, extra: Json = {}) => {
  const h = s.held[name]
  if (h === undefined) throw new Error(name)
  return post(
    `/v1/tasks/${h.task}/report`,
    {
      claim_id: h.claim,
      status: 'ready',
      summary: '做好了',
      fields: { output: '见示例文档' },
      idempotency_key: `new-${++keys}`,
      ...extra,
    },
    s.tokens[h.role],
  )
}

const BOOK = `---
name: weekly-report
description: 写一份周报
metadata: { workspace: ws/demo }
---
先看上周的，再写这周的。

\`\`\`yaml raindown-run
kind: weekly-report
gives:
  - { name: report, label: 周报正文, type: text, max_length: 2000, required: true }
reads: [${NOTE}]
\`\`\`
`

try {
  phase('1. 旧程序造数据')
  await w.start({ backup: false })
  const s = await seedOld(w, old, site.url())
  await w.stop()
  await w.start({ backup: false, holdEvidence: true })
  await seedEvidence(w, s)
  const before = Object.fromEntries(
    await Promise.all(
      Object.entries(s.tasks).map(async ([k, id]) => [k, (await get(`/v1/tasks/${id}`)).data]),
    ),
  )
  const oldReport = (await w.rd(['report', 'show', '--date', s.reportDate])).json?.data
  await w.stop()
  const wasEvents = await w.events()
  const wasDigest = treeDigest(w.home)
  note('旧数据', { 任务: Object.keys(s.tasks), 日报: s.reportDate, 事件: wasEvents.length })
  if (flags.freeze !== undefined) await freeze(flags.freeze, s, before, oldReport)

  phase('2. 照文档升级')
  runDoc('升级', 'git pull --ff-only')
  check('升级后代码是新的提交', version(), HEAD)
  const [backup] = backups() as [string]
  check('备份和升级前逐文件相同', treeDigest(join(backup, 'data')), wasDigest)
  await w.start({ backup: false })
  check('旧事件逐条不变', (await w.events()).slice(0, wasEvents.length), wasEvents)
  const opened = await projections()
  check('重建成功', said(await post('/v1/hub/rebuild')), 'ok')
  check('重建前后一致', await projections(), opened)
  for (const [k, was] of Object.entries<Json>(before)) {
    if (k === 'evidence') continue
    const now = (await get(`/v1/tasks/${s.tasks[k]}`)).data
    check(`旧任务 ${k} 状态不变`, now?.task?.status, was.task.status)
  }
  const web = await old.webSession(w)
  for (const [k, id] of Object.entries(s.tasks))
    check(`任务页打得开 ${k}`, (await web.get(`/ui/tasks/${id}`)).status, 200)
  check('运行页打得开', (await web.get(`/ui/runs/${s.run}`)).status, 200)
  check(
    '旧日报读得进',
    (await w.rd(['report', 'show', '--date', s.reportDate])).json?.data?.report,
    oldReport?.report,
  )
  for (const id of [
    'norms/report-how-verified',
    'norms/report-output',
    'skills/plain',
    'skills/numbered',
    NOTE,
  ])
    check(`旧知识读得进 ${id}`, said(await post('/v1/kb/get', { id }, s.tokens.aa)), 'ok')

  // ---------- 旧任务照旧往下走 ----------
  await w.settle()
  const shown = async (id: string) => {
    const d = (await get(`/v1/tasks/${id}`)).data
    return [d?.task?.status, d?.task?.stage]
  }
  const OWNER = ['verifying', 'waiting-human-review']
  check('等取证的，重启后等使用者', await shown(s.tasks.evidence as string), OWNER)
  const handed = async (k: string) => [
    said(await hand(s, k)),
    ...(await shown(s.tasks[k] as string)),
  ]
  const DONE = ['ok', 'done', null]
  check('进行中的交齐就完成', await handed('running'), DONE)
  check('退回重做的交上去等签收', await handed('returned'), ['ok', ...OWNER])
  check('读不到知识库时建的，交上去等使用者', await handed('no_kb'), ['ok', ...OWNER])
  check('读不到全局技能的角色交不了', (await handed('global_skill'))[0], '403 pages_unreadable')
  await post('/v1/roles/near', { workspaces: ['ws/demo', 'ws/global'] })
  check('给角色加上全局以后交得成', await handed('global_skill'), DONE)
  for (const [k, word] of [
    ['asking', '用表格'],
    ['blocked', '材料在示例文档里'],
  ] as const) {
    const id = s.tasks[k] as string
    const block_seq = wasEvents.findLast((e) => e.type === 'task.blocked' && e.task_id === id)?.seq
    check(
      `${k} 回答得了`,
      said(await post(`/v1/tasks/${id}/reply`, { block_seq, text: word })),
      'ok',
    )
    check(`${k} 再交，自动完成`, [said(await hand(s, k)), await status(id)], ['ok', 'done'])
  }
  const sheet = (await get(`/v1/tasks/${s.tasks.verifying}`)).data
  const sub =
    sheet.delivery?.submissions?.at(-1)?.submission_id ?? sheet.task?.submission?.submission_id
  const accepted = await post(`/v1/tasks/${s.tasks.verifying}/accept`, { submission_id: sub })
  check('等签收的签得了', said(accepted), 'ok')
  const c = await post(`/v1/tasks/${s.tasks.queued}/claim`, {}, s.tokens.bb)
  s.held.queued = {
    role: 'bb',
    task: s.tasks.queued as string,
    claim: c.body?.data?.claim?.claim_id,
  }
  check('没人领的，领了交得成', [said(c), ...(await handed('queued'))], ['ok', ...DONE])
  check(
    '工作流第二步交得成',
    said(await hand(s, 'flow_check', { fields: { verdict: 'ok' }, model: 'model-b' })),
    'ok',
  )
  check('工作流往下走了', (await web.get(`/ui/runs/${s.run}`)).html.includes('data-decide='), true)

  // ---------- 待批的 ----------
  for (const [k, id] of Object.entries(s.suggestions)) {
    const d = (await get(`/v1/suggestions/${id}`)).data
    const body = { fingerprint: d.kb_review?.fingerprint ?? d.candidate?.fingerprint }
    const r = await post(`/v1/suggestions/${id}/approve`, body)
    // 旧版提的规范没写怎么核，新版不收。
    check(`批准升级前提的 ${k}`, said(r), k === 'norm' ? '400 validation_failed' : 'ok')
  }

  phase('3. 新程序写新东西')
  const wrote = await w.rd([
    'kb',
    'write',
    'skills/weekly-report',
    '--file',
    old.tempFile(w, 'book.md', BOOK),
  ])
  check('写一页做法', wrote.code === 0 ? 0 : wrote.out, 0)
  const made = await post('/v1/delivery-tasks', {
    goal: '写周报',
    workspace: 'ws/demo',
    playbook: 'weekly-report',
  })
  const task = made.body?.data?.task?.id as string
  check('按做法建任务', said(made), 'ok')
  await w.stop()
  const onlyFields = keepHome('only-fields')
  await w.start({ backup: false })
  await post(`/v1/tasks/${task}/claim`, {}, s.tokens.aa)
  for (const id of ['skills/weekly-report', NOTE])
    check(`带编号读 ${id}`, said(await post('/v1/kb/get', { id, task }, s.tokens.aa)), 'ok')
  await w.stop()
  const full = keepHome('full')
  const read = (await w.events()).find((e) => e.type === 'task.page_read')

  phase('4. 照文档退回')
  runDoc('退回', 'read -r backup', `${backup}\n`)
  check('退回后代码是旧的提交', version().startsWith(flags.old), true)
  check('退回后的数据和备份逐文件相同', treeDigest(w.home), wasDigest)
  check('备份没有被动过', treeDigest(join(backup, 'data')), wasDigest)
  await w.start({ backup: false })
  check('旧程序照常用：重建', said(await post('/v1/hub/rebuild')), 'ok')
  check('旧程序照常用：旧任务交得成', said(await hand(s, 'running')), 'ok')
  check(
    '旧程序照常用：建新任务',
    said(await post('/v1/delivery-tasks', { goal: '新的', workspace: 'ws/demo' })),
    'ok',
  )
  await w.stop()

  phase('5. 旧程序直接打开新数据')
  const oldOpens = async (what: string, probe: string, broken: boolean) => {
    await w.start({ backup: false })
    const bad = '500 internal_error'
    const list = said(await w.api('GET', '/v1/tasks'))
    const one = said(await w.api('GET', `/v1/tasks/${probe}`))
    check(`${what}：起得来；任务清单、这张任务`, [list, one], broken ? [bad, bad] : ['ok', 'ok'])
    const pages = await old.webSession(w)
    const seen = [
      (await pages.get('/ui/board')).status,
      (await pages.get(`/ui/tasks/${probe}`)).status,
    ]
    check(`${what}：看板、任务页`, seen, [200, broken ? 500 : 200])
    const again = said(await post('/v1/hub/rebuild'))
    check(`${what}：重建`, again, broken ? '500 ledger_inconsistent' : 'ok')
  }
  putHome(join(backup, 'data'))
  if (read === undefined) throw new Error('没有读取记录')
  const db = await openDatabase(paths.ledgerDb)
  const cols = (db.prepare('PRAGMA table_info(events)').all() as { name: string }[]).map(
    (x) => x.name,
  )
  const row: Json = {
    ...read,
    payload_json: JSON.stringify(read.payload),
    task_id: s.tasks.running,
    seq: null,
  }
  db.prepare(
    `INSERT INTO events (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
  ).run(...cols.map((x) => row[x] ?? null))
  db.close()
  await oldOpens('只有不认识的事件', s.tasks.running as string, false)
  check('只有不认识的事件：接着交得成', await handed('running'), DONE)
  await w.stop()
  putHome(onlyFields)
  await oldOpens('认识的事件里多了字段', task, true)
  await w.stop()
  putHome(full)
  await oldOpens('两样都有', task, true)
  await w.stop()
  // 最坏的一种：做法要求必读，只读了一页，旧程序照收，也照样自动完成。
  putHome(onlyFields)
  await w.start({ backup: false })
  const got = await post(`/v1/tasks/${task}/claim`, {}, s.tokens.aa)
  check('旧程序上领得了这张', said(got), 'ok')
  const claim_id = (
    await w.ledgerRows(
      "SELECT claim_id FROM task_claims WHERE task_id = ? AND state = 'active'",
      task,
    )
  )[0]?.claim_id
  const fields = { report: '本周上线了两项' }
  const sent = await post(
    `/v1/tasks/${task}/report`,
    { claim_id, status: 'ready', summary: '写好了', fields },
    s.tokens.aa,
  )
  const row0 = (await w.ledgerRows('SELECT status FROM tasks WHERE id = ?', task))[0]
  check('旧程序不核读没读，一页没读也自动完成', [said(sent), row0?.status], ['ok', 'done'])
  check(
    '旧程序还能建新任务',
    said(await post('/v1/delivery-tasks', { goal: '新的', workspace: 'ws/demo' })),
    'ok',
  )
  await w.stop()
  // 旧程序写过以后，再换回新程序。
  run(app0, 'git', ['checkout', '-q', '--detach', HEAD])
  run(app0, 'bun', ['install'])
  try {
    await w.start({ backup: false })
    const r = await post('/v1/hub/rebuild')
    note('旧程序写过以后换回新程序，重建', `${said(r)} ${r.body?.error?.message ?? ''}`)
    await w.stop()
  } catch (e) {
    note('旧程序写过以后换回新程序', (e as Error).message)
  }
} finally {
  await site.close()
  await w.close()
  rmSync(stage, { recursive: true, force: true })
}
phase('完')
console.log(failed === 0 ? '全部通过' : `${failed} 处不对`)
process.exit(failed === 0 ? 0 : 1)

/** 把旧数据存成常规测试的样本：账本、知识库的提交历史、设置和要比对的编号；令牌、凭据、本机地址都不带。 */
async function freeze(to: string, s: Seeded, before: Json, report: Json) {
  rmSync(to, { recursive: true, force: true })
  mkdirSync(to, { recursive: true })
  const db = await openDatabase(paths.ledgerDb)
  db.exec(`VACUUM INTO '${join(to, 'ledger.db')}'`)
  db.close()
  run(paths.brain, 'git', ['bundle', 'create', '-q', join(to, 'brain.bundle'), 'HEAD', 'main'])
  for (const d of ['deliverables', 'flows', 'principals', 'sources'])
    cpSync(join(paths.config, d), join(to, 'config', d), { recursive: true })
  const { tokens: _, ...ids } = s
  const statuses = Object.fromEntries(
    Object.entries<Json>(before).map(([k, v]) => [k, v.task.status]),
  )
  const text = JSON.stringify({ ...ids, statuses, report: report?.report }, null, 2)
  writeFileSync(join(to, 'before.json'), `${text}\n`)
}
