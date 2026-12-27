import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ok, raindownPaths } from '@raindown/core'
import { parse } from 'yaml'
import { hubTokensPath, type RunningHub, runHub } from '../src/index.ts'
import { callMsg, type RpcDoc, startEntryHub } from './mcp-entry-fixtures.ts'
import {
  boundRecord,
  boundSecret,
  cleanRoots,
  commitPrincipals,
  credId,
  principalPath,
  roleHome,
  roleRecord,
  roleSecret,
  writeCredentialFile,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'
import { startReceiver } from './wake-hub-fixtures.ts'

/**
 * 能不能读外部内容从首次签发起固定（add-observations-and-triage 5.5，D11；role-identity
 * "想把能读外部内容的角色改成普通角色""手改 reads_external""手改后重签""删掉后同名重建"
 * "旧领取续交与旧库升级""能读外部内容的角色加'建任务'""手改出冲突的文件""密钥只给对方地址"）。
 * 全部经真实中枢；doctor 的报告文字另见 core 的 doctor-roles-fixed.test.ts。
 */

const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
let hub: RunningHub | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

interface Reply {
  status: number
  // biome-ignore lint/suspicious/noExplicitAny: 测试里逐层读任意形状的响应
  body: { ok: boolean; data?: any; error?: { code: string; message: string; details?: any } }
}

const AA = 1
const FR = 2

/**
 * 普通角色 aa（签发过凭据 1）、能读外部内容的 fr（签发过凭据 2）、从没签发过的 bb；
 * 登记表里 aa 的记录没有 `reads_external`（与上一版本的数据目录相同）。
 */
async function seeded() {
  const home = await roleHome(roots, 'raindown-reads-external-')
  writePrincipal(home, 'aa', { name: '普通', kind: 'automated', max_active: 20 })
  writePrincipal(home, 'fr', { name: '读外部', kind: 'automated', reads_external: true })
  writePrincipal(home, 'bb', { name: '新角色', kind: 'automated' })
  writeRegistry(home, [
    boundRecord(9, 'codex'),
    roleRecord(AA, 'aa', 'automated'),
    roleRecord(FR, 'fr', 'automated', { reads_external: true }),
  ])
  for (const n of [AA, FR]) writeCredentialFile(home, n)
  commitPrincipals(home)
  return home
}

async function start(home: string) {
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
  })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const url = hub.url
  const call = async (
    path: string,
    o: { actor?: string; token?: string; body?: unknown } = {},
  ): Promise<Reply> => {
    const res = await fetch(`${url}${path}`, {
      method: o.body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${o.token ?? userToken}`,
        ...(o.actor ? { 'X-Raindown-Actor': o.actor } : {}),
        'Content-Type': 'application/json',
      },
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
    })
    return { status: res.status, body: (await res.json()) as Reply['body'] }
  }
  const binding = async (n: number) => (await call('/v1/binding', { token: roleSecret(n) })).status
  return { call, binding }
}

const code = (r: Reply) => [r.status, r.body.error?.code]
const configHead = (home: string) =>
  execFileSync('git', ['-C', raindownPaths(home).config, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim()
const fileOf = (home: string, id: string) => readFileSync(principalPath(home, id), 'utf8')
/** 手改角色文件：在原内容上合并字段。 */
const handEdit = (home: string, id: string, over: Record<string, unknown>) =>
  writePrincipal(home, id, { ...(parse(fileOf(home, id)) as Record<string, unknown>), ...over })

/** 官方入口拒绝写入：`invalid_role`、说明里有给定文字，文件与 `config/` 提交都不变。 */
async function refused(
  home: string,
  id: string | null,
  run: () => Promise<Reply>,
  text: string,
): Promise<void> {
  const before = id === null ? null : fileOf(home, id)
  const head = configHead(home)
  const r = await run()
  expect(code(r)).toEqual([422, 'invalid_role'])
  const said = JSON.stringify(r.body.error)
  if (!said.includes(text)) throw new Error(`说明里没有：${text}；实际是 ${r.body.error?.code}`)
  if (id !== null) expect(fileOf(home, id) === before).toBe(true)
  expect(configHead(home)).toBe(head)
}

describe('建角色时定下，之后不能改（D11）', () => {
  test('新建能读外部内容的角色写进文件；想把它改成普通角色：invalid_role，文件与提交不变；同值照常', async () => {
    const home = await seeded()
    const { call } = await start(home)
    const head = configHead(home)
    const added = await call('/v1/roles', {
      body: {
        id: 'feed-reader',
        name: '读源',
        kind: 'automated',
        workspaces: ['ws/demo'],
        reads_external: true,
      },
    })
    expect(added.status).toBe(201)
    expect(added.body.data.role.reads_external).toBe(true)
    expect(
      (parse(fileOf(home, 'feed-reader')) as { reads_external?: boolean }).reads_external,
    ).toBe(true)
    expect(configHead(home) !== head).toBe(true)
    await refused(
      home,
      'feed-reader',
      () => call('/v1/roles/feed-reader', { body: { reads_external: false } }),
      '能不能读外部内容在建角色时定下，之后不能改；要换就新建一个角色',
    )
    // 普通角色改成能读外部内容同样被拒。
    await refused(
      home,
      'aa',
      () => call('/v1/roles/aa', { body: { reads_external: true } }),
      '要换就新建一个角色',
    )
    // 给出与现在相同的值不算修改。
    const same = await call('/v1/roles/feed-reader', {
      body: { reads_external: true, name: '读源 2' },
    })
    expect(same.status).toBe(200)
  })

  test('能读外部内容的角色加"建任务"：invalid_role，说明冲突与改法，文件与提交不变', async () => {
    const home = await seeded()
    const { call } = await start(home)
    await refused(
      home,
      'fr',
      () => call('/v1/roles/fr', { body: { can: ['task_create'] } }),
      '能读外部内容的角色不能开“建任务”',
    )
    // 新建时同时给两项也一样被拒，不留文件。
    await refused(
      home,
      null,
      () =>
        call('/v1/roles', {
          body: {
            id: 'fr2',
            name: '读源',
            kind: 'automated',
            workspaces: ['ws/demo'],
            reads_external: true,
            can: ['task_create'],
          },
        }),
      '能读外部内容的角色不能开“建任务”',
    )
    expect((await call('/v1/roles/fr2')).status).toBe(404)
  })
})

describe('手改文件（D11）', () => {
  test('手改出冲突的文件：fr 的凭据每次调用 403 role_unavailable；改回后恢复', async () => {
    const home = await seeded()
    const { binding } = await start(home)
    expect(await binding(FR)).toBe(200)
    const original = fileOf(home, 'fr')
    handEdit(home, 'fr', { can: ['task_create'] })
    expect([await binding(FR), await binding(FR)]).toEqual([403, 403])
    writeFileSync(principalPath(home, 'fr'), original)
    expect(await binding(FR)).toBe(200)
  })

  test('手改 reads_external：aa 已签发的凭据每次调用 403 role_unavailable；中枢状态给本人报出文件与字段，别的身份看不到', async () => {
    const home = await seeded()
    const { call, binding } = await start(home)
    expect(await binding(AA)).toBe(200)
    const before = await call('/v1/hub/status')
    expect(before.body.data.role_conflicts).toEqual([])
    handEdit(home, 'aa', { reads_external: true })
    const r = await call('/v1/binding', { token: roleSecret(AA) })
    expect(code(r)).toEqual([403, 'role_unavailable'])
    expect(await binding(AA)).toBe(403)
    const status = await call('/v1/hub/status')
    expect(status.body.data.role_conflicts).toEqual([
      { role: 'aa', file: 'config/principals/aa.yaml', field: 'reads_external' },
    ])
    for (const opts of [{ actor: 'claude' }, { token: boundSecret(9) }]) {
      const other = await call('/v1/hub/status', opts)
      expect([other.status, 'role_conflicts' in other.body.data]).toEqual([200, false])
    }
    // fr 改成普通角色（去掉字段）同样不能用。
    handEdit(home, 'fr', { reads_external: false })
    expect(await binding(FR)).toBe(403)
  })

  test('手改后重签：aa 撤销旧凭据再签发 invalid_role；从没签发过的 bb 手改后签发成功，之后固定为 true', async () => {
    const home = await seeded()
    const { call, binding } = await start(home)
    handEdit(home, 'aa', { reads_external: true })
    expect((await call(`/v1/role-credentials/${credId(AA)}/revoke`, { body: {} })).status).toBe(200)
    const reissue = await call('/v1/roles/aa/credentials', { body: {} })
    expect(code(reissue)).toEqual([422, 'invalid_role'])
    expect(reissue.body.error?.message.includes('要换就新建一个角色')).toBe(true)
    expect(reissue.body.error?.message.includes('凭据未签发')).toBe(true)

    handEdit(home, 'bb', { reads_external: true })
    const issued = await call('/v1/roles/bb/credentials', { body: {} })
    expect(issued.status).toBe(201)
    const records = (
      JSON.parse(readFileSync(hubTokensPath(home), 'utf8')) as {
        tokens: { id: string; role?: { reads_external?: boolean } }[]
      }
    ).tokens
    expect(records.find((t) => t.id === issued.body.data.credential.id)?.role?.reads_external).toBe(
      true,
    )
    const bbSecret = issued.body.data.secret as string
    const bbBinding = async () => (await call('/v1/binding', { token: bbSecret })).status
    expect(await bbBinding()).toBe(200)
    handEdit(home, 'bb', { reads_external: false })
    expect(await bbBinding()).toBe(403)
    // 官方入口也按固定值：改成 false 的文件不能经修改再写回 true 以外的值。
    await refused(
      home,
      'bb',
      () => call('/v1/roles/bb', { body: { name: '新角色 2' } }),
      '要换就新建一个角色',
    )
    expect(await binding(AA)).toBe(401)
  })

  test('删掉后同名重建：签发过凭据的普通角色 aa 删除后，同名新建能读外部内容的角色 invalid_role；按原值重建可以', async () => {
    const home = await seeded()
    const { call } = await start(home)
    expect((await call('/v1/roles/aa/remove', { body: {} })).status).toBe(200)
    const body = { id: 'aa', name: '重建', kind: 'automated', workspaces: ['ws/demo'] }
    await refused(
      home,
      null,
      () => call('/v1/roles', { body: { ...body, reads_external: true } }),
      '要换就新建一个角色',
    )
    expect((await call('/v1/roles/aa')).status).toBe(404)
    expect((await call('/v1/roles', { body })).status).toBe(201)
  })
})

describe('写外部调研必须能读外部内容（P10，add-reviewed-knowledge 7.1）', () => {
  const P10_TEXT = '写外部调研的角色必须能读外部内容'

  test('普通角色开外部调研：修改与新建都 invalid_role，说明写清楚，文件与提交不变；能读外部内容的角色开得了', async () => {
    const home = await seeded()
    const { call } = await start(home)
    await refused(
      home,
      'aa',
      () => call('/v1/roles/aa', { body: { can: ['kb_research'] } }),
      P10_TEXT,
    )
    await refused(
      home,
      null,
      () =>
        call('/v1/roles', {
          body: {
            id: 'rs',
            name: '调研',
            kind: 'automated',
            workspaces: ['ws/demo'],
            can: ['kb_research'],
          },
        }),
      P10_TEXT,
    )
    expect((await call('/v1/roles/rs')).status).toBe(404)
    // 正向对照：能读外部内容的 fr 修改加上它、新建一个能读外部内容的角色带上它都成功。
    const edited = await call('/v1/roles/fr', { body: { can: ['kb_research'] } })
    expect([edited.status, edited.body.data?.role.can]).toEqual([200, ['kb_research']])
    const added = await call('/v1/roles', {
      body: {
        id: 'rs',
        name: '调研',
        kind: 'automated',
        workspaces: ['ws/demo'],
        reads_external: true,
        can: ['kb_research'],
      },
    })
    expect(added.status).toBe(201)
  })

  test('手改绕过：会话绑定、读知识、写外部调研都 403 role_unavailable，签发凭据 invalid_role；改回后恢复', async () => {
    const home = await seeded()
    const { call, binding } = await start(home)
    const original = fileOf(home, 'aa')
    handEdit(home, 'aa', { can: ['kb_research'] })
    const research = {
      workspace: 'ws/demo',
      title: '调研',
      summary: '摘要',
      body: '正文',
      sources: ['https://example.com/p10'],
    }
    const calls = [
      await call('/v1/binding', { token: roleSecret(AA) }),
      await call('/v1/kb/search', { token: roleSecret(AA), body: { query: '调研' } }),
      await call('/v1/kb/research', { token: roleSecret(AA), body: research }),
    ]
    expect(calls.map(code)).toEqual([
      [403, 'role_unavailable'],
      [403, 'role_unavailable'],
      [403, 'role_unavailable'],
    ])
    // 从没签发过的 bb 手改后，签发同样按角色文件不合法拒绝。
    handEdit(home, 'bb', { can: ['kb_research'] })
    const issued = await call('/v1/roles/bb/credentials', { body: {} })
    expect(code(issued)).toEqual([422, 'invalid_role'])
    expect(JSON.stringify(issued.body.error).includes(P10_TEXT)).toBe(true)
    // 正向对照：改回原文件，同一份凭据立即恢复。
    writeFileSync(principalPath(home, 'aa'), original)
    expect(await binding(AA)).toBe(200)
  })
})

describe('旧领取续交与旧库升级（D11）', () => {
  test('签发记录与凭据快照都没有 reads_external：按 false，aa 续交照常；aa 文件手改成 true 后续交 403 role_unavailable', async () => {
    const home = await seeded()
    const { call } = await start(home)
    const claimed: { id: string; claim: string }[] = []
    for (const goal of ['整理周报', '整理月报']) {
      const created = await call('/v1/delivery-tasks', { body: { goal, workspace: 'ws/demo' } })
      const id = created.body.data.task.id as string
      const c = await call(`/v1/tasks/${id}/claim`, { token: roleSecret(AA), body: {} })
      expect(c.status).toBe(200)
      claimed.push({ id, claim: c.body.data.claim.claim_id })
    }
    const sheet = (claim: string) => ({
      claim_id: claim,
      status: 'ready',
      summary: '整理好了',
      fields: { output: '见共享文档第三节' },
    })
    const [first, second] = claimed as [(typeof claimed)[0], (typeof claimed)[0]]
    const okReport = await call(`/v1/tasks/${first.id}/report`, {
      token: roleSecret(AA),
      body: sheet(first.claim),
    })
    expect(okReport.status).toBe(200)
    handEdit(home, 'aa', { reads_external: true })
    const denied = await call(`/v1/tasks/${second.id}/report`, {
      token: roleSecret(AA),
      body: sheet(second.claim),
    })
    expect(code(denied)).toEqual([403, 'role_unavailable'])
  })
})

describe('密钥只给对方地址（D11）', () => {
  test('能读外部内容的角色登记带密钥引用的地址叫醒：接收端收到密钥；角色会话的全部返回里搜不到密钥值和引用名', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    // 密钥值在运行时生成。
    const value = randomBytes(16).toString('hex')
    const ref = 'secret://bots/feed-hook'
    const h = await startEntryHub(roots, {
      principals: {
        aa: { name: '读源', kind: 'automated', workspaces: ['ws/demo'], reads_external: true },
      },
      registry: [roleRecord(2, 'aa', 'automated', { reads_external: true })],
      // 密钥库文件要真实存在，加载结果才算已初始化；值由注入的加载函数给出。
      beforeStart: (home) =>
        writeFileSync(join(raindownPaths(home).config, 'secrets.sops.yaml'), 'sops: {}\n'),
      hub: {
        secrets: { load: async () => ok(new Map([['bots/feed-hook', value]])), watch: false },
      },
    })
    cleanups.push(() => h.hub.stop())
    // 写入：经官方入口登记带引用的地址叫醒。
    const set = await h.user('/v1/roles/aa', {
      wake_url: rx.url('aa'),
      wake_auth: ref,
    })
    expect(set.status).toBe(200)
    rx.expectAuth('aa', value)
    const created = await h.user('/v1/delivery-tasks', {
      goal: '看看数据源为什么报错',
      workspace: 'ws/demo',
      assignee: 'aa',
      readonly: true,
    })
    expect(created.status).toBe(201)
    const id = created.body.data.task.id as string
    expect((await rx.nth('aa', 1)).authMatches).toBe(true)

    // 角色会话：列出工具、逐个调用（参数不对的也算一次返回），再直接读任务说明与详情。
    const seen: string[] = []
    const list = await h.rpc({ jsonrpc: '2.0', id: 'tools', method: 'tools/list' })
    seen.push(list.text)
    const tools = (list.json() as RpcDoc).result.tools.map((t: { name: string }) => t.name)
    expect(tools.includes('task_claim')).toBe(true)
    for (const [i, name] of (tools as string[]).entries()) {
      const r = await h.rpc(callMsg(name, { task_id: id, id, query: '数据源' }, `call-${i}`))
      seen.push(r.text)
    }
    for (const path of ['/v1/binding', `/v1/tasks/${id}`, '/v1/tasks']) {
      const res = await fetch(`${h.hub.url}${path}`, {
        headers: { Authorization: `Bearer ${roleSecret(2)}` },
      })
      seen.push(await res.text())
    }
    const all = seen.join('\n')
    // 先算布尔值再比：失败时不打印返回原文。
    expect([all.includes(value), all.includes(ref), all.includes('bots/feed-hook')]).toEqual([
      false,
      false,
      false,
    ])
    // 确实读到了任务说明（领取成功）。
    expect(all.includes('看看数据源为什么报错')).toBe(true)
  })
})
