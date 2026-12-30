#!/usr/bin/env bun
/**
 * 升级与退回的检查（add-playbook-pages 5.2）：`bun scripts/upgrade-check.ts [--old <提交>] [--freeze <目录> | --freeze-plain <目录>]`。
 *
 * 旧程序是真的检出旧提交，新程序是当前的 HEAD（没提交的改动不算）。升级和退回跑的是 `docs/install.md` 里那两段原文，
 * 主目录、数据目录、代码都在临时沙盒里，只把装系统服务的 `raindown daemon` 换成空操作。不进常规测试：要检出旧提交、装依赖。
 * `--freeze`、`--freeze-plain`（只有自带设置的那份）把旧程序造的那份数据（去掉令牌和凭据）存成 `packages/hub/test/` 里 `playbook-upgrade.test.ts`、`upgrade-builtin-only.test.ts` 用的样本，存完就停；
 * 目录要还不存在，已有的不删也不覆盖。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { openDatabase, raindownPaths } from '../packages/core/src/index.ts'
import { treeDigest } from './bot-access-e2e-fixtures.ts'
import type { Json, World } from './observations-e2e-fixtures.ts'
import {
  NOTE,
  type OldFixtures,
  type Seeded,
  seedEvidence,
  seedOld,
  seedPlain,
} from './upgrade-check-seed.ts'

const { values: flags } = parseArgs({
  options: {
    old: { type: 'string', default: 'd31ae79c' },
    freeze: { type: 'string' },
    'freeze-plain': { type: 'string' },
  },
})
const plain = flags['freeze-plain'] !== undefined
const target = flags['freeze-plain'] ?? flags.freeze
const freezeTo = target === undefined ? null : resolve(target)
if (freezeTo !== null && existsSync(freezeTo)) {
  console.error(`${freezeTo} 已经有了，没有动它。请先自己移走，再运行一次`)
  process.exit(2)
}
const REPO = join(import.meta.dir, '..')
const HEAD = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
for (const k of Object.keys(process.env)) if (/_proxy$/i.test(k)) delete process.env[k]

let failed = 0
const began = Date.now()
const phase = (what: string) =>
  console.log(`==== ${what}（第 ${Math.round((Date.now() - began) / 1000)} 秒）`)
const check = (what: string, got: unknown, want: unknown) => {
  // 两边都没取到不算相同。
  const same = want !== undefined && Bun.deepEquals(got, want)
  if (!same) failed++
  console.log(
    `${same ? '通过' : '不对'}  ${what}${same ? '' : `\n      得到 ${JSON.stringify(got)?.slice(0, 900)}\n      应为 ${JSON.stringify(want)?.slice(0, 400)}`}`,
  )
}
const note = (what: string, seen: unknown) => console.log(`记录  ${what}：${JSON.stringify(seen)}`)

// ---------- 沙盒：主目录下的 raindown-app 是旧提交，它的上游 main 是当前 HEAD ----------

const stage = realpathSync(mkdtempSync(join(tmpdir(), 'raindown-upgrade-')))
// 克隆、装依赖、造沙盒中途失败，或被中断，也要清掉自己建的这个目录。
process.on('exit', () => rmSync(stage, { recursive: true, force: true }))
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => process.exit(1))
const cache = { BUN_INSTALL_CACHE_DIR: join(stage, 'bun-cache') }
Object.assign(process.env, cache)
const app0 = join(stage, 'app')
const run = (cwd: string, cmd: string, args: string[]) =>
  execFileSync(cmd, args, { cwd, stdio: ['ignore', 'ignore', 'inherit'] })
run(stage, 'git', ['clone', '-q', '--bare', REPO, 'origin.git'])
run(join(stage, 'origin.git'), 'git', ['update-ref', 'refs/heads/main', HEAD])
run(stage, 'git', ['clone', '-q', '-b', 'main', join(stage, 'origin.git'), app0])
run(app0, 'git', ['reset', '-q', '--hard', flags.old])
run(app0, 'bun', ['install'])

const old = (await import(join(app0, 'scripts/observations-e2e-fixtures.ts'))) as OldFixtures
/** 旧程序有没有做法页：有的，规范要写明怎么核。 */
const books = existsSync(join(app0, 'packages/core/src/kb/playbook.ts'))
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
  `#!/bin/sh\ncase "$1" in daemon|hub) exit 0 ;; esac\nexec bun '${app0}/packages/cli/src/main.ts' "$@"\n`,
  { mode: 0o755 },
)
// 文档里的代码目录写死在主目录下；沙盒的主目录里放一个指过去的链接，旧夹具用的路径就不用跟着变。
run(w.sb.home, 'ln', ['-s', app0, 'raindown-app'])
function runDoc(what: string, marker: string, input = '') {
  const block = blocks.find((b) => b.includes(marker))
  if (block === undefined) throw new Error(`docs/install.md 里找不到这一段：${what}`)
  const env = w.sb.env({ RAINDOWN_HOME: w.home, ...cache })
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

const DAILY = `---
name: daily-check
description: 每日检查
---
看一眼昨天的数据。

\`\`\`yaml raindown-run
kind: daily-check
post: checker
every: { every_minutes: 60 }
gives:
  - { name: state, label: 情况, type: choice, options: [正常, 有异常, 没读到数据], required: true }
expect: { state: 正常 }
\`\`\`
`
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
  const s = plain ? await seedPlain(w) : await seedOld(w, old, site.url(), books)
  if (!plain) {
    await w.stop()
    await w.start({ backup: false, holdEvidence: true })
    await seedEvidence(w, s)
  }
  const before = Object.fromEntries(
    await Promise.all(
      Object.entries(s.tasks).map(async ([k, id]) => [k, (await get(`/v1/tasks/${id}`)).data]),
    ),
  )
  const oldReport = plain
    ? null
    : (await w.rd(['report', 'show', '--date', s.reportDate])).json?.data
  await w.stop()
  const wasEvents = await w.events()
  const wasDigest = treeDigest(w.home)
  note('旧数据', { 任务: Object.keys(s.tasks), 日报: s.reportDate, 事件: wasEvents.length })
  if (freezeTo !== null) {
    await freeze(freezeTo, s, before, oldReport, wasEvents.length)
    process.exit(0)
  }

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
  const [probe] = await w.ledgerRows(
    'SELECT evidence FROM tasks WHERE id = ?',
    s.tasks.evidence as string,
  )
  const { outcome, code } = JSON.parse(probe?.evidence ?? '{}')
  check('那次取证算没测成', [outcome, code], ['unknown', 'interrupted'])
  const handed = async (k: string) => [
    said(await hand(s, k)),
    ...(await shown(s.tasks[k] as string)),
  ]
  const DONE = ['ok', 'done', null]
  check('进行中的交齐就完成', await handed('running'), DONE)
  check('退回重做的交上去等签收', await handed('returned'), ['ok', ...OWNER])
  if (!books) check('读不到知识库时建的，交上去等使用者', await handed('no_kb'), ['ok', ...OWNER])
  // 有做法页的那版已经不让读不到的人领，造不出这一张。
  if (!books) {
    check('读不到全局技能的角色交不了', (await handed('global_skill'))[0], '403 pages_unreadable')
    await post('/v1/roles/near', { workspaces: ['ws/demo', 'ws/global'] })
    check('给角色加上全局以后交得成', await handed('global_skill'), DONE)
  }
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
  const run = await web.get(`/ui/runs/${s.run}`)
  check('旧运行写明是升级前开始的', run.html.includes('升级前开始的'), true)
  check(
    '按自定义约定建的，照那份交，交了等使用者',
    [
      said(await hand(s, 'custom', { fields: { words: '写好了' } })),
      ...(await shown(s.tasks.custom as string)),
    ],
    ['ok', ...OWNER],
  )
  if (books)
    check(
      '升级前按做法建的、读过的，照旧交得成',
      [
        said(await hand(s, 'playbook', { fields: { words: '写好了' } })),
        ...(await shown(s.tasks.playbook as string)),
      ],
      DONE,
    )
  const doctor = await w.rd(['doctor'])
  const seen = doctor.json?.data ?? doctor.json?.error?.details
  const retired = ((seen?.checks ?? []) as Json[])
    .filter((c) => c.id.startsWith('retired.'))
    .map((c) => c.id)
  check('体检列出每一处旧设置', retired.toSorted(), [
    'retired.deliverables',
    'retired.entry.ws/demo',
    'retired.flows.ws/demo',
    'retired.rule.helper.always',
    'retired.rule.helper.deliverable',
  ])

  // ---------- 待批的 ----------
  for (const [k, id] of Object.entries(s.suggestions)) {
    const d = (await get(`/v1/suggestions/${id}`)).data
    const body = { fingerprint: d.kb_review?.fingerprint ?? d.candidate?.fingerprint }
    const r = await post(`/v1/suggestions/${id}/approve`, body)
    // 旧版提的规范没写怎么核，新版不收。
    check(`批准升级前提的 ${k}`, said(r), k === 'norm' && !books ? '400 validation_failed' : 'ok')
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

  // 开着自己开始的一页，开过一次，还停着没走完。
  const daily = old.tempFile(w, 'daily.md', DAILY)
  // 到点时按提交时间看这一页是不是后来改过，所以提交时间也用沙盒里的时钟。
  const saved_at = new Date(w.now).toISOString()
  const day = await w.rd(['kb', 'write', 'skills/daily-check', '--file', daily], {
    env: { GIT_COMMITTER_DATE: saved_at, GIT_AUTHOR_DATE: saved_at },
  })
  check('写一页到点自己开始的做法', day.code === 0 ? 0 : day.out, 0)
  const project = join(paths.config, 'workspaces', 'demo.yaml')
  const opened_at = new Date(w.now + 60_000).toISOString()
  writeFileSync(
    project,
    `${readFileSync(project, 'utf8')}posts:\n  checker: [aa]\nplaybooks:\n  daily-check: { auto: '${opened_at}' }\n`,
  )
  await w.start({ backup: false })
  const ran = await post('/v1/delivery-tasks', {
    goal: '看一遍',
    workspace: 'ws/demo',
    playbook: 'daily-check',
  })
  check('开一次运行', [said(ran), typeof ran.body?.data?.run_id], ['ok', 'string'])
  await w.stop()
  const withRun = keepHome('with-run')
  await w.start({ backup: false })
  // 到点时上一次还没走完：记一次没开成。
  await w.advance(61 * 60_000)
  await w.stop()
  const kinds = new Set((await w.events()).map((e) => e.type))
  check('有没开成的记录', kinds.has('flow.missed'), true)
  const withMissed = keepHome('with-missed')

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
    // 已经有做法页的旧程序读得了清单和任务页，只有重建会失败。
    const unreadable = broken && !books
    check(
      `${what}：起得来；任务清单、这张任务`,
      [list, one],
      unreadable ? [bad, bad] : ['ok', 'ok'],
    )
    const pages = await old.webSession(w)
    const seen = [
      (await pages.get('/ui/board')).status,
      (await pages.get(`/ui/tasks/${probe}`)).status,
    ]
    check(`${what}：看板、任务页`, seen, [200, unreadable ? 500 : 200])
    const again = said(await post('/v1/hub/rebuild'))
    check(`${what}：重建`, again, broken ? bad : 'ok')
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
  for (const [what, dir] of [
    ['开过新的运行', withRun],
    ['记过没开成', withMissed],
  ] as const) {
    putHome(dir)
    await w.start({ backup: false })
    const pages = await old.webSession(w)
    note(`${what}：清单、看板、项目页、运行页、重建`, [
      said(await w.api('GET', '/v1/tasks')),
      (await pages.get('/ui/board')).status,
      (await pages.get('/ui/projects/demo')).status,
      (await pages.get(`/ui/runs/${ran.body?.data?.run_id}`)).status,
      said(await post('/v1/hub/rebuild')),
    ])
    const alive = (
      await w.ledgerRows("SELECT count(*) AS n FROM events WHERE type LIKE 'flow.%'")
    )[0]
    note(`${what}：工作流的事件`, alive)
    await w.stop()
  }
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
  check(
    books ? '有做法页的旧程序照样核读没读' : '旧程序不核读没读，一页没读也自动完成',
    [said(sent), row0?.status],
    books ? ['422 submission_rejected', 'running'] : ['ok', 'done'],
  )
  check(
    '旧程序还能建新任务',
    said(await post('/v1/delivery-tasks', { goal: '新的', workspace: 'ws/demo' })),
    'ok',
  )
  await w.stop()

  phase('6. 旧程序写过以后，照文档换回新程序')
  const misused = await w.events()
  runDoc('换回新程序', 'raindown hub rebuild')
  check('代码是新的提交', version(), HEAD)
  await w.start({ backup: false })
  const reopened = await projections()
  check('重建成功', said(await post('/v1/hub/rebuild')), 'ok')
  check('重建前后一致', await projections(), reopened)
  check('旧程序写的事件都在', (await w.events()).slice(0, misused.length), misused)
  check('旧程序上的那张还是原来的状态', await status(task), books ? 'running' : 'done')
  check('任务清单读得出', said(await w.api('GET', '/v1/tasks')), 'ok')
  await w.stop()
} finally {
  await site.close()
  await w.close()
}
phase('完')
console.log(failed === 0 ? '全部通过' : `${failed} 处不对`)
process.exit(failed === 0 ? 0 : 1)

/**
 * 把旧数据存成常规测试的样本：账本、知识库的提交历史、设置和要比对的编号；令牌、凭据、本机地址都不带。
 * 先在自己的临时目录里做好、核过，再放到目标位置。
 */
async function freeze(to: string, s: Seeded, before: Json, report: Json, count: number) {
  const made = join(stage, 'sample')
  mkdirSync(made)
  const db = await openDatabase(paths.ledgerDb)
  db.exec(`VACUUM INTO '${join(made, 'ledger.db')}'`)
  db.close()
  run(paths.brain, 'git', ['bundle', 'create', '-q', join(made, 'brain.bundle'), 'HEAD', 'main'])
  for (const d of ['deliverables', 'flows', 'principals', 'sources', 'workspaces'])
    if (existsSync(join(paths.config, d)))
      cpSync(join(paths.config, d), join(made, 'config', d), { recursive: true })
  const { tokens, ...ids } = s
  const statuses = Object.fromEntries(
    Object.entries<Json>(before).map(([k, v]) => [k, v.task.status]),
  )
  if (!plain && report?.report === undefined) throw new Error('没有取到旧日报，样本没有做成')
  const text = JSON.stringify(
    { ...ids, statuses, ...(plain ? {} : { report: report.report }) },
    null,
    2,
  )
  writeFileSync(join(made, 'before.json'), `${text}\n`)

  // 打开会改写文件，所以核的是副本。
  cpSync(join(made, 'ledger.db'), join(stage, 'sample-check.db'))
  const copy = await openDatabase(join(stage, 'sample-check.db'))
  const events = (copy.prepare('SELECT count(*) AS n FROM events').get() as { n: number }).n
  copy.close()
  if (events !== count) throw new Error('样本里的账本事件数对不上')
  run(paths.brain, 'git', ['bundle', 'verify', '-q', join(made, 'brain.bundle')])
  const files = readdirSync(made, { recursive: true, withFileTypes: true }).filter((f) =>
    f.isFile(),
  )
  for (const f of files) {
    const bytes = readFileSync(join(f.parentPath, f.name))
    if (Object.values(tokens).some((t) => bytes.includes(t)))
      throw new Error(`样本里有令牌：${f.name}`)
  }
  cpSync(made, to, { recursive: true, force: false, errorOnExist: true })
}
