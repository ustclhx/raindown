import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HubClient, LEDGER_INCOMPATIBLE, raindownPaths } from '@raindown/core'
import { commands } from '../../cli/src/commands/index.ts'
import { runCli } from '../../cli/src/run.ts'
import { useIsolatedEnv } from '../../cli/test/isolated-env.ts'
import {
  acquireHubLock,
  hubTokensPath,
  type LedgerStore,
  openLedger,
  type RunningHub,
  runHub,
} from '../src/index.ts'

/**
 * 交付任务的端到端测试（add-delivery-tasks 第 8 节）：每个用例一个经 `raindown init` 建的临时数据目录，
 * 起真实中枢（`runHub`，真实端口），命令行走真实入口 `runCli`，网页按浏览器的方式取页面、读表单、带 cookie 提交，
 * 节点用 HTTP 协议模拟（不起执行器、不调用任何模型）。账本只经第二个只读用途的连接查看，不往里写。
 *
 * 覆盖 delivery-tasks 主流程、task-ledger「混合账本重建」「用旧数据目录启动」、node-protocol「队列里只有交付任务」
 * 「两种任务混在队列里」、knowledge-access「命令行由本人调用」，以及非本人身份在三种入口都不能签收、退回，
 * 带尖括号、引号、& 的文字在页面上按文字显示。
 */

// 清空并还原派工环境（身份、中枢地址、令牌）与数据目录变量；每个用例自己设临时目录。
useIsolatedEnv({ home: true })

const WS = 'ws/global'
const quiet = { info() {}, warn() {}, error() {} } as never

/** 带尖括号、引号与 & 的文字：页面上要按文字显示，命令行原样输出。 */
const GOAL = `<script>alert("目标")</script> & 'x' 整理反馈`
const QUESTION = `标题用 <b>哪个</b> & "哪种"？`
const OUTPUT = `<img src=x onerror="alert(1)"> & '产出'`
const REASON = `缺 <i>截图</i> & "说明"`

/** hono/jsx 的转义：& < > " '。 */
const escaped = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

/** 页面按文字显示 s：有转义后的形式，没有原样的标签（连同紧跟的文字，避开页面自己的同名标签）。 */
function expectText(html: string, s: string) {
  expect(html).toContain(escaped(s))
  expect(html).not.toContain(s)
  for (const m of s.matchAll(/<[^>]*>/g)) {
    expect(html).not.toContain(s.slice(m.index, m.index + m[0].length + 2))
  }
}

// biome-ignore lint/suspicious/noExplicitAny: 命令行与接口的 JSON 形状随命令而变，测试里逐层读取并断言
type Json = Record<string, any>

// ---------- 数据目录、中枢与命令行 ----------

const roots: string[] = []
let hub: RunningHub | undefined
let ledger: LedgerStore | undefined
let home = ''

afterEach(async () => {
  ledger?.close()
  ledger = undefined
  await hub?.stop()
  hub = undefined
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

/** 经 `raindown init` 建一个新的数据目录，并设为本用例的 RAINDOWN_HOME。 */
async function freshHome(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'raindown-delivery-e2e-'))
  roots.push(root)
  home = join(root, 'home')
  process.env.RAINDOWN_HOME = home
  const init = await runCli(['init', '--json'], commands)
  expect(init.exitCode).toBe(0)
  return home
}

