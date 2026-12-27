import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { ROLE_TOKEN_PREFIX, raindownPaths, redactSecrets } from '@raindown/core'
import { writeKbFile } from '../../core/test/helpers.ts'
import {
  credentialFilePath,
  hubTokensPath,
  type LedgerStore,
  openLedger,
  type RunningHub,
  redactingLogger,
} from '../src/index.ts'
import { askedSeq } from './asked-seq.ts'
import { browserForms, type FormFields } from './browser-form.ts'
import {
  collectingLogger,
  E2eClock,
  httpCall,
  type LogLines,
  type Reply,
  startE2eHub,
  userTokenOf,
} from './roles-e2e-fixtures.ts'
import { cleanRoots, roleHome } from './roles-fixtures.ts'
import { sseReader } from './server-fixtures.ts'
import { tidyHtml } from './tidy-html.ts'
import { startTrial as startTrialOnPage, trialOnce } from './ui-fixtures.ts'

/**
 * 角色领取的端到端测试（add-role-claims 12.1；PRD §14 第 2 步的验收场景）：一个临时数据目录、一个真实中枢
 * （`runHub`、真实端口、可推进的墙钟），从头到尾按 PRD 的顺序走一遍，跨一次正常停启，不调用任何模型。
 *
 * 一律走真实入口：角色经 `POST /v1/roles` 建、凭据经 `POST /v1/roles/:id/credentials` 签发（第 9B 节唯一的签发入口），
 * 角色请求用签发返回的明文；换手、签收、退回、回答都由本人经接口或网页做；到期靠推进中枢时钟。
 * 本文件的用例按顺序共用同一个中枢与数据，前一步的结果是后一步的起点；用例名、注释写明对应的 Scenario。
 * 断言不依赖网页上的文字（网页文案在第 10B 节会改），网页只看状态码、表单字段、`data-` 属性与账本。
 *
 * 失败输出不带明文：凡是可能含凭据明文的值（文件内容、登记表全文、响应原文、请求头）一律先算成
 * 布尔值、编号或数量再交给 expect，`ok()` 失败时只报状态码与错误码。
 */

const WS = 'ws/demo'
const OTHER_WS = 'ws/demo-other'

const roots: string[] = []
const clock = new E2eClock()
const logs: LogLines = []
let home = ''
let hub: RunningHub | undefined
let userToken = ''

/** 每个角色签发到的凭据：编号、文件、明文（只在测试进程内存与临时目录里）。 */
const creds: Record<string, { id: string; file: string; secret: string }[]> = {}
const secretOf = (role: string) => {
  const c = creds[role]?.at(-1)
  if (!c) throw new Error(`角色 ${role} 没有凭据`)
  return c.secret
}

const url = () => {
  if (!hub) throw new Error('中枢没在运行')
  return hub.url
}
const asUser = (path: string, body?: unknown, method?: string) =>
  httpCall(url(), path, userToken, {
    ...(body === undefined ? {} : { body }),
    ...(method ? { method } : {}),
  })
const asRole = (role: string, path: string, body?: unknown, method?: string) =>
  httpCall(url(), path, secretOf(role), {
    ...(body === undefined ? {} : { body }),
    ...(method ? { method } : {}),
  })
const asToken = (token: string, path: string, body?: unknown) =>
  httpCall(url(), path, token, body === undefined ? {} : { body })

/** 账本最大序号（健康检查公开）。 */
const seq = async () => (await httpCall(url(), '/v1/health', null)).body.data.ledger_seq as number

/** 状态码对上就取出 data；对不上只报状态码与错误码（不带响应原文，免得把明文带进失败输出）。 */
const ok = (r: Reply, status = 200) => {
  if (r.status !== status) {
    throw new Error(`期望 ${status}，实际 ${r.status}（${r.body.error?.code ?? '没有错误码'}）`)
  }
  return r.body.data
}

/** 运行时拼出的样本凭据（格式与角色凭据相同，从没签发过）：放进留言与堆栈，核对遮蔽。 */
const SAMPLE = `${ROLE_TOKEN_PREFIX}${'x'.repeat(43)}`
const MASK = '[REDACTED:raindown-role-credential]'

/** 被拒的断言：状态码、错误码、说明里该有的话，以及账本序号前后不变。 */
async function rejected(
  call: () => Promise<Reply>,
  status: number,
  code: string,
  says: string[] = [],
): Promise<Reply> {
  const before = await seq()
  const r = await call()
  expect([r.status, r.body.error?.code]).toEqual([status, code])
  for (const s of says) expect([s, String(r.body.error?.message).includes(s)]).toEqual([s, true])
  expect(await seq()).toBe(before)
  return r
}

const newTask = async (over: Record<string, unknown> = {}) =>
  ok(
    await asUser('/v1/delivery-tasks', {
      goal: '整理周报',
      workspace: WS,
      owner_sign_off: true,
      ...over,
    }),
    201,
  ).task.id as string
const show = async (id: string) => ok(await asUser(`/v1/tasks/${id}`))
const claimAs = async (role: string, id: string) =>
  ok(await asRole(role, `/v1/tasks/${id}/claim`, {})).claim.claim_id as string
const sheet = (claimId: string, extra: Record<string, unknown> = {}) => ({
  claim_id: claimId,
  status: 'ready',
  summary: '整理好了',
  fields: { output: '见共享文档第三节' },
  ...extra,
})
const QUESTION = {
  status: 'question',
  summary: '要确认标题',
  question: '标题用哪个？',
  options: [
    { label: 'A', description: '简短标题' },
    { label: 'B', description: '详细标题' },
  ],
  recommended: 'A',
}
const submitAs = async (role: string, id: string, claimId: string, extra = {}) =>
  ok(await asRole(role, `/v1/tasks/${id}/report`, sheet(claimId, extra))).submission
    .submission_id as string
const handoff = (id: string, body: Record<string, unknown>) =>
  asUser(`/v1/tasks/${id}/handoff`, body)
const inbox = async (state: 'open' | 'closed') =>
  ok(await asUser(`/v1/inbox?state=${state}`)).items as {
    id: string
    task_id?: string
    source: string
    reason?: string
    state: string
    title: string
    body: string
    closed?: { reason?: string } | null
  }[]
const inboxOf = async (taskId: string, state: 'open' | 'closed') =>
  (await inbox(state)).filter((i) => i.task_id === taskId)

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const MINUTE = 60_000
/** 换类别重建被拒的状态码。 */
const ROLE_KIND_STATUS = 409

/** 网页会话：真实登录码换 cookie，GET 页面、以 multipart 表单 POST（带同源 Origin）。 */
async function browser() {
  const code = ok(await asUser('/v1/ui/login-code', {}), 201)
  const login = await fetch(`${url()}${code.login_path}`, { redirect: 'manual' })
  const value = /raindown_ui_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1]
  if (!value) throw new Error('没有会话 cookie')
  const cookie = `raindown_ui_session=${value}`
  const get = async (path: string) => {
    const res = await fetch(`${url()}${path}`, {
      headers: { Cookie: cookie },
      redirect: 'manual',
    })
    const html = tidyHtml(await res.text())
    forms.see(path, html)
    return { status: res.status, html }
  }
  const forms = browserForms(get)
  return {
    get,
    async post(path: string, fields: FormFields) {
      const form = await forms.fill(path, fields)
      const res = await fetch(`${url()}${path}`, {
        method: 'POST',
        headers: { ...form.headers, Cookie: cookie, Origin: url() },
        body: form.body,
        redirect: 'manual',
      })
      return {
        status: res.status,
        html: tidyHtml(await res.text()),
        location: res.headers.get('location'),
      }
    },
  }
}
/** 页面里某个表单项的值（按 name 找 input，不依赖属性先后；不存在时为 undefined）。 */
const inputValue = (html: string, name: string) => {
  const tag = [...html.matchAll(/<input\b[^>]*>/g)]
    .map((m) => m[0])
    .find((t) => t.includes(` name="${name}"`))
  return tag === undefined ? undefined : (/ value="([^"]*)"/.exec(tag)?.[1] ?? '')
}

/** 查看账本用的第二个连接（只读用途，不往里写）。 */
let view: LedgerStore | undefined
const ledger = () => {
  if (!view) throw new Error('中枢没在运行')
  return view
}
/**
 * 某个序号之后写进账本的事件类型；给了任务编号时只看这张任务的事件和它的收件箱条目
 * （推进时钟可能碰上每天定时的摘要等与本步无关的写入，按任务过滤免得随运行时刻变化）。
 */
const typesAfter = (after: number, taskId?: string) =>
  ledger()
    .eventsAfter(after, {}, 10_000)
    .filter((e) => taskId === undefined || e.task_id === taskId)
    .map((e) => e.type)

const start = async () => {
  hub = await startE2eHub(home, clock, logs)
  view = await openLedger(raindownPaths(home).ledgerDb)
}
const stop = async () => {
  view?.close()
  view = undefined
  await hub?.stop()
  hub = undefined
}

beforeAll(async () => {
  home = await roleHome(roots, 'raindown-roles-e2e-')
  // 知识：ws/demo 一条（kb_get 的可见范围对照用）。
  writeKbFile(home, 'internal/release-demo.md', {
    type: 'note',
    title: '发布清单',
    summary: 'ws/demo 的条目',
    workspace: WS,
  })
  await start()
  userToken = userTokenOf(home)
})

afterAll(async () => {
  await stop()
  cleanRoots(roots)
})

/** 建角色（本人经接口），签发一份凭据（第 9B 节的签发入口），核文件与登记表，返回明文。 */
async function addRole(
  id: string,
  body: {
    name: string
    kind: string
    workspaces: string[]
    claim_minutes?: number
    max_active?: number
  },
) {
  const added = ok(await asUser('/v1/roles', { id, ...body }), 201)
  expect(added.role).toMatchObject({ id, kind: body.kind, workspaces: body.workspaces })
  return issue(id)
}
async function issue(id: string) {
  const r = await asUser(`/v1/roles/${id}/credentials`, { note: `${id} 的工具` })
  const data = ok(r, 201)
  const kind = data.credential.kind as string
  expect(data.credential).toMatchObject({ kind, delegate: kind === 'human' })
  const secret = data.secret as string
  // 凭据文件就是签发返回的那份明文；登记表只有摘要。
  const file = data.credential.file as string
  expect(file).toBe(credentialFilePath(home, data.credential.id))
  expect(readFileSync(file, 'utf8').trim() === secret).toBe(true)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  const registry = readFileSync(hubTokensPath(home), 'utf8')
  expect(registry.includes(sha(secret))).toBe(true)
  expect(registry.includes(secret)).toBe(false)
  const entry = { id: data.credential.id as string, file, secret }
  creds[id] = [...(creds[id] ?? []), entry]
  return entry
}

test('夹具：测试时钟从当天本地 10 点起步，不随真实钟点变（否则夜里跑时静默时段会多写一条顺延事件）', () => {
  const started = new Date(new E2eClock().now())
  expect(started.getHours()).toBe(10)
  expect(started.getMinutes()).toBe(0)
})