/** 起中枢；`port` 不给时取空闲端口，并写进 `config/hub.yaml` 供命令行找到它。 */
async function startHub(port = 0): Promise<RunningHub> {
  // 预置今天和明天的备份文件（仿 actor-tokens.test.ts）：中枢不补做每日备份，
  // 不会在"没有写入"的断言之间插进 hub.backup_done。
  const backups = raindownPaths(home).backups
  mkdirSync(backups, { recursive: true })
  for (const offset of [0, 1]) {
    const d = new Date(Date.now() + offset * 86_400_000)
    const p2 = (n: number) => String(n).padStart(2, '0')
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`
    writeFileSync(join(backups, `raindown-${stamp}-000000.db`), '')
  }
  const started = await runHub({ home, port, logger: quiet, secrets: { watch: false } })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  ledger = await openLedger(raindownPaths(home).ledgerDb)
  return hub
}

/** 停止中枢（先关查看用的账本连接）。 */
async function stopHub() {
  ledger?.close()
  ledger = undefined
  await hub?.stop()
  hub = undefined
}

const store = () => {
  if (!ledger) throw new Error('中枢没有运行')
  return ledger
}
const hubUrl = () => {
  if (!hub) throw new Error('中枢没有运行')
  return hub.url
}
const lastSeq = () => store().latestEvent()?.seq ?? 0
const status = (id: string) => store().getTask(id)?.status
const types = (id: string) =>
  store()
    .taskEvents(id)
    .map((e) => e.type)

/** 以 `--json` 运行命令行，返回退出码与 JSON 文档。 */
async function cli(...args: string[]): Promise<{ exit: number; doc: Json }> {
  const out = await runCli([...args, '--json'], commands)
  return { exit: out.exitCode, doc: JSON.parse(out.stdout) }
}
/** 给人看的输出。 */
const human = (...args: string[]) => runCli(args, commands)

/** 在临时改动的环境变量下运行（命令行的身份与令牌文件读 process.env）。 */
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]))
  Object.assign(process.env, vars)
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

function tempFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-e2e-file-'))
  roots.push(dir)
  const file = join(dir, name)
  writeFileSync(file, content)
  return file
}

async function until<T>(fn: () => T | undefined | Promise<T | undefined>, what: string) {
  const deadline = Date.now() + 10_000
  for (;;) {
    const v = await fn()
    if (v !== undefined) return v
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

async function newTask(goal: string, ...extra: string[]): Promise<string> {
  const r = await cli('task', 'new', goal, '--workspace', WS, ...extra)
  expect(r.exit).toBe(0)
  return r.doc.data.task.id
}
async function claim(id: string): Promise<string> {
  const r = await cli('task', 'claim', id)
  expect(r.exit).toBe(0)
  return r.doc.data.claim.claim_id
}
/** 把上报内容写成文件，经 `raindown report --file` 交上去；返回文件路径与结果。 */
async function report(body: Json, file = tempFile('result.json', JSON.stringify(body))) {
  return { file, ...(await cli('report', '--file', file)) }
}
const ready = (id: string, claimId: string, fields: Json, summary = '整理好了') => ({
  id,
  claim_id: claimId,
  status: 'ready',
  summary,
  fields,
})

// ---------- 模拟节点（HTTP 节点协议，user token，与 hub/test/nodes.test.ts 的领取—完成步骤相同） ----------

function simNode(nodeId: string, capabilities: string[]) {
  const client = new HubClient({ home, actor: 'user' })
  return {
    async register() {
      const r = await client.request('nodes-register', {
        node_id: nodeId,
        hostname: 'e2e',
        version: '0.0.0',
        capabilities,
      })
      expect(r.ok).toBe(true)
    },
    async acquire(waitS = 0): Promise<Json | null> {
      const r = await client.request('leases-acquire', {
        node_id: nodeId,
        capabilities,
        wait_s: waitS,
      })
      if (!r.ok) throw new Error(r.error.message)
      return r.data.lease as Json | null
    },
    async done(lease: Json) {
      const r = await client.request(
        'leases-complete',
        {
          lease_token: lease.lease_token,
          outcome: 'done',
          result: { summary: '跑完了', executor: 'fake', node_id: nodeId },
        },
        lease.lease_id,
      )
      if (!r.ok) throw new Error(r.error.message)
    },
  }
}

// ---------- 浏览器 ----------

/**
 * 按浏览器在页面 Referrer-Policy 下对同源表单 POST 实际会发的 Origin（Fetch 规范「serializing a request
 * origin」）：`no-referrer` 发 `null`；`same-origin` 同源时发源；`strict-origin*`、`no-referrer-when-downgrade`
 * 只在 https 页面发往 http 时为 `null`；其余发源。策略以页面的 meta referrer 为准，没有时取响应头的最后一个有效值，
 * 都没有时是缺省的 strict-origin-when-cross-origin。这样页面策略被改成会让表单丢掉 Origin 时，这里的提交会失败。
 */
const POLICIES = [
  'no-referrer',
  'no-referrer-when-downgrade',
  'same-origin',
  'origin',
  'strict-origin',
  'origin-when-cross-origin',
  'strict-origin-when-cross-origin',
  'unsafe-url',
]
function referrerPolicy(res: Response, html: string): string {
  const meta = /<meta name="referrer" content="([^"]*)"/.exec(html)?.[1]
  const tokens = [
    ...(res.headers.get('referrer-policy') ?? '').split(','),
    ...(meta === undefined ? [] : [meta]),
  ]
    .map((t) => t.trim().toLowerCase())
    .filter((t) => POLICIES.includes(t))
  return tokens.at(-1) ?? 'strict-origin-when-cross-origin'
}
function browserOrigin(page: URL, target: URL, policy: string): string {
  const origin = page.origin
  switch (policy) {
    case 'no-referrer':
      return 'null'
    case 'same-origin':
      return origin === target.origin ? origin : 'null'
    case 'no-referrer-when-downgrade':
    case 'strict-origin':
    case 'strict-origin-when-cross-origin':
      return page.protocol === 'https:' && target.protocol !== 'https:' ? 'null' : origin
    default:
      return origin
  }
}

const unescapeHtml = (s: string) =>
  s
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&#47;', '/')
    .replaceAll('&amp;', '&')

const attrs = (tag: string) =>
  Object.fromEntries(
    [...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1] as string, unescapeHtml(m[2] ?? '')]),
  )

interface Page {
  url: URL
  status: number
  html: string
  policy: string
}

/** 有会话的浏览器：跟随 303、带 cookie，按页面上的表单提交（隐藏字段取自页面）。 */
async function browser() {
  const code = await new HubClient({ home, actor: 'user' }).uiLoginCode()
  if (!code.ok) throw new Error(code.error.message)
  let cookie = ''
  const take = (res: Response) => {
    const v = /raindown_ui_session=([^;]*)/.exec(res.headers.get('set-cookie') ?? '')?.[1]
    if (v !== undefined) cookie = `raindown_ui_session=${v}`
  }
  async function open(path: string): Promise<Page> {
    const url = new URL(path, hubUrl())
    const res = await fetch(url, { headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual' })
    take(res)
    const location = res.headers.get('location')
    if (res.status === 303 && location) return open(location)
    const html = await res.text()
    return { url, status: res.status, html, policy: referrerPolicy(res, html) }
  }
  const login = await open(code.data.login_path)
  expect(login.status).toBe(200)
  expect(cookie).not.toBe('')

  /**
   * 提交页面上 action 路径为 `action` 的表单：隐藏字段取自页面，`values` 只能填表单里有的字段，
   * `submitter` 是被按下的提交按钮（name/value 也得在表单里）。Origin 按页面策略推出。
   */
  async function submit(
    page: Page,
    action: string,
    values: Record<string, string> = {},
    submitter?: { name: string; value: string },
  ): Promise<Page & { posted: number }> {
    const form = [...page.html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/g)].find(
      (m) => new URL(attrs(m[1] ?? '').action ?? '', page.url).pathname === action,
    )
    if (!form) throw new Error(`页面上没有提交到 ${action} 的表单`)
    const inner = form[2] ?? ''
    const names = new Set(
      [...inner.matchAll(/<(?:input|textarea|select|button)\b[^>]*>/g)]
        .map((m) => attrs(m[0]).name)
        .filter((n): n is string => n !== undefined),
    )
    const body = new FormData()
    for (const m of inner.matchAll(/<input\b[^>]*>/g)) {
      const a = attrs(m[0])
      if (a.type === 'hidden' && a.name) body.append(a.name, a.value ?? '')
    }
    for (const [k, v] of Object.entries(values)) {
      if (!names.has(k)) throw new Error(`表单 ${action} 里没有字段 ${k}`)
      body.append(k, v)
    }
    if (submitter) {
      const button = [...inner.matchAll(/<button\b[^>]*>/g)]
        .map((m) => attrs(m[0]))
        .find((a) => a.name === submitter.name && a.value === submitter.value)
      if (!button) throw new Error(`表单 ${action} 里没有按钮 ${submitter.name}=${submitter.value}`)
      body.append(submitter.name, submitter.value)
    }
    // 浏览器提交到表单的 action（片段不随请求发出）。
    const target = new URL(attrs(form[1] ?? '').action ?? '', page.url)
    target.hash = ''
    const res = await fetch(target, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: browserOrigin(page.url, target, page.policy),
        'Sec-Fetch-Site': 'same-origin',
      },
      body,
      redirect: 'manual',
    })
    const location = res.headers.get('location')
    if (res.status === 303 && location) return { ...(await open(location)), posted: 303 }
    const html = await res.text()
    return { url: target, status: res.status, html, policy: page.policy, posted: res.status }
  }
  return { open, submit, cookie: () => cookie }
}

// ---------- 交付主流程（8.1；8.3 在混合账本里再走一遍） ----------

/**
 * 一张已建好的交付任务走完：领 → 提问并经收件箱回答 → 交缺项被拒（无新事件）→ 补齐交（不带键）→ 退回（写原因）
 * → 不带键原样重交拿到已退回的回执 → 改后重交 → 网页签收 → done、本人确认。
 */
async function deliveryFlow(id: string, web: Awaited<ReturnType<typeof browser>>) {
  expect(status(id)).toBe('queued')
  const claimId = await claim(id)
  expect(status(id)).toBe('running')

  // 提问：经收件箱回答（命令行 inbox act，渠道 cli）。
  const asked = await report({
    id,
    claim_id: claimId,
    status: 'question',
    summary: '拿不准',
    question: QUESTION,
    options: [
      { label: 'A', description: '简短' },
      { label: 'B', description: '详细' },
    ],
    recommended: 'A',
  })
  expect(asked.exit).toBe(0)
  expect(status(id)).toBe('blocked')
  const item = await until(
    () => store().listInboxItems({ task_id: id, state: 'open' })[0],
    '提问条目',
  )
  // 收件箱：命令行原样显示，网页按文字显示。
  const listed = await human('inbox', 'list')
  expect(listed.stdout).toContain(GOAL.slice(0, 20))
  const inboxPage = await web.open('/ui')
  expectText(inboxPage.html, QUESTION)
  expectText(inboxPage.html, GOAL)
  const shortId = (await cli('inbox', 'list')).doc.data.items.find(
    (i: Json) => i.id === item.id,
  ).short_id
  const answered = await cli('inbox', 'act', shortId, 'reply', 'A')
  expect(answered.exit).toBe(0)
  await until(() => (status(id) === 'running' ? true : undefined), '回答后回到进行中')
  const replied = store()
    .taskEvents(id)
    .find((e) => e.type === 'task.replied')
  expect(replied?.payload).toMatchObject({ via: 'cli', text: 'A' })
  expect(store().getInboxItem(item.id)?.state).toBe('closed')
  expect(store().activeClaim(id)?.claim_id).toBe(claimId)

  // 交缺项：被拒，没有新事件。
  let seq = lastSeq()
  const missing = await report(ready(id, claimId, {}))
  expect(missing.exit).toBe(1)
  expect(missing.doc.error.code).toBe('submission_rejected')
  expect(missing.doc.error.details.problems).toMatchObject([{ field: 'output', code: 'missing' }])
  expect(lastSeq()).toBe(seq)
  expect(status(id)).toBe('running')

  // 补齐交（不带键）。
  const first = await report(ready(id, claimId, { output: OUTPUT, evidence: ['commit:abc1234'] }))
  expect(first.exit).toBe(0)
  const s1: string = first.doc.data.submission.submission_id
  expect(first.doc.data.submission).toMatchObject({ duplicate: false, status: 'verifying' })
  expect(status(id)).toBe('verifying')

  // 退回（写原因）。
  const returned = await cli('task', 'return', id, REASON, '--submission-id', s1)
  expect(returned.exit).toBe(0)
  expect(status(id)).toBe('running')

  // 不带键原样重交：拿到已退回的那份回执，没有新事件。
  seq = lastSeq()
  const again = await report({}, first.file)
  expect(again.exit).toBe(0)
  expect(again.doc.data.seq).toBeNull()
  expect(again.doc.data.submission).toMatchObject({
    duplicate: true,
    submission_id: s1,
    claim_id: claimId,
    state: 'returned',
    status: 'running',
    decision: { by: 'user', text: REASON },
  })
  expect(
    store()
      .taskSubmissions(id)
      .find((s) => s.submission_id === s1)?.state,
  ).toBe('returned')
  expect(lastSeq()).toBe(seq)
  expect(status(id)).toBe('running')

  // 改后重交（不带键）：新的一份。
  const second = await report(
    ready(id, claimId, { output: `${OUTPUT}（已补截图）`, evidence: ['commit:abc1234'] }, '补上了'),
  )
  expect(second.exit).toBe(0)
  const s2: string = second.doc.data.submission.submission_id
  expect(s2).not.toBe(s1)
  expect(status(id)).toBe('verifying')

  // 任务页、看板按文字显示目标、字段值与退回原因。
  const taskPage = await web.open(`/ui/tasks/${id}`)
  expect(taskPage.status).toBe(200)
  for (const s of [GOAL, OUTPUT, REASON]) expectText(taskPage.html, s)
  const board = await web.open('/ui/board')
  expectText(board.html, GOAL)

  // 网页签收。
  const accepted = await web.submit(taskPage, `/ui/tasks/${id}/accept`)
  expect(accepted.posted).toBe(303)
  expect(accepted.url.pathname).toBe(`/ui/tasks/${id}`)
  expect(accepted.status).toBe(200)
  expect(accepted.html).toContain('本人确认')
  expect(accepted.html).toContain('data-status="done"')
  expect(status(id)).toBe('done')
  const decision = store()
    .taskEvents(id)
    .find((e) => e.type === 'task.accepted')
  expect(decision).toMatchObject({
    actor: 'user',
    payload: { submission_id: s2, self_confirmed: true },
  })
  const shown = (await human('task', 'show', id)).stdout
  for (const s of [GOAL, QUESTION, OUTPUT, REASON, '本人确认']) expect(shown).toContain(s)
  return { claimId, s1, s2, files: [first.file, second.file] as const }
}

// ---------- 8.1 ----------

describe('8.1 无节点全流程', () => {
  test('init → 起中枢 → 命令行建、领、问答、交、退、重交、网页签收 → done、本人确认', async () => {
    await freshHome()
    await startHub()
    const id = await newTask(GOAL)
    const web = await browser()
    const { s1, s2 } = await deliveryFlow(id, web)
    const json = (await cli('task', 'show', id)).doc.data
    expect(json.task).toMatchObject({ status: 'done', attempt: 0 })
    expect(json.attempts).toEqual([])
    expect(json.delivery.submissions).toMatchObject([
      { submission_id: s1, state: 'returned', decision: { by: 'user', text: REASON } },
      { submission_id: s2, state: 'accepted', decision: { by: 'user', self_confirmed: true } },
    ])
    // 全程没有派工。
    expect(types(id)).not.toContain('task.started')
    expect(types(id)).not.toContain('lease.granted')
  }, 30_000)
})

// ---------- 8.2 ----------

describe('8.2 约定改动只影响之后建的任务', () => {
  test('建 A 后给 general 加必填字段再建 B：A 不要求、B 要求，版本不同', async () => {
    await freshHome()
    await startHub()
    const a = await newTask('任务 A')
    const file = join(home, 'config', 'deliverables', 'general.yaml')
    const original = readFileSync(file, 'utf8')
    const changed = original
      .replace('checks:', '  - name: link\n    label: 链接\n    type: text\nchecks:')
      .replace('fields: [output]', 'fields: [output, link]')
    expect(changed).not.toBe(original)
    writeFileSync(file, changed)
    const b = await newTask('任务 B')

    const showA = (await cli('task', 'show', a)).doc.data.task.deliverable
    const showB = (await cli('task', 'show', b)).doc.data.task.deliverable
    expect(showA.name).toBe('general')
    expect(showB.name).toBe('general')
    expect(showA.version).not.toBe(showB.version)
    expect(showA.spec.fields.map((f: Json) => f.name)).toEqual(['output', 'evidence'])
    expect(showB.spec.fields.map((f: Json) => f.name)).toEqual(['output', 'evidence', 'link'])

    // A 不填 link 照样交上；B 不填 link 被拒、没有新事件。
    const ca = await claim(a)
    const ra = await report(ready(a, ca, { output: '交了' }))
    expect(ra.exit).toBe(0)
    expect(status(a)).toBe('verifying')
    const cb = await claim(b)
    const seq = lastSeq()
    const rb = await report(ready(b, cb, { output: '交了' }))
    expect(rb.exit).toBe(1)
    expect(rb.doc.error.code).toBe('submission_rejected')
    expect(rb.doc.error.details.problems).toMatchObject([{ field: 'link', code: 'missing' }])
    expect(lastSeq()).toBe(seq)
    const rb2 = await report(ready(b, cb, { output: '交了', link: 'https://example.com/x' }))
    expect(rb2.exit).toBe(0)
    expect(status(b)).toBe('verifying')
  }, 30_000)
})

// ---------- 8.3 ----------

/** 两种任务的 show、领取与回执（结果单）：重启、重建前后逐项比较。 */
async function record(ids: string[]) {
  const out: Json = {}
  for (const id of ids) {
    const shown = await cli('task', 'show', id)
    expect(shown.exit).toBe(0)
    out[id] = {
      show: shown.doc.data,
      claims: store().taskClaims(id),
      submissions: store().taskSubmissions(id),
    }
  }
  return out
}

/**
 * 交单人用命令行原样重交主流程里的两份文件取回执：都不写事件、序号为空、是重复，
 * 原领取与提交编号；一份已退回并带原因，一份已签收且本人确认。返回两份完整回执。
 */
async function resubmitted(
  id: string,
  flow: Awaited<ReturnType<typeof deliveryFlow>>,
): Promise<Json[]> {
  const seq = lastSeq()
  const out: Json[] = []
  for (const file of flow.files) {
    const r = await report({}, file)
    expect(r.exit).toBe(0)
    expect(r.doc.data.seq).toBeNull()
    out.push(r.doc.data.submission)
  }
  const [returned, accepted] = out as [Json, Json]
  expect(returned).toMatchObject({
    task_id: id,
    claim_id: flow.claimId,
    submission_id: flow.s1,
    duplicate: true,
    status: 'done',
    state: 'returned',
    decision: { by: 'user', text: REASON },
  })
  expect(accepted).toMatchObject({
    task_id: id,
    claim_id: flow.claimId,
    submission_id: flow.s2,
    duplicate: true,
    status: 'done',
    state: 'accepted',
    decision: { by: 'user', self_confirmed: true },
  })
  for (const r of out) {
    expect(r.checks.length).toBeGreaterThan(0)
    expect(typeof r.decision.at).toBe('string')
  }
  expect(lastSeq()).toBe(seq)
  expect(status(id)).toBe('done')
  return out
}

describe('8.3 混合账本、重启与重建', () => {
  test('交付任务与 fake 托管任务同在一个中枢：节点只跑托管；重启、在线重建后两种任务不变，建任务重试返回原任务', async () => {
    await freshHome()
    const first = await startHub()
    const port = first.port

    // 先排交付任务，后排托管任务（两个入口都带幂等键）。
    const delivery = await newTask(GOAL, '--idempotency-key', 'e2e-delivery')
    const managedFile = tempFile(
      'managed.json',
      JSON.stringify({
        goal: '托管：fake 跑一遍',
        workspace: WS,
        role: 'dev',
        executor: 'fake',
        idempotency_key: 'e2e-managed',
      }),
    )
    const madeManaged = await cli('task', 'create', '--file', managedFile)
    expect(madeManaged.exit).toBe(0)
    const managed: string = madeManaged.doc.data.task.id

    // 网页建一张交付任务（记下表单里的幂等键，之后重试）。
    const web = await browser()
    const newPage = await web.open('/ui/tasks/new')
    const webValues = { workspace: WS, goal: '网页建的交付任务', deliverable: 'general' }
    const webMade = await web.submit(newPage, '/ui/tasks', webValues)
    expect(webMade.posted).toBe(303)
    const webTask = webMade.url.pathname.split('/').at(-1) as string
    expect(store().getTask(webTask)?.contract.kind).toBe('delivery')

    // 模拟节点只领到托管任务并跑到 done；交付任务始终 queued、没有 task.started。
    const node = simNode('n-e2e', ['executor:fake'])
    await node.register()
    const lease = await node.acquire()
    expect(lease?.task_id).toBe(managed)
    expect(status(managed)).toBe('running')
    await node.done(lease as Json)
    expect(status(managed)).toBe('done')
    expect(await node.acquire(1)).toBeNull()
    for (const id of [delivery, webTask]) {
      expect(status(id)).toBe('queued')
      expect(types(id)).not.toContain('task.started')
      expect(store().activeLease(id)).toBeNull()
    }

    // 同一个账本里走完交付主流程；签收后原样重交两份文件取回执作基线。
    const flow = await deliveryFlow(delivery, web)
    const receipts = await resubmitted(delivery, flow)

    const ids = [delivery, managed, webTask]
    const before = await record(ids)
    expect(before[delivery].claims).toHaveLength(1)
    expect(before[delivery].submissions).toHaveLength(2)

    // 停止中枢 → 用同一目录重启：两种任务的 show、领取与回执不变。
    await stopHub()
    await startHub(port)
    expect(await record(ids)).toEqual(before)
    expect(await resubmitted(delivery, flow)).toEqual(receipts)

    // 在线重建：事件派生的列逐表一致（软状态列除外），show 也不变。
    const projections = store().snapshot({ includeSoft: false })
    const seq = lastSeq()
    const rebuilt = await cli('hub', 'rebuild')
    expect(rebuilt.exit).toBe(0)
    expect(rebuilt.doc.data.events_replayed).toBeGreaterThanOrEqual(seq)
    expect(store().snapshot({ includeSoft: false })).toEqual(projections)
    expect(await record(ids)).toEqual(before)
    expect(await resubmitted(delivery, flow)).toEqual(receipts)

    // 两个入口的建任务重试仍返回原任务，不新建。
    const count = store().listTasks({ limit: -1 }).length
    const retryCli = await cli(
      'task',
      'new',
      GOAL,
      '--workspace',
      WS,
      '--idempotency-key',
      'e2e-delivery',
    )
    expect(retryCli.exit).toBe(0)
    expect(retryCli.doc.data).toMatchObject({ created: false, task: { id: delivery } })
    const retryManaged = await cli('task', 'create', '--file', managedFile)
    expect(retryManaged.exit).toBe(0)
    expect(retryManaged.doc.data.task.id).toBe(managed)
    // 网页会话不跨重启：重新登录后，把重启前那张新建表单（同一个幂等键）再提交一次。
    const relogged = await browser()
    const retryWeb = await relogged.submit(newPage, '/ui/tasks', webValues)
    expect(retryWeb.posted).toBe(303)
    expect(retryWeb.url.pathname).toBe(`/ui/tasks/${webTask}`)
    expect(store().listTasks({ limit: -1 })).toHaveLength(count)
  }, 60_000)
})

// ---------- 8.4 ----------

describe('8.4 节点只领托管任务', () => {
  test('队列里只有交付任务：节点等待后领到空，无租约、无 task.started', async () => {
    await freshHome()
    await startHub()
    const id = await newTask('只有交付任务')
    const node = simNode('n-full', [
      'executor:fake',
      'executor:claude-sdk',
      'executor:codex-exec',
      'executor:codex-orca',
      'executor:pr-merge',
    ])
    await node.register()
    const seq = lastSeq()
    const started = Date.now()
    expect(await node.acquire(1)).toBeNull()
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
    expect(status(id)).toBe('queued')
    expect(types(id)).not.toContain('task.started')
    expect(store().activeLease(id)).toBeNull()
    const written = store()
      .eventsAfter(seq, {}, 1_000)
      .map((e) => e.type)
    expect(written).not.toContain('lease.granted')
    expect(written).not.toContain('task.started')
  }, 30_000)
})

// ---------- 8.5 ----------

describe('8.5 命令行与网页签收等价', () => {
  test('两张同条件的交付任务，一张命令行签收、一张网页签收：决定人与本人确认一致', async () => {
    await freshHome()
    await startHub()
    const ids: string[] = []
    const sids: string[] = []
    for (const _ of [0, 1]) {
      const id = await newTask('同条件的任务')
      const c = await claim(id)
      const r = await report(ready(id, c, { output: '见文档' }))
      expect(r.exit).toBe(0)
      ids.push(id)
      sids.push(r.doc.data.submission.submission_id)
    }
    const [byCli, byWeb] = ids as [string, string]
    const out = await human('task', 'accept', byCli, '--submission-id', sids[0] as string)
    expect(out.exitCode).toBe(0)
    expect(out.stdout).toContain('本人确认')
    const web = await browser()
    const page = await web.open(`/ui/tasks/${byWeb}`)
    expect((await web.submit(page, `/ui/tasks/${byWeb}/accept`)).posted).toBe(303)

    const accepted = (id: string) => {
      const e = store()
        .taskEvents(id)
        .find((ev) => ev.type === 'task.accepted')
      if (!e) throw new Error('没有签收事件')
      const { submission_id, ...rest } = e.payload as Json
      return { actor: e.actor, submission_id, rest }
    }
    const a = accepted(byCli)
    const b = accepted(byWeb)
    expect(a.submission_id).toBe(sids[0])
    expect(b.submission_id).toBe(sids[1])
    expect(a.actor).toBe('user')
    expect(b.actor).toBe(a.actor)
    expect(a.rest).toEqual({ self_confirmed: true })
    expect(b.rest).toEqual(a.rest)
    const decisions = await Promise.all(
      ids.map(async (id) => (await cli('task', 'show', id)).doc.data.delivery.submissions[0]),
    )
    expect(decisions[0].decision).toMatchObject({ by: 'user', self_confirmed: true })
    expect(decisions[1].decision).toMatchObject({
      by: decisions[0].decision.by,
      self_confirmed: decisions[0].decision.self_confirmed,
    })
    for (const id of ids) expect(status(id)).toBe('done')
  }, 30_000)
})

// ---------- 非本人身份 ----------

describe('非本人身份在三种入口都不能签收、退回', () => {
  test('派工令牌、唤醒令牌、降级的身份：命令行、接口、网页都被拒，没有写入；本人随后照常签收', async () => {
    await freshHome()
    // 唤醒令牌需要一个启用 supervisor 的项目（登记一个仓库作为工作目录）。
    const repo = mkdtempSync(join(tmpdir(), 'raindown-e2e-repo-'))
    roots.push(repo)
    writeFileSync(
      join(home, 'config', 'workspaces', 'demo.yaml'),
      `id: demo\nkind: product\nname: Demo\ndescription: 端到端\nrepos: [${JSON.stringify(repo)}]\n`,
    )
    await startHub()
    const id = await newTask(GOAL)
    const c = await claim(id)
    const sub = await report(ready(id, c, { output: OUTPUT }))
    expect(sub.exit).toBe(0)
    const sid: string = sub.doc.data.submission.submission_id

    // 派工令牌：fake 节点领到的托管任务。
    const managedFile = tempFile(
      'managed.json',
      JSON.stringify({ goal: '托管', workspace: WS, role: 'dev', executor: 'fake' }),
    )
    expect((await cli('task', 'create', '--file', managedFile)).exit).toBe(0)
    const fake = simNode('n-fake', ['executor:fake'])
    await fake.register()
    const dispatch: string = (await fake.acquire())?.dispatch_token
    expect(dispatch).toBeString()
    // 唤醒令牌：给 ws/demo 下指令，supervisor 节点领到唤醒任务。
    expect((await cli('ask', 'ws/demo', '看一下进度')).doc.data.state).toBe('started')
    const sup = simNode('n-sup', ['executor:claude-sdk'])
    await sup.register()
    const wake: string = (await sup.acquire())?.wake_token
    expect(wake).toBeString()
    const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()

    const seq = lastSeq()
    const unchanged = () => {
      expect(lastSeq()).toBe(seq)
      expect(status(id)).toBe('verifying')
    }
    const decide = [
      ['task', 'accept', id, '--submission-id', sid],
      ['task', 'return', id, REASON, '--submission-id', sid],
    ]

    // 命令行：降级身份（环境变量、--actor）、派工令牌文件、唤醒令牌文件。
    const dispatchFile = tempFile('dispatch.token', dispatch)
    const wakeFile = tempFile('wake.token', wake)
    const cliCases: [string, Record<string, string>, string[], string][] = [
      ['RAINDOWN_ACTOR=claude', { RAINDOWN_ACTOR: 'claude' }, [], 'user_only'],
      ['--actor codex', {}, ['--actor', 'codex'], 'user_only'],
      [
        '派工令牌',
        { RAINDOWN_LEASE_TOKEN_FILE: dispatchFile, RAINDOWN_HUB_URL: hubUrl() },
        [],
        'actor_mismatch',
      ],
      ['唤醒令牌', { RAINDOWN_HUB_TOKEN_FILE: wakeFile }, [], 'actor_mismatch'],
    ]
    for (const [name, env, extra, code] of cliCases) {
      for (const args of decide) {
        const r = await withEnv(env, () => cli(...args, ...extra))
        expect({ name, exit: r.exit, ok: r.doc.ok, code: r.doc.error?.code }).toEqual({
          name,
          exit: 1,
          ok: false,
          code,
        })
        unchanged()
      }
    }

    // 接口：user token 带降级的身份头、派工令牌、唤醒令牌。
    const apiCases: [string, Record<string, string>, string][] = [
      [
        '身份头',
        { Authorization: `Bearer ${userToken}`, 'X-Raindown-Actor': 'claude' },
        'user_only',
      ],
      ['派工令牌', { Authorization: `Bearer ${dispatch}` }, 'forbidden'],
      ['唤醒令牌', { Authorization: `Bearer ${wake}` }, 'user_only'],
    ]
    for (const [name, headers, code] of apiCases) {
      for (const [path, body] of [
        [`/v1/tasks/${id}/accept`, { submission_id: sid }],
        [`/v1/tasks/${id}/return`, { submission_id: sid, reason: REASON }],
      ] as const) {
        const res = await fetch(new URL(path, hubUrl()), {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        const doc = (await res.json()) as Json
        expect({ name, path, status: res.status, ok: doc.ok, code: doc.error?.code }).toEqual({
          name,
          path,
          status: 403,
          ok: false,
          code,
        })
        unchanged()
      }
    }

    // 网页：没有会话、只带令牌或身份头的同源表单提交一律被拒（网页身份只来自会话）。
    const origin = new URL(hubUrl()).origin
    for (const [name, headers] of apiCases) {
      for (const [path, fields] of [
        [`/ui/tasks/${id}/accept`, { _submission: sid }],
        [`/ui/tasks/${id}/return`, { _submission: sid, _reason: REASON }],
      ] as const) {
        const form = new FormData()
        for (const [k, v] of Object.entries(fields)) form.append(k, v)
        const res = await fetch(new URL(path, hubUrl()), {
          method: 'POST',
          headers: { ...headers, Origin: origin, 'Sec-Fetch-Site': 'same-origin' },
          body: form,
          redirect: 'manual',
        })
        const html = await res.text()
        expect({ name, path, status: res.status }).toEqual({ name, path, status: 401 })
        // 登录提示页不带任务内容：原样的和转义后的目标都不出现。
        expect(html).not.toContain(GOAL.slice(0, 8))
        expect(html).not.toContain(escaped(GOAL).slice(0, 12))
        expect(html).not.toContain('整理反馈')
        unchanged()
      }
    }
    expect(types(id)).not.toContain('task.accepted')
    expect(types(id)).not.toContain('task.returned')

    // 对照：本人在命令行签收照常成功（上面的拒绝不是请求本身写错）。
    const ok = await cli(...(decide[0] as string[]))
    expect(ok.exit).toBe(0)
    expect(status(id)).toBe('done')
  }, 60_000)
})

// ---------- 8.6 ----------

/** 目录树的逐条快照：文件记内容，链接记指向（不跟随），目录记为空串。 */
function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string, prefix: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name)
      const st = lstatSync(p)
      if (st.isSymbolicLink()) out[prefix + name] = `link:${readlinkSync(p)}`
      else if (st.isDirectory()) {
        out[`${prefix + name}/`] = ''
        walk(p, `${prefix}${name}/`)
      } else out[prefix + name] = `file:${readFileSync(p).toString('base64')}`
    }
  }
  walk(dir, '')
  return out
}

describe('8.6 旧数据目录', () => {
  /** init 之后在 state/ 放旧版本的账本文件与日志。 */
  async function legacyHome() {
    await freshHome()
    const state = raindownPaths(home).state
    writeFileSync(join(state, 'raindown.db'), Buffer.from('SQLite format 3\0旧版本的账本'))
    writeFileSync(join(state, 'raindown.db-wal'), Buffer.alloc(4096, 7))
    return state
  }

  async function expectRejected() {
    const out = await human('hub', 'start')
    expect(out.exitCode).toBe(1)
    expect(out.stderr).toContain(`error[${LEDGER_INCOMPATIBLE}]`)
    expect(out.stderr).toContain('raindown.db')
    expect(out.stderr).toContain('raindown.db-wal')
    expect(out.stderr).toContain('RAINDOWN_HOME')
    expect(out.stderr).toContain('请换一个新的数据目录')
    const json = await cli('hub', 'start')
    expect(json.exit).toBe(1)
    expect(json.doc.error.code).toBe(LEDGER_INCOMPATIBLE)
    expect(json.doc.error.details.files).toEqual(['raindown.db', 'raindown.db-wal'])
    const paths = raindownPaths(home)
    expect(existsSync(paths.hubToken)).toBe(false)
    expect(existsSync(hubTokensPath(home))).toBe(false)
    expect(existsSync(paths.ledgerDb)).toBe(false)
  }

  test('先取放一次锁的干净目录：命令行起中枢退出并提示换目录、列出旧文件，整个数据目录逐字节不变、不生成令牌', async () => {
    await legacyHome()
    const warm = await acquireHubLock(home)
    if (!warm.ok) throw new Error(warm.error.message)
    await warm.data.release()
    // 干净目录：没有残留的进程记录与待轮转的运行日志。
    expect(existsSync(join(raindownPaths(home).state, 'hub.pid'))).toBe(false)
    expect(existsSync(join(raindownPaths(home).logs, 'hub.log'))).toBe(false)
    const before = snapshotTree(home)
    await expectRejected()
    expect(snapshotTree(home)).toEqual(before)
  }, 30_000)

  test('首次启动：除了单实例锁文件，数据目录没有任何新增或改动', async () => {
    const state = await legacyHome()
    const before = snapshotTree(home)
    await expectRejected()
    const after = snapshotTree(home)
    const added = Object.keys(after).filter((k) => !(k in before))
    expect(added).toEqual(['state/hub.lock'])
    for (const k of added) delete after[k]
    expect(after).toEqual(before)
    expect(
      readdirSync(state)
        .filter((n) => n.startsWith('raindown.db'))
        .sort(),
    ).toEqual(['raindown.db', 'raindown.db-wal'])
  }, 30_000)
})

// ---------- 8.7 ----------

/** 模型开发包：各家模型的官方或常用 SDK。 */
const MODEL_SDK =
  /^(@anthropic-ai\/|anthropic$|openai$|@openai\/|@google\/(generative-ai|genai)|@google-ai\/|@ai-sdk\/|ai$|cohere-ai$|@mistralai\/|ollama$|groq-sdk$|@aws-sdk\/client-bedrock)/

const PACKAGES = join(import.meta.dir, '..', '..')
type Manifest = Partial<
  Record<
    'dependencies' | 'devDependencies' | 'peerDependencies' | 'optionalDependencies',
    Record<string, string>
  >
>
const manifest = (pkg: string): Manifest =>
  JSON.parse(readFileSync(join(PACKAGES, pkg, 'package.json'), 'utf8'))

/** 一个包（连同它依赖的本仓库包）用到的全部依赖名。 */
function allDeps(pkg: string, seen = new Set<string>()): string[] {
  if (seen.has(pkg)) return []
  seen.add(pkg)
  const m = manifest(pkg)
  const names = [
    ...Object.keys(m.dependencies ?? {}),
    ...Object.keys(m.devDependencies ?? {}),
    ...Object.keys(m.peerDependencies ?? {}),
    ...Object.keys(m.optionalDependencies ?? {}),
  ]
  return [
    ...names,
    ...names
      .filter((n) => n.startsWith('@raindown/'))
      .flatMap((n) => allDeps(n.slice('@raindown/'.length), seen)),
  ]
}

describe('8.7 内核不依赖模型', () => {
  test('core、hub、mcp 及它们依赖的本仓库包里没有模型开发包', () => {
    for (const pkg of ['core', 'hub', 'mcp']) {
      const deps = allDeps(pkg)
      expect(deps.length).toBeGreaterThan(0)
      expect({ pkg, model: deps.filter((d) => MODEL_SDK.test(d)) }).toEqual({ pkg, model: [] })
      expect(deps).not.toContain('@raindown/node')
    }
    // 对照：执行器所在的 node 包确实依赖模型开发包，说明上面的识别有效。
    expect(allDeps('node').some((d) => MODEL_SDK.test(d))).toBe(true)
  })
})