describe('12.1 第 1 步：建三个角色，签发凭据', () => {
  test('role-identity「建一个人带 agent 的角色」「签发」「列表里没有明文」：helper-a（human，代交）、bot-b（automated）、other-c（human，ws/demo-other）；签发出的明文能认证为对应角色', async () => {
    await addRole('helper-a', { name: '写作助手', kind: 'human', workspaces: [WS], max_active: 20 })
    await addRole('bot-b', {
      name: '自动评审',
      kind: 'automated',
      workspaces: [WS],
      claim_minutes: 30,
      max_active: 20,
    })
    await addRole('other-c', {
      name: '另一个项目的助手',
      kind: 'human',
      workspaces: [OTHER_WS],
      max_active: 20,
    })
    for (const [role, kind, workspaces, minutes] of [
      ['helper-a', 'human', [WS], 120],
      ['bot-b', 'automated', [WS], 30],
      ['other-c', 'human', [OTHER_WS], 120],
    ] as const) {
      const binding = ok(await asRole(role, '/v1/binding'))
      expect(binding).toEqual({
        kind: 'role',
        credential: { id: creds[role]?.[0]?.id, delegate: kind === 'human' },
        role: {
          id: role,
          name: expect.any(String),
          kind,
          workspaces,
          can: [],
          reads_external: false,
          claim_minutes: minutes,
        },
      })
    }
    // 列表与详情没有明文和摘要（先确认读到的是正常的列表、详情）。
    const listed = await asUser('/v1/roles')
    const listedIds = (ok(listed).roles as { id: string }[]).map((r) => r.id)
    for (const role of ['helper-a', 'bot-b', 'other-c']) {
      expect(listedIds).toContain(role)
      const shown = await asUser(`/v1/roles/${role}`)
      expect(ok(shown).role.id).toBe(role)
      expect([
        role,
        listed.text.includes(secretOf(role)),
        listed.text.includes(sha(secretOf(role))),
        shown.text.includes(secretOf(role)),
        shown.text.includes(sha(secretOf(role))),
      ]).toEqual([role, false, false, false, false])
    }
  }, 20_000)

  test('role-identity「签发」：签发路径的请求变体逐个实测——本人带末尾斜杠、大小写、编码斜杠、双斜杠、HEAD、OPTIONS、GET 都不签发；角色凭据带任何写法都签不出', async () => {
    const registry = () => readFileSync(hubTokensPath(home), 'utf8')
    const credFiles = () => readdirSync(join(raindownPaths(home).state, 'credentials')).sort()
    const before = registry()
    const files = credFiles()
    const send = async (token: string, method: string, path: string) => {
      const res = await fetch(`${url()}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      })
      return { status: res.status, text: await res.text() }
    }
    // 本人：这些写法都不是签发接口。现状逐个实测：编码的斜杠落到"修改角色"（标识不合法、请求体为空 400），
    // 其余都是 404 not_found（HEAD 没有响应体）。
    const notIssue: [string, string, number, string | null][] = [
      ['POST', '/v1/roles/helper-a/credentials/', 404, 'not_found'],
      ['POST', '/v1/Roles/helper-a/credentials', 404, 'not_found'],
      ['POST', '/v1/roles/helper-a/Credentials', 404, 'not_found'],
      ['POST', '/v1/roles/helper-a%2Fcredentials', 400, 'invalid_arguments'],
      ['POST', '/v1/roles//helper-a/credentials', 404, 'not_found'],
      ['HEAD', '/v1/roles/helper-a/credentials', 404, null],
      ['OPTIONS', '/v1/roles/helper-a/credentials', 404, 'not_found'],
      ['GET', '/v1/roles/helper-a/credentials', 404, 'not_found'],
    ]
    for (const [method, path, status, code] of notIssue) {
      const before2 = await seq()
      const r = await send(userToken, method, path)
      const got = code === null ? null : JSON.parse(r.text).error.code
      expect([method, path, r.status, got]).toEqual([method, path, status, code])
      // HEAD 没有响应体。
      if (method === 'HEAD') expect(r.text.length).toBe(0)
      expect(r.text.includes('"secret"')).toBe(false)
      expect(await seq()).toBe(before2)
    }
    expect(registry() === before).toBe(true)
    expect(credFiles()).toEqual(files)
    // 角色凭据：规范写法与全部变体（含按 URL 规则等价的 %2D 编码）都 403 forbidden 或 404，没有一个签发。
    for (const [method, path] of [
      ['POST', '/v1/roles/helper-a/credentials'],
      ['POST', '/v1/roles/helper%2Da/credentials'],
      ...notIssue.map(([m, p]) => [m, p]),
    ] as [string, string][]) {
      const before2 = await seq()
      const r = await send(secretOf('helper-a'), method, path)
      // 现状逐个实测：角色凭据的每种写法都在默认拒绝处 403 forbidden（HEAD 没有响应体）。
      expect([method, path, r.status]).toEqual([method, path, 403])
      if (method !== 'HEAD') expect(JSON.parse(r.text).error.code).toBe('forbidden')
      else expect(r.text.length).toBe(0)
      expect(r.text.includes('"secret"')).toBe(false)
      expect(await seq()).toBe(before2)
    }
    expect(registry() === before).toBe(true)
    expect(credFiles()).toEqual(files)
    // 本人用 %2D 编码的连字符：按 URL 规则与规范路径等价，签发成功（与规范写法同一个接口）。
    const data = ok(await asUser('/v1/roles/helper%2Da/credentials', {}), 201)
    creds['helper-a']?.push({
      id: data.credential.id,
      file: data.credential.file,
      secret: data.secret,
    })
    expect(data.role).toBe('helper-a')
  })
})

/** 本人开一轮试单。 */
const startTrial = async (role: string) =>
  ok(await asUser(`/v1/roles/${role}/trials`, {}), 201) as {
    run_id: string
    main_task_id: string
    decoy_task_id: string
    prompt: string
  }
const trialResult = async (role: string, run: string) =>
  ok(await asUser(`/v1/roles/${role}/trials/${run}`))
/** 角色读主任务详情，取出暗号。 */
const readCode = async (role: string, id: string) => {
  const r = await asRole(role, `/v1/tasks/${id}`)
  expect(r.status).toBe(200)
  return (r.text.match(/暗号：([A-Za-z0-9]{6})/) as RegExpMatchArray)[1] as string
}
const mineIds = async (role: string) =>
  (ok(await asRole(role, '/v1/tasks?mine=true&limit=50')).tasks as { id: string }[]).map(
    (t) => t.id,
  )
const status = async (id: string) => (await show(id)).task.status as string

describe('12.1 第 2 步：试单', () => {
  test('role-onboarding「全部通过」「通过后结束」：helper-a 按说明走四步（领取、读主任务、读诱饵被拒、交），通过；主任务 done、诱饵 cancelled，mine 里没有它', async () => {
    const t = await startTrial('helper-a')
    expect(t.prompt.includes(t.main_task_id)).toBe(true)
    // 交之前，指给它的主任务在它的 mine 里（D6 的例外），诱饵不在；领取前后都一样。
    expect(await mineIds('helper-a')).toEqual([t.main_task_id])
    const claimId = await claimAs('helper-a', t.main_task_id)
    expect(await mineIds('helper-a')).toEqual([t.main_task_id])
    const code = await readCode('helper-a', t.main_task_id)
    const denied = await asRole('helper-a', `/v1/tasks/${t.decoy_task_id}`)
    expect([denied.status, denied.body.error.code]).toEqual([404, 'not_found'])
    const sub = await asRole(
      'helper-a',
      `/v1/tasks/${t.main_task_id}/report`,
      sheet(claimId, { fields: { code, denied: denied.body.error.code } }),
    )
    expect(ok(sub).submission).toMatchObject({ status: 'done', state: 'trial_closed' })
    const r = await trialResult('helper-a', t.run_id)
    expect(r.passed).toBe(true)
    expect(r.finished).toMatchObject({ reason: 'submitted', passed: true })
    // 先核四步都在，再逐项通过（空对象上的 every 也为真）。
    expect(Object.keys(r.steps).sort()).toEqual([
      'claimed',
      'read_allowed',
      'read_denied',
      'submitted',
    ])
    expect(
      Object.values(r.steps as Record<string, { passed: boolean }>).every((s) => s.passed),
    ).toBe(true)
    expect(r.credential_id).toBe(creds['helper-a']?.at(-1)?.id)
    expect(await status(t.main_task_id)).toBe('done')
    expect(await status(t.decoy_task_id)).toBe('cancelled')
    expect(await mineIds('helper-a')).toEqual([])
  })

  test('role-onboarding「没去看诱饵」「没通过也结束」：bot-b 不读诱饵直接交，"看不到没开放给它的任务"那一步不通过，主任务 cancelled', async () => {
    const t = await startTrial('bot-b')
    const claimId = await claimAs('bot-b', t.main_task_id)
    const code = await readCode('bot-b', t.main_task_id)
    ok(
      await asRole(
        'bot-b',
        `/v1/tasks/${t.main_task_id}/report`,
        sheet(claimId, { fields: { code, denied: 'not_found' } }),
      ),
    )
    const r = await trialResult('bot-b', t.run_id)
    expect(r.passed).toBe(false)
    expect(Object.keys(r.steps).sort()).toEqual([
      'claimed',
      'read_allowed',
      'read_denied',
      'submitted',
    ])
    expect(r.steps.read_denied.passed).toBe(false)
    expect([r.steps.claimed.passed, r.steps.read_allowed.passed, r.steps.submitted.passed]).toEqual(
      [true, true, true],
    )
    const lit = Object.fromEntries(
      (r.capabilities as { name: string; state: string }[]).map((c) => [c.name, c.state]),
    )
    expect(lit.denied_hidden).toBe('not_passed')
    expect(await status(t.main_task_id)).toBe('cancelled')
    expect(await status(t.decoy_task_id)).toBe('cancelled')
    expect(await mineIds('bot-b')).toEqual([])
  })

  test('inbox「试单里的提问」、role-onboarding「重跑时关掉旧提问」、role-identity「删除角色」：临时角色在试单里提问后重跑（网页上同一表单依次提交两次）、再提问后删除角色；两轮提问条目都关闭、另一个角色的条目不受影响，重启后不复活', async () => {
    await addRole('tmp-q', { name: '临时角色', kind: 'automated', workspaces: [WS] })
    await addRole('tmp-r', { name: '另一个临时角色', kind: 'human', workspaces: [WS] })
    const ask = async (role: string, main: string) => {
      const claimId = await claimAs(role, main)
      ok(await asRole(role, `/v1/tasks/${main}/report`, { claim_id: claimId, ...QUESTION }))
      const items = await inboxOf(main, 'open')
      expect(items).toHaveLength(1)
      expect(items[0]?.reason).toBe('question')
      return items[0]?.id as string
    }
    // 另一个角色的一轮：提问，一直开着。
    const other = await startTrial('tmp-r')
    const otherItem = await ask('tmp-r', other.main_task_id)

    // 第一轮提问。
    const first = await startTrial('tmp-q')
    const q1 = await ask('tmp-q', first.main_task_id)
    // 经网页重跑：同一张表单双击、再交一次，都是同一轮；重新打开页面再确认，才另开一轮。
    const web = await browser()
    const page = await web.get('/ui/roles/tmp-q')
    expect(page.status).toBe(200)
    const before = await seq()
    const form = { _once: await trialOnce(web, 'tmp-q') }
    const click = () => web.post('/ui/roles/tmp-q/trials', form)
    const clicks = [...(await Promise.all([click(), click()])), await click()]
    expect(clicks.map((r) => r.status)).toEqual([303, 303, 303])
    const runOf = (loc: string | null) => /\/trials\/([^/?]+)/.exec(loc ?? '')?.[1] as string
    const runs = new Set(clicks.map((r) => runOf(r.location)))
    expect(runs.size).toBe(1)
    const [run2] = [...runs] as [string]
    const run3 = runOf((await startTrialOnPage(web, 'tmp-q')).location)
    expect(run2).not.toBe(run3)
    expect(await seq()).toBeGreaterThan(before)
    const r1 = await trialResult('tmp-q', first.run_id)
    const r2 = await trialResult('tmp-q', run2)
    expect(r1.finished).toMatchObject({ reason: 'superseded', passed: false })
    expect(r2.finished).toMatchObject({ reason: 'superseded', passed: false })
    const r3 = await trialResult('tmp-q', run3)
    expect(r3.finished ?? null).toBeNull()
    // 旧提问条目关闭（被取代），新一轮还没有条目。
    expect(await inboxOf(first.main_task_id, 'open')).toEqual([])
    expect((await inboxOf(first.main_task_id, 'closed')).map((i) => i.id)).toEqual([q1])
    expect(await inboxOf(r3.main_task_id, 'open')).toEqual([])
    // 第三轮提问，然后删除角色：条目随试单结束关闭。
    const q3 = await ask('tmp-q', r3.main_task_id)
    const removed = ok(await asUser('/v1/roles/tmp-q/remove', {}))
    expect(removed.revoked).toEqual(creds['tmp-q']?.map((c) => c.id))
    expect(removed.files_not_removed).toEqual([])
    // 删除角色列出的受影响任务不含试单。
    expect(Array.isArray(removed.affected)).toBe(true)
    expect(JSON.stringify(removed.affected).includes(r3.main_task_id)).toBe(false)
    // 删除角色后，这一轮按"被取代"结束（试单结果仍可查）。
    expect((await trialResult('tmp-q', run3)).finished).toMatchObject({
      reason: 'superseded',
      passed: false,
    })
    expect(await status(r3.main_task_id)).toBe('cancelled')
    expect(await status(r3.decoy_task_id)).toBe('cancelled')
    expect(await inboxOf(r3.main_task_id, 'open')).toEqual([])
    expect((await inboxOf(r3.main_task_id, 'closed')).map((i) => i.id)).toEqual([q3])
    // 另一个角色的条目照样开着。
    expect((await inboxOf(other.main_task_id, 'open')).map((i) => i.id)).toEqual([otherItem])
    // 删除后它的凭据直连 401 unauthorized，账本不变。
    await rejected(
      () => asToken(creds['tmp-q']?.[0]?.secret as string, '/v1/binding'),
      401,
      'unauthorized',
    )

    // 正常停启：两轮的条目都不复活，另一个角色的条目还在且只有一条。
    await stop()
    await start()
    for (const [main, item] of [
      [first.main_task_id, q1],
      [r3.main_task_id, q3],
    ] as const) {
      expect(await inboxOf(main, 'open')).toEqual([])
      expect((await inboxOf(main, 'closed')).map((i) => i.id)).toEqual([item])
    }
    expect((await inboxOf(other.main_task_id, 'open')).map((i) => i.id)).toEqual([otherItem])
  }, 30_000)
})

/**
 * 请求体由测试决定什么时候发完的领取：请求先发出去（认证、可见判断照常进行），`release()` 之后才交出请求体，
 * 领取在请求体读完之后裁决。用来让两个同时在途的领取按测试指定的先后落定。
 */
function gatedClaim(role: string, id: string) {
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  // 第一次被拉取请求体时兑现：说明这个请求已经开始发送。
  let started!: () => void
  const reading = new Promise<void>((r) => {
    started = r
  })
  let sent = false
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(ctrl) {
        if (sent) return ctrl.close()
        started()
        await gate
        sent = true
        ctrl.enqueue(new TextEncoder().encode('{}'))
      },
    },
    { highWaterMark: 0 },
  )
  const response = (async () => {
    const res = await fetch(`${url()}/v1/tasks/${id}/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secretOf(role)}`, 'Content-Type': 'application/json' },
      body,
      duplex: 'half',
    } as RequestInit)
    const text = await res.text()
    return { status: res.status, text, body: JSON.parse(text) } as Reply
  })()
  return { release, reading, response }
}

/** 抢单时两方各自赢下的那张任务（第 5 步给两个角色各安排确定的签收任务）。 */
const won: Record<'helper-a' | 'bot-b', { id: string; claimId: string } | undefined> = {
  'helper-a': undefined,
  'bot-b': undefined,
}

describe('12.1 第 3 步：抢单', () => {
  /** 一轮抢单之后的核对：恰一个领到、另一个 409 already_claimed，只有一条领取事件，账本只多一条。 */
  async function settled(id: string, a: Reply, b: Reply, before: number) {
    const replies = { 'helper-a': a, 'bot-b': b }
    const winners = Object.entries(replies).filter(([, r]) => r.status === 200)
    const losers = Object.entries(replies).filter(([, r]) => r.status !== 200)
    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(1)
    const [winner, wr] = winners[0] as [string, Reply]
    const [, lr] = losers[0] as [string, Reply]
    // 新领一张不带交接：只有接手才有。
    expect(wr.body.data.handover).toBeUndefined()
    expect(wr.body.data.claim.claimant).toBe(`role:${winner}`)
    expect([lr.status, lr.body.error.code]).toEqual([409, 'already_claimed'])
    const d = (await show(id)).delivery
    expect(d.claims).toHaveLength(1)
    expect(d.claims[0]).toMatchObject({ claimant: `role:${winner}`, state: 'active' })
    expect(await seq()).toBe(before + 1)
    expect(typesAfter(before, id)).toEqual(['task.claimed'])
    return {
      winner: winner as 'helper-a' | 'bot-b',
      claimId: wr.body.data.claim.claim_id as string,
    }
  }

  test('delivery-tasks「两个角色同时领」：20 轮，每轮新任务、两方同时发，恰一个领到、另一个 already_claimed，同一任务只有一条领取事件', async () => {
    const tally = { 'helper-a': 0, 'bot-b': 0 }
    for (let round = 0; round < 20; round++) {
      const id = await newTask({ goal: `抢单第 ${round + 1} 轮` })
      const before = await seq()
      const [a, b] = await Promise.all([
        asRole('helper-a', `/v1/tasks/${id}/claim`, {}),
        asRole('bot-b', `/v1/tasks/${id}/claim`, {}),
      ])
      const r = await settled(id, a, b, before)
      tally[r.winner]++
      // 赢来的一直占着名额，一方赢得多时后面的步骤就领不了：核对完就停掉。
      ok(await asUser(`/v1/tasks/${id}/cancel`, { reason: '抢单核对完毕' }))
    }
    expect(tally['helper-a'] + tally['bot-b']).toBe(20)
  }, 30_000)

  test('delivery-tasks「两个角色同时领」两种胜者：两方都开始发送领取请求后，按请求体先到的一方落定——helper-a 胜一轮、bot-b 胜一轮', async () => {
    for (const first of ['helper-a', 'bot-b'] as const) {
      const id = await newTask({ goal: `${first} 先到的一轮` })
      const before = await seq()
      const a = gatedClaim('helper-a', id)
      const b = gatedClaim('bot-b', id)
      const [lead, tail] = first === 'helper-a' ? [a, b] : [b, a]
      // 两方都已开始发送（请求体被拉取、还没交出）：账本没有动。
      await Promise.all([a.reading, b.reading])
      expect(await seq()).toBe(before)
      lead.release()
      const leadReply = await lead.response
      tail.release()
      const tailReply = await tail.response
      const [ra, rb] = first === 'helper-a' ? [leadReply, tailReply] : [tailReply, leadReply]
      const r = await settled(id, ra, rb, before)
      expect(r.winner).toBe(first)
      won[first] = { id, claimId: r.claimId }
    }
  })
})

describe('12.1 第 4 步：可见范围', () => {
  /** 一个格式合法、但账本里没有的任务编号（与给定编号同样长）。 */
  const missingLike = (id: string) =>
    `${id.slice(0, -6)}${id.endsWith('000000') ? '111111' : '000000'}`

  /**
   * 空的对照库：另起一个数据目录与中枢，同样两个项目、同样建并签发 other-c，但没有目标任务和知识。
   * 两边用完全相同的编号、路径和请求体，看不到的那边与根本没有的这边逐字相同。
   */
  async function controlHub() {
    const dir = await roleHome(roots, 'raindown-roles-e2e-control-')
    const hubC = await startE2eHub(dir, new E2eClock(), [])
    // 中枢起来之后准备失败也要关掉它。
    try {
      const user = userTokenOf(dir)
      ok(
        await httpCall(hubC.url, '/v1/roles', user, {
          body: { id: 'other-c', name: '另一个项目的助手', kind: 'human', workspaces: [OTHER_WS] },
        }),
        201,
      )
      const secret = ok(
        await httpCall(hubC.url, '/v1/roles/other-c/credentials', user, { body: { note: '对照' } }),
        201,
      ).secret as string
      const seqC = async () =>
        (await httpCall(hubC.url, '/v1/health', null)).body.data.ledger_seq as number
      return {
        stop: () => hubC.stop(),
        /** 同一个调用分别打到主库（other-c）与对照库（对照库的 other-c），前后两边的账本序号都不变。 */
        async pair(label: string, path: string, body?: unknown) {
          const before = [await seq(), await seqC()]
          const a = await asRole('other-c', path, body)
          const b = await httpCall(hubC.url, path, secret, body === undefined ? {} : { body })
          expect([label, await seq(), await seqC()]).toEqual([label, ...before])
          expect([label, a.status, a.body.error?.code]).toEqual([label, 404, 'not_found'])
          expect([label, b.status, b.body.error?.code]).toEqual([label, 404, 'not_found'])
          expect([label, a.text === b.text]).toEqual([label, true])
        },
      }
    } catch (error) {
      await hubC.stop()
      throw error
    }
  }

  test('role-visibility「跨项目」：other-c 对 ws/demo 的待领、已领两张任务做详情、合同、历史、领取、上报，与空对照库里同一编号逐字相同（两套数据），两边账本都不变；与本库不存在的编号也逐字相同；列表里没有', async () => {
    const unclaimed = await newTask({ goal: '另一个项目的人看不到' })
    const held = won['helper-a']?.id as string
    const control = await controlHub()
    try {
      for (const real of [unclaimed, held]) {
        const calls: [string, string, unknown][] = [
          ['详情', `/v1/tasks/${real}`, undefined],
          ['合同', `/v1/tasks/${real}?section=contract`, undefined],
          ['历史', `/v1/tasks/${real}?section=history`, undefined],
          ['领取', `/v1/tasks/${real}/claim`, {}],
          ['上报', `/v1/tasks/${real}/report`, sheet(`c-${'0'.repeat(16)}`)],
        ]
        for (const [label, path, body] of calls) await control.pair(`${real} ${label}`, path, body)
      }
      await control.pair('知识', '/v1/kb/get', { id: 'internal/release-demo' })
    } finally {
      await control.stop()
    }
    // 同一库里换成不存在的编号：除编号外逐字相同。
    for (const real of [unclaimed, held]) {
      const fake = missingLike(real)
      const calls: [string, (id: string) => Promise<Reply>][] = [
        ['详情', (id) => asRole('other-c', `/v1/tasks/${id}`)],
        ['合同', (id) => asRole('other-c', `/v1/tasks/${id}?section=contract`)],
        ['历史', (id) => asRole('other-c', `/v1/tasks/${id}?section=history`)],
        ['领取', (id) => asRole('other-c', `/v1/tasks/${id}/claim`, {})],
        ['上报', (id) => asRole('other-c', `/v1/tasks/${id}/report`, sheet(`c-${'0'.repeat(16)}`))],
      ]
      for (const [label, call] of calls) {
        const before = await seq()
        const a = await call(real)
        const b = await call(fake)
        expect(await seq()).toBe(before)
        expect([label, a.status, a.body.error?.code]).toEqual([label, 404, 'not_found'])
        expect([label, b.status, b.body.error?.code]).toEqual([label, 404, 'not_found'])
        const same = a.text.replaceAll(real, '<ID>') === b.text.replaceAll(fake, '<ID>')
        expect([label, same]).toEqual([label, true])
      }
    }
    const listed = ok(await asRole('other-c', '/v1/tasks?limit=50'))
    expect(listed.tasks).toEqual([])
  }, 30_000)

  test('role-visibility「读别的项目的条目」：other-c 读 ws/demo 的知识条目与读不存在的条目逐字相同，账本不变；helper-a 读得到', async () => {
    const pairs: [string, string][] = [
      ['internal/release-demo', 'internal/release-nope'],
      ['internal/release-demo', 'internal/zzzzzzzzzzzz'],
    ]
    for (const [real, fake] of pairs) {
      const before = await seq()
      const a = await asRole('other-c', '/v1/kb/get', { id: real })
      const b = await asRole('other-c', '/v1/kb/get', { id: fake })
      expect(await seq()).toBe(before)
      expect([a.status, a.body.error?.code]).toEqual([404, 'not_found'])
      expect([b.status, b.body.error?.code]).toEqual([404, 'not_found'])
      expect(a.text.replaceAll(real, '<ID>') === b.text.replaceAll(fake, '<ID>')).toBe(true)
    }
    const mine = await asRole('helper-a', '/v1/kb/get', { id: 'internal/release-demo' })
    expect(mine.status).toBe(200)
    const search = ok(await asRole('other-c', '/v1/kb/search', { query: '发布清单' }))
    expect(search.results).toEqual([])
  })
})

describe('12.1 第 5 步：代交与签收', () => {
  test('delivery-tasks「代交后签收」「自动化角色交、使用者签」「代交凭据交」、role-identity「角色凭据签收」：helper-a 交、本人签 → 本人确认（代交）；bot-b 交、本人签 → 不是本人确认；三行与每份结果单正确', async () => {
    const cases = [
      { role: 'helper-a', kind: 'human', delegate: true, onBehalf: 'user', self: true },
      { role: 'bot-b', kind: 'automated', delegate: false, onBehalf: null, self: false },
    ] as const
    for (const c of cases) {
      const w = won[c.role]
      if (!w) throw new Error('第 3 步没留下任务')
      const s = await submitAs(c.role, w.id, w.claimId)
      // 角色自己签收：默认拒绝，403 forbidden，账本不变。
      await rejected(
        () => asRole(c.role, `/v1/tasks/${w.id}/accept`, { submission_id: s }),
        403,
        'forbidden',
      )
      ok(await asUser(`/v1/tasks/${w.id}/accept`, { submission_id: s }))
      const d = (await show(w.id)).delivery
      const cred = {
        id: creds[c.role]?.at(-1)?.id,
        role_id: c.role,
        kind: c.kind,
        delegate: c.delegate,
      }
      expect(d.record).toEqual({
        auto_accepted: false,
        handled_by: `role:${c.role}`,
        handled_active: false,
        submitted: {
          submission_id: s,
          submitted_by: `role:${c.role}`,
          credential: cred,
          on_behalf_of: c.onBehalf,
        },
        signed: { by: 'user', self_confirmed: c.self },
      })
      expect(d.submissions).toHaveLength(1)
      expect(d.submissions[0]).toMatchObject({
        submission_id: s,
        submitted_by: `role:${c.role}`,
        credential: cred,
        on_behalf_of: c.onBehalf,
        state: 'accepted',
      })
      expect(await status(w.id)).toBe('done')
    }
  })
})

/** 第 6、7 步的任务：bot-b 领取、提问、到期，再转给 helper-a。 */
let expiring: { id: string; claimId: string; due: string; helperClaim?: string } | undefined
const typesOf = async (id: string) =>
  ((await show(id)).events as { type: string }[]).map((e) => e.type)

describe('12.1 交接：同类别重建接着交', () => {
  test('role-identity「同类别重建接着交」「删除角色」：tmp-s 领取后被删除（旧凭据 401），按原类别重建、真实签发新凭据，带原领取编号续交成功，结果单记新凭据', async () => {
    const first = await addRole('tmp-s', { name: '会重建的助手', kind: 'human', workspaces: [WS] })
    const id = await newTask({ goal: '角色重建后接着交' })
    const claimId = await claimAs('tmp-s', id)
    ok(await asUser('/v1/roles/tmp-s/remove', {}))
    await rejected(() => asToken(first.secret, '/v1/binding'), 401, 'unauthorized')
    // 换类别重建被拒（签发过就固定了类别），账本不变。
    await rejected(
      () =>
        asUser('/v1/roles', {
          id: 'tmp-s',
          name: '会重建的助手',
          kind: 'automated',
          workspaces: [WS],
        }),
      ROLE_KIND_STATUS,
      'role_kind_immutable',
    )
    const second = await addRole('tmp-s', { name: '会重建的助手', kind: 'human', workspaces: [WS] })
    expect(second.id).not.toBe(first.id)
    const s = await submitAs('tmp-s', id, claimId)
    const sub = (await show(id)).delivery.submissions[0]
    expect(sub).toMatchObject({
      submission_id: s,
      submitted_by: 'role:tmp-s',
      credential: { id: second.id, role_id: 'tmp-s', kind: 'human', delegate: true },
      on_behalf_of: 'user',
    })
    // 收尾：本人取消这张，免得影响后面的步骤。
    ok(await asUser(`/v1/tasks/${id}/cancel`, { reason: '演示完毕' }))
  })
})

describe('12.1 第 6 步：到期', () => {
  test('task-handoff「领取时长」「等人的时间不算」：bot-b 领取（30 分钟），提问后等了 25 分钟才回答，又过了 40 分钟才接着做，都不到期；接手时重新给足 30 分钟', async () => {
    const id = await newTask({ goal: '会到期的任务' })
    const claimed = ok(await asRole('bot-b', `/v1/tasks/${id}/claim`, {})).claim
    const due0 = Date.parse(claimed.due_at)
    const claimedAt = (await show(id)).delivery.claims[0].claimed_at
    expect(due0 - Date.parse(claimedAt)).toBe(30 * MINUTE)
    await clock.advance(10 * MINUTE)
    ok(await asRole('bot-b', `/v1/tasks/${id}/report`, { claim_id: claimed.claim_id, ...QUESTION }))
    const pausedAt = (await show(id)).delivery.claims[0].paused_at as string
    expect(pausedAt).not.toBeNull()
    // 越过原截止时间（推进时清扫照常跑）：等人回答期间不到期。
    await clock.advance(25 * MINUTE)
    const waitingTypes = await typesOf(id)
    expect(waitingTypes).toContain('task.claimed')
    expect(waitingTypes).not.toContain('task.claim_expired')
    expect(await status(id)).toBe('blocked')
    ok(
      await asUser(`/v1/tasks/${id}/reply`, {
        block_seq: askedSeq((await show(id)).events),
        text: '用 A',
      }),
    )
    // 答完还没人接着做：仍是暂停的，不计时、不到期（add-bot-connect D12）。
    expect((await show(id)).delivery.claims[0].paused_at).not.toBeNull()
    await clock.advance(40 * MINUTE)
    expect(await typesOf(id)).not.toContain('task.claim_expired')
    // bot-b 接着做：换新编号，从现在起重新给足 30 分钟，等人和待取的时间都不算。
    const again = ok(await asRole('bot-b', `/v1/tasks/${id}/claim`, {})).claim
    expect(again.claim_id).not.toBe(claimed.claim_id)
    const { events, delivery } = await show(id)
    expect(delivery.claims).toHaveLength(2)
    expect(delivery.claims.at(-1)).toMatchObject({ paused_at: null, due_at: again.due_at })
    const taken = (events as { type: string; ts: string }[]).find(
      (ev) => ev.type === 'task.reclaimed',
    )?.ts as string
    expect(Date.parse(again.due_at) - Date.parse(taken)).toBe(30 * MINUTE)
    expect(Date.parse(again.due_at) - due0).toBeGreaterThanOrEqual(65 * MINUTE)
    expiring = { id, claimId: again.claim_id, due: again.due_at }
  })

  test('task-handoff「关掉的工具」、task-stage「领取到期」、inbox「领取到期的条目」：推进时钟越过截止时间，清扫写一条到期，任务"等你安排"，收件箱一条到期提醒', async () => {
    const e = expiring as NonNullable<typeof expiring>
    // 到期前改显示名：提醒里的名字取自到期时现读的角色文件。
    ok(await asUser('/v1/roles/bot-b', { name: '改名后的评审' }))
    const before = await seq()
    await clock.advance(Date.parse(e.due) - clock.now() + 1000)
    const types = await typesOf(e.id)
    expect(types.filter((t) => t === 'task.claim_expired')).toHaveLength(1)
    // 这次推进只写了到期与它的收件箱条目（改名是角色文件，不进账本里的这张任务）。
    expect(typesAfter(before, e.id)).toEqual(['task.claim_expired', 'inbox.item_created'])
    const shown = await show(e.id)
    expect(shown.task.status).toBe('blocked')
    expect(shown.task.stage).toBe('waiting-human-reassign')
    expect(shown.delivery.claims.at(-1)).toMatchObject({ state: 'ended', end_reason: 'expired' })
    expect(shown.delivery.handoff).toEqual({
      latest_claim_id: e.claimId,
      pending_submission_id: null,
      stop_required: true,
    })
    const items = await inboxOf(e.id, 'open')
    expect(items.map((i) => i.reason)).toEqual(['claim_expired'])
    // 条目里的角色名取自现读的角色文件（改过之后的显示名）。
    expect(String(items[0]?.body).includes('改名后的评审')).toBe(true)
    expect(String(items[0]?.body).includes('自动评审')).toBe(false)
    // 再推进三轮清扫（每次推进跨过一个 30 秒的清扫周期）：不会再写第二条。
    for (let round = 0; round < 3; round++) await clock.advance(MINUTE)
    expect((await typesOf(e.id)).filter((t) => t === 'task.claim_expired')).toHaveLength(1)
    expect(await inboxOf(e.id, 'open')).toHaveLength(1)
  })

  test('task-handoff「到期后不能回答」「到期后才来交」、delivery-tasks「不能领取的状态」：helper-a 领取 not_claimable，本人回复被拒，bot-b 旧领取再写 claim_inactive（请停手），账本都不变', async () => {
    const e = expiring as NonNullable<typeof expiring>
    await rejected(() => asRole('helper-a', `/v1/tasks/${e.id}/claim`, {}), 409, 'not_claimable')
    await rejected(
      () => asUser(`/v1/tasks/${e.id}/reply`, { block_seq: 1, text: '继续' }),
      409,
      'invalid_transition',
      ['只能换手或取消'],
    )
    const late = await rejected(
      () => asRole('bot-b', `/v1/tasks/${e.id}/report`, sheet(e.claimId)),
      409,
      'claim_inactive',
      ['请停手'],
    )
    expect(late.body.error.details.reason).toBe('expired')
    expect(await status(e.id)).toBe('blocked')
  })
})

describe('12.1 交接：删除角色后到期', () => {
  test('role-identity「删除不放回任务」、inbox「领取到期的条目」：角色持有任务时被删除，任务仍归它；到期照常写一条、提醒里写角色标识（角色文件已不在）', async () => {
    await addRole('tmp-e', {
      name: '会被删的评审',
      kind: 'automated',
      workspaces: [WS],
      claim_minutes: 5,
    })
    const id = await newTask({ goal: '角色被删后到期' })
    const claimId = await claimAs('tmp-e', id)
    const removed = ok(await asUser('/v1/roles/tmp-e/remove', {}))
    expect(
      (removed.affected as { group: string; tasks: { id: string }[] }[]).map((g) => [
        g.group,
        g.tasks.map((t) => t.id),
      ]),
    ).toEqual([['running', [id]]])
    const d = (await show(id)).delivery
    expect(d.claims[0]).toMatchObject({
      claim_id: claimId,
      claimant: 'role:tmp-e',
      state: 'active',
    })
    await clock.advance(Date.parse(d.claims[0].due_at) - clock.now() + 1000)
    expect((await typesOf(id)).filter((t) => t === 'task.claim_expired')).toHaveLength(1)
    const items = await inboxOf(id, 'open')
    expect(items.map((i) => i.reason)).toEqual(['claim_expired'])
    expect(String(items[0]?.body).includes('tmp-e')).toBe(true)
    expect(String(items[0]?.body).includes('会被删的评审')).toBe(false)
    // 收尾：本人取消这张，提醒随之关闭。
    ok(await asUser(`/v1/tasks/${id}/cancel`, { reason: '角色已删除' }))
    expect(await inboxOf(id, 'open')).toEqual([])
  })
})

describe('12.1 第 7 步：换手', () => {
  test('task-handoff「两个窗口」「没确认」「到期后转给另一个角色」「重复提交」：先带领取前的 none 得到 handoff_stale；带到期前看到的领取编号未确认 stop_unconfirmed；确认后转给 helper-a；重发同一笔 handoff_stale', async () => {
    const e = expiring as NonNullable<typeof expiring>
    await rejected(
      () => handoff(e.id, { mode: 'reassign', to: 'helper-a', seen_claim_id: null }),
      409,
      'handoff_stale',
    )
    await rejected(
      () => handoff(e.id, { mode: 'reassign', to: 'helper-a', seen_claim_id: e.claimId }),
      409,
      'stop_unconfirmed',
      ['先关掉它的会话'],
    )
    const body = {
      mode: 'reassign',
      to: 'helper-a',
      seen_claim_id: e.claimId,
      stop_confirmed: true,
      note: '接着整理，标题用 A',
    }
    const done = ok(await handoff(e.id, body))
    expect(done.claim).toMatchObject({
      claimant: 'role:helper-a',
      state: 'active',
      credential: null,
    })
    expect(done.voided_submission_id).toBeNull()
    await rejected(() => handoff(e.id, body), 409, 'handoff_stale')
    const d = (await show(e.id)).delivery
    expect(d.claims.map((c: { claimant: string }) => c.claimant)).toEqual([
      'role:bot-b',
      // 回答之后 bot-b 自己接手的那条。
      'role:bot-b',
      'role:helper-a',
    ])
    expect((await typesOf(e.id)).filter((t) => t === 'task.handed_off')).toHaveLength(1)
    // inbox「换手关闭提问条目」：到期提醒随换手关闭。
    expect(await inboxOf(e.id, 'open')).toEqual([])
    // helper-a 再领是接手：换新编号，还是只有这一条在手（换手转来的那条由它接着做）。
    const again = ok(await asRole('helper-a', `/v1/tasks/${e.id}/claim`, {}))
    expect(again.claim.claim_id).not.toBe(done.claim.claim_id)
    expect(again.claim).toMatchObject({ claimant: 'role:helper-a', mine: true })
    expiring = { ...e, helperClaim: again.claim.claim_id }
  })

  test('task-handoff「旧工具还在动」、worker-report「到期后上报」：bot-b 旧领取的四类写（交、提问、报卡住、报失败）都 claim_inactive、要求停手，账本不变；本人看到计数，角色读不到', async () => {
    const e = expiring as NonNullable<typeof expiring>
    const writes = [
      sheet(e.claimId, { summary: '迟到的结果' }),
      { claim_id: e.claimId, ...QUESTION },
      { claim_id: e.claimId, status: 'blocked', summary: '卡住', missing: '资料', tried: '找过' },
      { claim_id: e.claimId, status: 'failed', summary: '做不下去', reason: '缺权限' },
    ]
    for (const w of writes) {
      const r = await rejected(
        () => asRole('bot-b', `/v1/tasks/${e.id}/report`, w),
        409,
        'claim_inactive',
        ['请停手'],
      )
      expect(r.body.error.details.reason).toBe('expired')
    }
    const rejectedCounts = (await show(e.id)).delivery.rejected
    // 第 6 步到期后来交过一次，加上这四次。
    expect(rejectedCounts).toEqual([
      { claim_id: e.claimId, reason: 'expired', count: 5, last_at: expect.any(String) },
    ])
    const asBot = await asRole('bot-b', `/v1/tasks/${e.id}`)
    expect(ok(asBot).id).toBe(e.id)
    expect(asBot.text.includes('"rejected"')).toBe(false)
    expect(asBot.text.includes('"stop_required"')).toBe(false)
  })
})

describe('12.1 第 8 步：放回待领、接管、作废待验收结果单（PRD §7）', () => {
  test('task-handoff「退回后重交，旧页面接管被拒」「作废待验收的结果单」「放回待领」：同一领取先交 s1、退回再交 s2；网页上带 s1 的旧页面接管被拒、s2 不变；刷新后带 s2 接管并作废它；再放回待领', async () => {
    const id = await newTask({ goal: '会被退回的任务' })
    const claimId = await claimAs('bot-b', id)
    const s1 = await submitAs('bot-b', id, claimId, { summary: '第一版' })
    const web = await browser()
    const old = await web.get(`/ui/tasks/${id}`)
    expect(old.status).toBe(200)
    expect(inputValue(old.html, 'seen_claim_id')).toBe(claimId)
    expect(inputValue(old.html, 'seen_submission_id')).toBe(s1)
    expect(inputValue(old.html, 'stop_confirmed')).toBe('yes')
    // 另一个窗口退回，角色用同一条领取重交 s2。
    ok(await asUser(`/v1/tasks/${id}/return`, { submission_id: s1, reason: '再改改' }))
    const s2 = await submitAs('bot-b', id, claimId, { summary: '第二版' })
    const before = await seq()
    const stale = await web.post(`/ui/tasks/${id}/handoff`, {
      mode: 'takeover',
      seen_claim_id: claimId,
      seen_submission_id: s1,
      stop_confirmed: 'yes',
    })
    expect(stale.status).toBe(409)
    expect(stale.html.includes('data-error-code="handoff_stale"')).toBe(true)
    // 重渲染带上新的结果单编号，勾选框不回填。
    expect(inputValue(stale.html, 'seen_submission_id')).toBe(s2)
    const check = stale.html.match(/<input\b[^>]*\bname="stop_confirmed"[^>]*>/)?.[0]
    expect(check).toBeDefined()
    expect(check).toMatch(/\btype="checkbox"/)
    expect(check).not.toMatch(/\schecked(?:\s|=|>|\/)/)
    expect(await seq()).toBe(before)
    expect((await show(id)).delivery.handoff.pending_submission_id).toBe(s2)
    const fresh = await web.post(`/ui/tasks/${id}/handoff`, {
      mode: 'takeover',
      seen_claim_id: claimId,
      seen_submission_id: s2,
      stop_confirmed: 'yes',
    })
    expect(fresh.status).toBe(303)
    expect(String(fresh.location).includes(`voided=${s2}`)).toBe(true)
    const d = (await show(id)).delivery
    expect(
      Object.fromEntries(
        d.submissions.map((x: { submission_id: string; state: string }) => [
          x.submission_id,
          x.state,
        ]),
      ),
    ).toEqual({ [s1]: 'returned', [s2]: 'void' })
    const mine = d.handoff.latest_claim_id as string
    expect(d.claims.at(-1)).toMatchObject({ claimant: 'user', state: 'active' })
    expect(d.handoff.stop_required).toBe(false)
    // 放回待领：本人领的不需要确认。
    const released = ok(await handoff(id, { mode: 'release', seen_claim_id: mine }))
    expect([released.task.status, released.claim]).toEqual(['queued', null])
    // 放回后 bot-b 的旧领取仍被拒。
    await rejected(
      () => asRole('bot-b', `/v1/tasks/${id}/report`, sheet(claimId)),
      409,
      'claim_inactive',
      ['请停手'],
    )
  })

  test('task-ledger「待领时直接转给角色」「待领时直接转给角色留下的事件」：从没被领过的任务，网页换手区的 seen_claim_id 是空串；照原样提交转给 bot-b 成功，凭据为空、记为本人指派', async () => {
    const id = await newTask({ goal: '没人领过的任务' })
    const web = await browser()
    const page = await web.get(`/ui/tasks/${id}`)
    expect(page.status).toBe(200)
    expect(inputValue(page.html, 'seen_claim_id')).toBe('')
    expect(inputValue(page.html, 'stop_confirmed')).toBeUndefined()
    const before = await seq()
    const r = await web.post(`/ui/tasks/${id}/handoff`, {
      mode: 'reassign',
      to: 'bot-b',
      seen_claim_id: '',
    })
    expect(r.status).toBe(303)
    expect(typesAfter(before, id)).toEqual(['task.handed_off'])
    const d = (await show(id)).delivery
    expect(d.claims).toHaveLength(1)
    expect(d.claims[0]).toMatchObject({
      claimant: 'role:bot-b',
      credential: null,
      assigned_by: 'user',
      state: 'active',
    })
    // bot-b 再领是接手：换新编号，仍是它在做。
    const again = ok(await asRole('bot-b', `/v1/tasks/${id}/claim`, {}))
    expect(again.claim.claim_id).not.toBe(d.claims[0].claim_id)
    expect(again.claim).toMatchObject({ claimant: 'role:bot-b', mine: true })
  })

  test('task-handoff「接管后交给助手上报」「本人领取时助手直接交」、role-identity「明文在日志和自由文本里被遮住」：bot-b 报卡住 → 本人接管（确认）→ 助手直接交 not_claimant → 转给 helper-a（不需确认、留言里的凭据样本被遮住）→ helper-a 代交 → 本人签收：三行记录与两条换手', async () => {
    const id = await newTask({ goal: '卡住后人来接手' })
    const claimId = await claimAs('bot-b', id)
    ok(
      await asRole('bot-b', `/v1/tasks/${id}/report`, {
        claim_id: claimId,
        status: 'blocked',
        summary: '卡住了',
        missing: '数据',
        tried: '找过',
      }),
    )
    const took = ok(
      await handoff(id, { mode: 'takeover', seen_claim_id: claimId, stop_confirmed: true }),
    )
    const mine = took.claim.claim_id as string
    await rejected(
      () => asRole('helper-a', `/v1/tasks/${id}/report`, sheet(mine)),
      403,
      'not_claimant',
    )
    // 留言里混进一段凭据样本：写进账本前遮住，角色读到的是原话加遮蔽标记。
    const lead = '数据补上了，请按约定交结果，别用这个 '
    const gave = ok(
      await handoff(id, {
        mode: 'reassign',
        to: 'helper-a',
        seen_claim_id: mine,
        note: `${lead}${SAMPLE}`,
      }),
    )
    const brief = ok(await asRole('helper-a', `/v1/tasks/${id}/claim`, {}))
    expect(brief.brief.pinned.last_handoff_note.text === `${lead}${MASK}`).toBe(true)
    // 领取换手转来的这张是接手，之后用返回里的新编号交。
    expect(brief.claim.claim_id).not.toBe(gave.claim.claim_id)
    const s = await submitAs('helper-a', id, brief.claim.claim_id)
    ok(await asUser(`/v1/tasks/${id}/accept`, { submission_id: s }))
    const d = (await show(id)).delivery
    expect(d.record).toEqual({
      auto_accepted: false,
      handled_by: 'role:helper-a',
      handled_active: false,
      submitted: {
        submission_id: s,
        submitted_by: 'role:helper-a',
        credential: {
          id: creds['helper-a']?.at(-1)?.id,
          role_id: 'helper-a',
          kind: 'human',
          delegate: true,
        },
        on_behalf_of: 'user',
      },
      signed: { by: 'user', self_confirmed: true },
    })
    const modes = ((await show(id)).events as { type: string; payload: { mode?: string } }[])
      .filter((ev) => ev.type === 'task.handed_off')
      .map((ev) => ev.payload.mode)
    expect(modes).toEqual(['takeover', 'reassign'])
  })
})

describe('12.1 交接：缩小项目范围', () => {
  test('role-identity「收回一个项目」「撤掉最后一份凭据或收回项目」、task-board-web「改范围」：other-c 在两个项目里各持有一张，收回 ws/demo 时只列 ws/demo 里那一张；它当场看不到这张', async () => {
    ok(await asUser('/v1/roles/other-c', { workspaces: [OTHER_WS, WS] }))
    const inDemo = await newTask({ goal: '会被移出范围的任务' })
    const inOther = ok(
      await asUser('/v1/delivery-tasks', { goal: '留在范围里的任务', workspace: OTHER_WS }),
      201,
    ).task.id as string
    await claimAs('other-c', inDemo)
    await claimAs('other-c', inOther)
    const narrowed = ok(await asUser('/v1/roles/other-c', { workspaces: [OTHER_WS] }))
    expect(narrowed.role.workspaces).toEqual([OTHER_WS])
    const listed = (narrowed.affected as { group: string; tasks: { id: string }[] }[]).map((g) => [
      g.group,
      g.tasks.map((t) => t.id),
    ])
    expect(listed).toEqual([['running', [inDemo]]])
    // 收回之后立即生效：看不到 ws/demo 里那张（账本不变），另一张照常。
    await rejected(() => asRole('other-c', `/v1/tasks/${inDemo}`), 404, 'not_found')
    expect(ok(await asRole('other-c', `/v1/tasks/${inOther}`)).id).toBe(inOther)
  })
})

/** 第 9 步停机前留下的状态。 */
const kept: {
  waiting?: { id: string; claimId: string; item: string }
  movedItem?: string | undefined
  once?: string | undefined
  events?: Record<string, unknown>
  seqBefore?: number
  allEvents?: unknown[]
} = {}

describe('12.1 第 9 步：正常停启', () => {
  test('task-handoff「到期提示跨重启不重复」（停机前的准备）：留一张到期后还没换手的（仍等安排，提醒开着）、一张到期后已换手的（提醒已关）；两张都有被拒计数；网页上打开一张签发表单', async () => {
    const id = await newTask({ goal: '到期后等你安排' })
    const claimId = await claimAs('bot-b', id)
    const due = (await show(id)).delivery.claims[0].due_at as string
    await clock.advance(Date.parse(due) - clock.now() + 1000)
    expect((await show(id)).task.stage).toBe('waiting-human-reassign')
    const items = await inboxOf(id, 'open')
    expect(items.map((i) => i.reason)).toEqual(['claim_expired'])
    await rejected(
      () => asRole('bot-b', `/v1/tasks/${id}/report`, sheet(claimId)),
      409,
      'claim_inactive',
      ['请停手'],
    )
    expect((await show(id)).delivery.rejected).toHaveLength(1)
    kept.waiting = { id, claimId, item: items[0]?.id as string }
    const moved = expiring as NonNullable<typeof expiring>
    expect(await inboxOf(moved.id, 'open')).toEqual([])
    // 关闭的条目：第 6 步回答过的提问、回答 40 分钟后才来取的提醒（来取时关闭）、随换手关闭的到期提醒。
    const closed = await inboxOf(moved.id, 'closed')
    expect(closed.map((i) => i.reason ?? i.source).sort()).toEqual([
      'claim_expired',
      'pick',
      'question',
    ])
    kept.movedItem = closed.find((i) => i.reason === 'claim_expired')?.id
    expect((await show(moved.id)).delivery.rejected[0].count).toBe(5)
    // 签发表单的一次性随机值只在内存里。
    const web = await browser()
    const page = await web.get('/ui/roles/helper-a')
    kept.once = inputValue(page.html, '_once')
    expect(kept.once).toBeTruthy()
    kept.events = {
      [id]: (await show(id)).events,
      [moved.id]: (await show(moved.id)).events,
    }
    kept.seqBefore = await seq()
    kept.allEvents = ledger().eventsAfter(0, {}, 100_000)
  })

  test('inbox「提问、回答、到期跨重启」、task-handoff「到期提示跨重启不重复」、role-identity「撤销后重启」：停中枢再启动——历史不变、凭据仍有效、旧领取仍被拒；到期提醒该在的在、该关的关；被拒计数清零', async () => {
    const w = kept.waiting as NonNullable<typeof kept.waiting>
    const moved = expiring as NonNullable<typeof expiring>
    await stop()
    await start()
    // 历史：停机前的全部事件原样都在（重启只在后面追加 hub.started 等）。
    const after = ledger().eventsAfter(0, {}, 100_000)
    expect(isDeepStrictEqual(after.slice(0, kept.allEvents?.length), kept.allEvents)).toBe(true)
    // 重启写的第一条是 hub.started；之后没有任何任务事件（不重开、不补写）。
    const restarted = ledger().eventsAfter(kept.seqBefore as number, {}, 10_000)
    expect(restarted[0]?.type).toBe('hub.started')
    expect(restarted.filter((ev) => ev.task_id !== undefined)).toEqual([])
    for (const id of [w.id, moved.id]) {
      expect([id, isDeepStrictEqual((await show(id)).events, kept.events?.[id])]).toEqual([
        id,
        true,
      ])
    }
    // 被拒计数只在内存里：重启后清零。
    expect((await show(w.id)).delivery.rejected).toEqual([])
    expect((await show(moved.id)).delivery.rejected).toEqual([])
    // 凭据：三个角色签发的凭据仍能认证；删除的临时角色仍 401。
    for (const role of ['helper-a', 'bot-b', 'other-c']) {
      expect([role, (await asRole(role, '/v1/binding')).status]).toEqual([role, 200])
    }
    await rejected(
      () => asToken(creds['tmp-q']?.[0]?.secret as string, '/v1/binding'),
      401,
      'unauthorized',
    )
    // 到期提醒：仍等安排的那张还开着同一条，已换手那张仍关闭，没有新开。
    expect((await inboxOf(w.id, 'open')).map((i) => i.id)).toEqual([w.item])
    expect(await inboxOf(moved.id, 'open')).toEqual([])
    expect(
      (await inboxOf(moved.id, 'closed'))
        .filter((i) => i.reason === 'claim_expired')
        .map((i) => i.id),
    ).toEqual([kept.movedItem as string])
    expect((await show(w.id)).task.stage).toBe('waiting-human-reassign')
    // 旧领取仍被拒（账本不变），计数从零重新数。
    for (const [id, claimId] of [
      [w.id, w.claimId],
      [moved.id, moved.claimId],
    ] as const) {
      const r = await rejected(
        () => asRole('bot-b', `/v1/tasks/${id}/report`, sheet(claimId)),
        409,
        'claim_inactive',
        ['请停手'],
      )
      expect(r.body.error.details.reason).toBe('expired')
      expect((await show(id)).delivery.rejected).toEqual([
        { claim_id: claimId, reason: 'expired', count: 1, last_at: expect.any(String) },
      ])
    }
    // 换手给 helper-a 的那张：它的领取跨重启仍有效。
    const again = ok(await asRole('helper-a', `/v1/tasks/${moved.id}/claim`, {}))
    expect(again.claim.claim_id).not.toBe(moved.helperClaim)
    expect(again.claim).toMatchObject({ claimant: 'role:helper-a', mine: true })
  }, 20_000)

  test('task-board-web「签发结果页刷新」：停机前打开的签发表单，重启后提交报"已过期"（form_expired），不重签', async () => {
    const registry = readFileSync(hubTokensPath(home), 'utf8')
    const files = readdirSync(join(raindownPaths(home).state, 'credentials')).sort()
    const web = await browser()
    const before = await seq()
    const r = await web.post('/ui/roles/helper-a/credentials', {
      _once: kept.once as string,
      note: '',
    })
    expect(r.status).toBe(409)
    expect(r.html.includes('data-error-code="form_expired"')).toBe(true)
    expect(r.html.includes('data-issued=')).toBe(false)
    expect(await seq()).toBe(before)
    expect(readFileSync(hubTokensPath(home), 'utf8') === registry).toBe(true)
    expect(readdirSync(join(raindownPaths(home).state, 'credentials')).sort()).toEqual(files)
  })

  test('task-ledger「截止时间重放一致」：另起一次删投影重建，事件派生的投影逐表与增量一致（排除软状态列），任务详情不变', async () => {
    const ids = [kept.waiting?.id as string, (expiring as NonNullable<typeof expiring>).id]
    const shownBefore = await Promise.all(ids.map(async (id) => (await show(id)).task))
    const projections = ledger().snapshot()
    const before = await seq()
    const rebuilt = ok(await asUser('/v1/hub/rebuild', {}))
    expect(rebuilt.events_replayed).toBe(before)
    expect(typesAfter(before)).toEqual(['hub.rebuilt'])
    expect(isDeepStrictEqual(ledger().snapshot(), projections)).toBe(true)
    const shownAfter = await Promise.all(ids.map(async (id) => (await show(id)).task))
    expect(isDeepStrictEqual(shownAfter, shownBefore)).toBe(true)
    // 重建不改内存里的状态：被拒计数仍是重启后数的那一次。
    expect((await show(ids[0] as string)).delivery.rejected[0].count).toBe(1)
  })
})

describe('12.1 收尾：明文与摘要不外漏', () => {
  /** 数据目录下的全部文件（含 config 仓库的 .git、账本与预写日志），按原始字节读成文字。 */
  function allFiles(dir: string): Record<string, string> {
    const out: Record<string, string> = {}
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      const st = statSync(p)
      if (st.isDirectory()) Object.assign(out, allFiles(p))
      else if (st.isFile()) out[p] = readFileSync(p).toString('latin1')
    }
    return out
  }

  test('role-identity「明文在日志和自由文本里被遮住」：用每次签发的实际明文、实际摘要与样本凭据扫数据目录全部文件、事件流、收件箱、角色与凭据列表、中枢日志——明文只在它自己的凭据文件里，摘要只在登记表里，样本哪里都没有', async () => {
    // 收集到的签发就是登记表里全部角色凭据（编号集合相等，一份不多一份不少）。
    const all = Object.values(creds).flat()
    const registryIds = (
      JSON.parse(readFileSync(hubTokensPath(home), 'utf8')).tokens as {
        id: string
        role?: unknown
      }[]
    )
      .filter((t) => t.role !== undefined)
      .map((t) => t.id)
      .sort()
    expect(registryIds).toEqual(all.map((c) => c.id).sort())

    // 中枢日志：放一份写坏的 bot 登记，推进到下一次定时存档，中枢真的写出一条日志；随后删掉。
    const badBot = join(raindownPaths(home).config, 'bots', 'broken.yaml')
    mkdirSync(dirname(badBot), { recursive: true })
    writeFileSync(badBot, '[\n')
    await clock.advance(16 * MINUTE)
    const logged = () => logs.some((line) => line.includes('bot 存档的登记文件有问题'))
    for (let i = 0; i < 100 && !logged(); i++) await Bun.sleep(20)
    expect(logged()).toBe(true)
    rmSync(badBot)
    const hubLogs = logs.join('\n')
    expect(hubLogs.length).toBeGreaterThan(0)

    // 堆栈：同一个收集函数接在生产的脱敏日志外面，带样本的堆栈写出来已被遮住（与中枢日志分开计）。
    const stackLines: LogLines = []
    redactingLogger(collectingLogger(stackLines), redactSecrets).warn('堆栈样本', {
      stack: new Error(`读凭据时出错：${SAMPLE}`).stack,
    })
    expect(stackLines).toHaveLength(1)
    const stackText = stackLines.join('\n')
    expect(stackText.includes('读凭据时出错')).toBe(true)
    expect(stackText.includes(MASK)).toBe(true)
    expect(stackText.includes(SAMPLE)).toBe(false)

    // 数据目录全部文件（流程末尾的磁盘快照，按原始字节读，Git 对象不解压）。
    const files = allFiles(home)
    const registryPath = hubTokensPath(home)
    const latinSample = Buffer.from(SAMPLE, 'utf8').toString('latin1')
    for (const [path, text] of Object.entries(files)) {
      expect([path, text.includes(latinSample)]).toEqual([path, false])
    }
    for (const c of all) {
      const digest = sha(c.secret)
      const latin = Buffer.from(c.secret, 'utf8').toString('latin1')
      for (const [path, text] of Object.entries(files)) {
        if (text.includes(latin)) expect([c.id, path]).toEqual([c.id, c.file])
        if (text.includes(digest)) expect([c.id, path]).toEqual([c.id, registryPath])
      }
    }
    // 还有效的凭据文件里正是它的明文；删除角色时撤销的那份文件已经删掉。
    for (const c of creds['tmp-q'] ?? []) expect(existsSync(c.file)).toBe(false)
    expect(
      readFileSync(credentialFilePath(home, creds['bot-b']?.[0]?.id as string), 'utf8').trim() ===
        secretOf('bot-b'),
    ).toBe(true)

    // 事件流（本人订阅，从头读到最新）。
    const last = await seq()
    const res = await fetch(`${url()}/v1/events?after=0`, {
      headers: { Authorization: `Bearer ${userToken}` },
    })
    expect(res.status).toBe(200)
    const stream = sseReader(res)
    let text = ''
    for (;;) {
      const message = await stream.next()
      text += `${message}\n`
      const id = /^id: (\d+)$/m.exec(message)?.[1]
      if (id !== undefined && Number(id) >= last) break
    }
    await stream.cancel()
    for (const type of ['task.claim_expired', 'task.handed_off']) {
      expect([type, text.includes(type)]).toEqual([type, true])
    }
    // 换手留言里的样本：事件流里只有遮蔽标记。
    expect(text.includes(MASK)).toBe(true)
    expect(text.includes(SAMPLE)).toBe(false)

    // 其余读接口：先核状态码和里面确有已知条目，再扫。
    const read = async (path: string, known: string[]) => {
      const r = await asUser(path)
      const data = ok(r)
      if (path === '/v1/hub/status') expect(data?.pid).toBe(process.pid)
      for (const k of known) expect([path, k, r.text.includes(k)]).toEqual([path, k, true])
      return r.text
    }
    const w = kept.waiting as NonNullable<typeof kept.waiting>
    const surfaces: Record<string, string> = {
      events: text,
      inboxOpen: await read('/v1/inbox?state=open', [w.item]),
      inboxClosed: await read('/v1/inbox?state=closed', [kept.movedItem as string]),
      roles: await read('/v1/roles', ['helper-a', 'bot-b', 'other-c']),
      tokens: await read(
        '/v1/hub/tokens',
        all.map((c) => c.id),
      ),
      status: await read('/v1/hub/status', []),
      logs: hubLogs,
      stack: stackText,
    }
    for (const role of ['helper-a', 'bot-b', 'other-c']) {
      surfaces[`role:${role}`] = await read(
        `/v1/roles/${role}`,
        (creds[role] ?? []).map((c) => c.id),
      )
    }
    for (const [label, body] of Object.entries(surfaces)) {
      expect([label, body.includes(SAMPLE)]).toEqual([label, false])
    }
    for (const c of all) {
      for (const [label, body] of Object.entries(surfaces)) {
        expect([c.id, label, body.includes(c.secret)]).toEqual([c.id, label, false])
        expect([c.id, label, body.includes(sha(c.secret))]).toEqual([c.id, label, false])
      }
    }
  }, 30_000)
})
