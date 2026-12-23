import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  describeFilesLeft,
  ENDPOINTS,
  operations,
  type Principal,
  raindownPaths,
  TRIAL_DELIVERABLE,
  trialDecoyContract,
  trialMainContract,
  UNAVAILABLE_KNOWLEDGE,
} from '@raindown/core'
import { z } from 'zod'
import {
  callerFrom,
  createPrincipalService,
  credentialFilePath,
  credentialsDir,
  type EventInput,
  type HubTokenStore,
  hubTokensPath,
  type LedgerStore,
  openTokenStore,
  type RunningHub,
  runHub,
} from '../src/index.ts'
import {
  claimIdOf,
  createDelivery,
  deliveryContractOf,
  deliveryDrafts,
  must,
  pinnedGeneral,
  submissionIdOf,
  tempLedger,
  WS,
} from './ledger-helpers.ts'
import {
  cleanRoots,
  commitPrincipals,
  credId,
  principalPath,
  principalYaml,
  roleHome,
  roleRecord,
  roleSecret,
  writeCredentialFile,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'

/**
 * 角色管理与撤销（add-role-claims 2.2–2.4、2.7、2.8；D2、D3、D5、D16）：建改删、撤销的三个入口、
 * 撤销与删除的失败次序、类别依据、受影响任务的分组、普通签发不产生角色记录、与执行配置同名并存。
 * 角色记录由夹具写进登记表（签发入口在 9B）。
 */

const roots: string[] = []
const cleanups: (() => void)[] = []
let hub: RunningHub | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  for (const c of cleanups.splice(0).reverse()) c()
  cleanRoots(roots)
})

interface Reply {
  status: number
  body: { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } }
}

/** 登记表文件里某份凭据的记录。 */
const recordOnDisk = (home: string, id: string) =>
  (
    JSON.parse(readFileSync(hubTokensPath(home), 'utf8')) as {
      tokens: { id: string; revoked_at: string | null; role?: unknown }[]
    }
  ).tokens.find((t) => t.id === id)

/** 角色 helper（human，凭据 1、3）与 bot（automated，凭据 2），凭据文件都在。 */
async function seeded() {
  const home = await roleHome(roots)
  writePrincipal(home, 'helper', { workspaces: ['ws/demo', 'ws/demo-other'] })
  writePrincipal(home, 'bot', { name: '自动评审', kind: 'automated' })
  writeRegistry(home, [
    roleRecord(1, 'helper', 'human'),
    roleRecord(2, 'bot', 'automated'),
    roleRecord(3, 'helper', 'human'),
  ])
  for (const n of [1, 2, 3]) writeCredentialFile(home, n)
  commitPrincipals(home)
  return home
}

async function startHub(home: string) {
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
  })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const url = hub.url
  const call = async (
    path: string,
    o: { token?: string | null; body?: unknown; method?: string } = {},
  ): Promise<Reply> => {
    const token = o.token === undefined ? userToken : o.token
    const method = o.method ?? (o.body === undefined ? 'GET' : 'POST')
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
      },
      ...(method === 'POST' ? { body: JSON.stringify(o.body ?? {}) } : {}),
    })
    return { status: res.status, body: (await res.json()) as Reply['body'] }
  }
  const binding = async (n: number) => (await call('/v1/binding', { token: roleSecret(n) })).status
  return { call, binding }
}

/** 直接用登记表与角色服务（不起中枢），账本是单独的临时账本。 */
async function service(home: string, store?: LedgerStore) {
  const tokens = must(await openTokenStore(home))
  cleanups.push(() => void tokens.close())
  const ledger = store ?? (await ledgerStore())
  return { tokens, svc: createPrincipalService({ home, tokens, ledger }) }
}

async function ledgerStore() {
  const t = await tempLedger()
  cleanups.push(t.cleanup)
  return t.store
}

/** 恢复目录权限，免得清理临时目录失败。 */
function lockDir(path: string) {
  chmodSync(path, 0o500)
  cleanups.push(() => chmodSync(path, 0o700))
}

describe('撤销：三个非网页入口结果相同（D3）', () => {
  const entries: [
    string,
    (call: Awaited<ReturnType<typeof startHub>>['call']) => Promise<Reply>,
  ][] = [
    ['撤销角色凭据', (call) => call(`/v1/role-credentials/${credId(1)}/revoke`, { body: {} })],
    ['撤销中枢令牌', (call) => call(`/v1/hub/tokens/${credId(1)}/revoke`, { body: {} })],
  ]

  for (const [name, revoke] of entries) {
    test(`${name}：登记表撤销、文件删掉、有效凭据少一份、列表里显示已撤销且无文件、直连 401`, async () => {
      const home = await seeded()
      const { call, binding } = await startHub(home)
      expect(await binding(1)).toBe(200)
      const before = (await call('/v1/roles/helper')).body.data as {
        role: { active_credentials: number }
      }
      expect(before.role.active_credentials).toBe(2)
      const r = await revoke(call)
      expect(r.status).toBe(200)
      expect(recordOnDisk(home, credId(1))?.revoked_at).not.toBeNull()
      expect(existsSync(credentialFilePath(home, credId(1)))).toBe(false)
      const after = (await call('/v1/roles/helper')).body.data as {
        role: { active_credentials: number }
        credentials: { id: string; revoked_at: string | null; file: string | null }[]
      }
      expect(after.role.active_credentials).toBe(1)
      expect(after.credentials.find((c) => c.id === credId(1))).toMatchObject({ file: null })
      expect(after.credentials.find((c) => c.id === credId(1))?.revoked_at).not.toBeNull()
      expect(after.credentials.find((c) => c.id === credId(3))?.file).toBe(
        credentialFilePath(home, credId(3)),
      )
      expect(await binding(1)).toBe(401)
      expect(await binding(3)).toBe(200)
      // 再撤一次：记录仍是已撤销，不报错。
      expect((await revoke(call)).status).toBe(200)
    })
  }

  test('中枢上 hub token revoke 走同一段撤销并分组：角色凭据带 affected，普通令牌的响应不变', async () => {
    const home = await seeded()
    const { call } = await startHub(home)
    const role = await call(`/v1/hub/tokens/${credId(2)}/revoke`, { body: {} })
    expect(role.status).toBe(200)
    expect(Object.keys(role.body.data ?? {}).sort()).toEqual([
      'affected',
      'credential_file',
      'token',
    ])
    expect(role.body.data?.affected).toEqual([])
    const issued = await call('/v1/hub/tokens', { body: { actor: 'node:n1' } })
    const nodeId = (issued.body.data as { token: { id: string } }).token.id
    const plain = await call(`/v1/hub/tokens/${nodeId}/revoke`, { body: {} })
    expect(plain.status).toBe(200)
    expect(Object.keys(plain.body.data ?? {})).toEqual(['token'])
  })

  test('撤销角色凭据的入口只认角色凭据：普通令牌编号 not_found，编号不合法 400', async () => {
    const home = await seeded()
    const { call } = await startHub(home)
    const issued = await call('/v1/hub/tokens', { body: { actor: 'node:n1' } })
    const nodeId = (issued.body.data as { token: { id: string } }).token.id
    const r = await call(`/v1/role-credentials/${nodeId}/revoke`, { body: {} })
    expect([r.status, r.body.error?.code]).toEqual([404, 'not_found'])
    const bad = await call('/v1/role-credentials/nope/revoke', { body: {} })
    expect([bad.status, bad.body.error?.code]).toEqual([400, 'invalid_arguments'])
  })

  test('删除角色：全部凭据撤销并删文件、登记表先落盘、角色文件删除并提交；其他角色不受影响', async () => {
    const home = await seeded()
    const { call, binding } = await startHub(home)
    const r = await call('/v1/roles/helper/remove', { body: {} })
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ id: 'helper', revoked: [credId(1), credId(3)] })
    for (const n of [1, 3]) {
      expect(recordOnDisk(home, credId(n))?.revoked_at).not.toBeNull()
      expect(existsSync(credentialFilePath(home, credId(n)))).toBe(false)
      expect(await binding(n)).toBe(401)
    }
    expect(existsSync(principalPath(home, 'helper'))).toBe(false)
    const log = execFileSync('git', ['-C', raindownPaths(home).config, 'log', '--format=%s'], {
      encoding: 'utf8',
    })
    expect(log).toContain('helper')
    expect(await binding(2)).toBe(200)
    expect(existsSync(credentialFilePath(home, credId(2)))).toBe(true)
    // 删掉后 show 找不到，列表里也没有。
    expect((await call('/v1/roles/helper')).body.error?.code).toBe('role_not_found')
    const list = (await call('/v1/roles')).body.data as { roles: { id: string }[] }
    expect(list.roles.map((x) => x.id)).toEqual(['bot'])
  })
})

describe('撤销与删除的失败（D3，不加锁不重试）', () => {
  /**
   * 让本次运行里登记表一直写不进，直到原实例关闭（关闭时的落盘也失败），核对盘面，再恢复写入条件、
   * 重新打开登记表（相当于重启中枢）。`authenticate` 让最近使用时间待落盘，关闭时确实会再写一次。
   */
  async function failUntilClose(home: string, tokens: HubTokenStore, live: number) {
    expect(tokens.authenticate(roleSecret(live))).not.toBeNull()
    await tokens.close()
    const onDisk = readFileSync(hubTokensPath(home), 'utf8')
    chmodSync(raindownPaths(home).state, 0o700)
    expect(readFileSync(hubTokensPath(home), 'utf8')).toBe(onDisk)
    const reopened = must(await openTokenStore(home))
    cleanups.push(() => void reopened.close())
    return reopened
  }

  test('单独撤销：登记表一直写不进直到停机，返回 D3 文案；盘面仍有效、凭据文件已删；重启后凭据又有效', async () => {
    const home = await seeded()
    const { tokens } = await service(home)
    lockDir(raindownPaths(home).state)
    const r = await tokens.revoke(credId(1))
    expect(r).toMatchObject({
      ok: false,
      error: {
        code: 'hub_tokens_write_failed',
        message: '已在本次运行中失效，但没能写进登记表，中枢重启后可能恢复，请重试撤销',
      },
    })
    expect(tokens.authenticate(roleSecret(1))).toBeNull()
    // 单独撤销按 D3 仍继续第 3 步：凭据文件删掉（凭据目录自己的权限没变）。
    expect(existsSync(credentialFilePath(home, credId(1)))).toBe(false)
    const reopened = await failUntilClose(home, tokens, 3)
    // 盘面：这份凭据仍是有效记录；重启后与盘面一致，凭据又能认证（所以文案只说"可能恢复"）。
    expect(recordOnDisk(home, credId(1))?.revoked_at).toBeNull()
    expect(reopened.authenticate(roleSecret(1))?.role).toMatchObject({ id: 'helper' })
    expect(reopened.authenticate(roleSecret(3))).not.toBeNull()
    expect(existsSync(principalPath(home, 'helper'))).toBe(true)
  })

  test('凭据文件删不掉：撤销成功，写明没删掉和路径；登记表已撤销', async () => {
    const home = await seeded()
    const { tokens } = await service(home)
    lockDir(credentialsDir(home))
    const r = must(await tokens.revoke(credId(1)))
    expect(r.credential_file).toEqual({
      path: credentialFilePath(home, credId(1)),
      removed: false,
    })
    expect(existsSync(credentialFilePath(home, credId(1)))).toBe(true)
    expect(recordOnDisk(home, credId(1))?.revoked_at).not.toBeNull()
    expect(tokens.authenticate(roleSecret(1))).toBeNull()
  })

  test('撤销后重启：仍是 401', async () => {
    const home = await seeded()
    const { tokens } = await service(home)
    must(await tokens.revoke(credId(1)))
    await tokens.close()
    const reopened = must(await openTokenStore(home))
    cleanups.push(() => void reopened.close())
    expect(reopened.authenticate(roleSecret(1))).toBeNull()
    expect(reopened.authenticate(roleSecret(3))).not.toBeNull()
  })

  test('删除角色：登记表一直写不进直到停机，删除停止；角色文件与凭据文件都在；重启后凭据又有效', async () => {
    const home = await seeded()
    const { tokens, svc } = await service(home)
    lockDir(raindownPaths(home).state)
    const r = await svc.remove('helper')
    expect(r).toMatchObject({
      ok: false,
      error: {
        code: 'hub_tokens_write_failed',
        message:
          '角色 helper 没有删除：它的凭据已在本次运行中失效，但没能写进登记表，中枢重启后可能恢复；角色文件还在，请重试删除',
      },
    })
    expect(tokens.authenticate(roleSecret(1))).toBeNull()
    expect(tokens.authenticate(roleSecret(3))).toBeNull()
    const reopened = await failUntilClose(home, tokens, 2)
    // 删除按 D2 在落盘失败时停下：角色文件保留，凭据文件不删。
    expect(existsSync(principalPath(home, 'helper'))).toBe(true)
    for (const n of [1, 3]) {
      expect(recordOnDisk(home, credId(n))?.revoked_at).toBeNull()
      expect(existsSync(credentialFilePath(home, credId(n)))).toBe(true)
      expect(reopened.authenticate(roleSecret(n))?.role).toMatchObject({ id: 'helper' })
    }
  })

  test('删除角色时登记表先写不进、同一次运行里重试成功：上一轮已失效的凭据文件也清掉', async () => {
    const home = await seeded()
    const { svc } = await service(home)
    chmodSync(raindownPaths(home).state, 0o500)
    expect((await svc.remove('helper')).ok).toBe(false)
    chmodSync(raindownPaths(home).state, 0o700)
    const r = must(await svc.remove('helper'))
    // 这次没有从有效变为撤销的凭据（上一轮已在内存里失效），但文件照样清理。
    expect(r).toMatchObject({ id: 'helper', revoked: [], files_not_removed: [] })
    for (const n of [1, 3]) {
      expect(recordOnDisk(home, credId(n))?.revoked_at).not.toBeNull()
      expect(existsSync(credentialFilePath(home, credId(n)))).toBe(false)
    }
    expect(existsSync(principalPath(home, 'helper'))).toBe(false)
  })

  test('删除角色时一份凭据文件删不掉：其余照常，删除成功并列出没删掉的路径', async () => {
    const home = await seeded()
    const { svc } = await service(home)
    // 把凭据 3 的文件位置换成非空目录：删它会失败，删凭据 1 不受影响。
    const stuck = credentialFilePath(home, credId(3))
    rmSync(stuck)
    mkdirSync(join(stuck, 'x'), { recursive: true })
    const r = must(await svc.remove('helper'))
    expect(r).toMatchObject({ revoked: [credId(1), credId(3)], files_not_removed: [stuck] })
    expect(existsSync(credentialFilePath(home, credId(1)))).toBe(false)
    expect(existsSync(principalPath(home, 'helper'))).toBe(false)
    expect(describeFilesLeft(r.files_not_removed)).toContain(
      '凭据已全部撤销。以下凭据文件没能删除，请手动删除它们。',
    )
  })

  test('删除次序：登记表先落盘，之后角色文件删不掉时写明凭据已全部撤销、角色文件还在，并保留文件提示', async () => {
    const home = await seeded()
    const { svc } = await service(home)
    const stuck = credentialFilePath(home, credId(3))
    rmSync(stuck)
    mkdirSync(join(stuck, 'x'), { recursive: true })
    lockDir(join(raindownPaths(home).config, 'principals'))
    const r = await svc.remove('helper')
    expect(r).toMatchObject({ ok: false, error: { details: { files_not_removed: [stuck] } } })
    if (r.ok) return
    expect(r.error.message).toContain('凭据已全部撤销，但角色文件还在')
    expect(r.error.message).toContain(stuck)
    expect(existsSync(principalPath(home, 'helper'))).toBe(true)
    for (const n of [1, 3]) expect(recordOnDisk(home, credId(n))?.revoked_at).not.toBeNull()
  })

  test('角色文件有已暂存的改动：撤销凭据之前就停下', async () => {
    const home = await seeded()
    const { tokens, svc } = await service(home)
    const cfg = raindownPaths(home).config
    writeFileSync(principalPath(home, 'helper'), principalYaml({ name: '暂存的名字' }))
    execFileSync('git', ['-C', cfg, 'add', '--', 'principals/helper.yaml'])
    expect(await svc.remove('helper')).toMatchObject({
      ok: false,
      error: { code: 'role_file_staged' },
    })
    expect(tokens.authenticate(roleSecret(1))).not.toBeNull()
    expect(recordOnDisk(home, credId(1))?.revoked_at).toBeNull()
    expect(existsSync(credentialFilePath(home, credId(1)))).toBe(true)
  })

  test('成功删除两份凭据、同类别重建、重启：旧凭据 401，角色在，类别依据仍在', async () => {
    const home = await seeded()
    const { tokens, svc } = await service(home)
    must(await svc.remove('helper'))
    must(await svc.add({ id: 'helper', name: '助手', kind: 'human', workspaces: ['ws/demo'] }))
    await tokens.close()
    const { tokens: reopened, svc: svc2 } = await service(home)
    for (const n of [1, 3]) expect(reopened.authenticate(roleSecret(n))).toBeNull()
    expect(reopened.authenticate(roleSecret(2))).not.toBeNull()
    expect((await svc2.show('helper')).ok).toBe(true)
    expect(svc2.kindEvidence('helper')).toBe('human')
    expect(await svc2.edit('helper', { kind: 'automated' })).toMatchObject({
      ok: false,
      error: { code: 'role_kind_immutable' },
    })
  })
})

describe('删除后同类别重建，新凭据续交原领取（add-role-claims 第 5 节）', () => {
  for (const [role, kind, oldN] of [
    ['helper', 'human', 1],
    ['bot', 'automated', 2],
  ] as const) {
    test(`${kind}：建、领、删除角色、原类别重建、重启，新凭据带原领取编号续交成功，旧凭据 401`, async () => {
      const home = await seeded()
      let h = await startHub(home)
      const created = await h.call('/v1/delivery-tasks', {
        body: { goal: '整理周报', workspace: 'ws/demo', owner_sign_off: true },
      })
      const id = (created.body.data as { task: { id: string } }).task.id
      const claimed = await h.call(`/v1/tasks/${id}/claim`, { token: roleSecret(oldN), body: {} })
      expect(claimed.status).toBe(200)
      const claimId = (claimed.body.data as { claim: { claim_id: string } }).claim.claim_id
      // 经管理接口删除、按原类别重建。
      expect((await h.call(`/v1/roles/${role}/remove`, { body: {} })).status).toBe(200)
      const added = await h.call('/v1/roles', {
        body: { id: role, name: '重建的角色', kind, workspaces: ['ws/demo'] },
      })
      expect(added.status).toBe(201)
      await hub?.stop()
      hub = undefined
      // 签发入口在 9B：保留登记表里已撤销的记录，用夹具补一份新凭据，再重启。
      const file = JSON.parse(readFileSync(hubTokensPath(home), 'utf8')) as {
        version: number
        tokens: Record<string, unknown>[]
      }
      writeRegistry(home, [...file.tokens, roleRecord(9, role, kind)])
      h = await startHub(home)
      const sheet = {
        claim_id: claimId,
        status: 'ready',
        summary: '整理好了',
        fields: { output: '见共享文档第三节' },
      }
      const old = await h.call(`/v1/tasks/${id}/report`, { token: roleSecret(oldN), body: sheet })
      expect(old.status).toBe(401)
      const fresh = await h.call(`/v1/tasks/${id}/report`, { token: roleSecret(9), body: sheet })
      expect(fresh.status).toBe(200)
      if (kind !== 'automated') return
      const sub = (fresh.body.data as { submission: { submission_id: string } }).submission
      expect(
        (await h.call(`/v1/tasks/${id}/accept`, { body: { submission_id: sub.submission_id } }))
          .status,
      ).toBe(200)
      const shown = (await h.call(`/v1/tasks/${id}`)).body.data as {
        delivery: {
          submissions: { credential: { id: string } }[]
          record: {
            submitted: { credential: { id: string } }
            signed: { self_confirmed: boolean }
          }
        }
      }
      expect(shown.delivery.submissions[0]?.credential.id).toBe(credId(9))
      expect(shown.delivery.record.submitted.credential.id).toBe(credId(9))
      expect(shown.delivery.record.signed.self_confirmed).toBe(false)
    }, 30_000)
  }
})

const ROLE_CRED = (n: number, role: string, kind: 'human' | 'automated') => ({
  id: credId(n),
  role_id: role,
  kind,
  delegate: kind === 'human',
})
const ev = (id: string, type: string, payload: unknown): EventInput =>
  ({ task_id: id, workspace: WS, type, payload }) as EventInput
const DUE = '2026-10-25T00:00:00.000Z'
const claim = (
  id: string,
  n: number,
  role: string,
  credential: unknown,
  due: string | null = DUE,
) =>
  ev(id, 'task.claimed', {
    claim_id: claimIdOf(n),
    claimant: `role:${role}`,
    credential,
    due_at: due,
  })
const write = (store: LedgerStore, events: EventInput[], actors: string[], at?: number) =>
  must(
    store.appendMany(events, {
      actor: actors[0] ?? 'hub',
      actors,
      ...(at === undefined ? {} : { at }),
    }),
  )

describe('启动清理与登记表核对（D3）', () => {
  test('只删名字严格符合格式、且没有对应有效角色记录的凭据文件；其他内容不动', async () => {
    const home = await roleHome(roots)
    writeRegistry(home, [
      roleRecord(1, 'helper', 'human'),
      roleRecord(4, 'helper', 'human', { revoked: true }),
    ])
    const dir = credentialsDir(home)
    const kept = writeCredentialFile(home, 1)
    const revoked = writeCredentialFile(home, 4)
    const orphan = writeCredentialFile(home, 5)
    const tmpOrphan = join(dir, `.${credId(6)}.tmp`)
    const tmpLive = join(dir, `.${credId(1)}.tmp`)
    writeFileSync(tmpOrphan, 'x')
    writeFileSync(tmpLive, 'x')
    const others = [
      join(dir, 'notes.txt'),
      join(dir, 'tok_bad.token'),
      join(dir, `${credId(5)}.token.bak`),
      join(dir, `${credId(7)}.TOKEN`),
      join(dir, `x${credId(8)}.token`),
      join(dir, 'keep', `${credId(9)}.token`),
    ]
    mkdirSync(join(dir, 'keep'))
    for (const f of others) writeFileSync(f, 'x')
    const { tokens } = await service(home)
    expect(existsSync(kept)).toBe(true)
    expect(existsSync(tmpLive)).toBe(true)
    for (const gone of [revoked, orphan, tmpOrphan])
      expect([gone, existsSync(gone)]).toEqual([gone, false])
    for (const f of others) expect([f, existsSync(f)]).toEqual([f, true])
    expect(tokens.authenticate(roleSecret(1))).not.toBeNull()
  })

  test('登记表不一致按损坏拒绝打开：身份与角色不符、代交与类别不符、角色带 remote', async () => {
    const home = await roleHome(roots)
    for (const bad of [
      { ...roleRecord(1, 'helper', 'human'), actor: 'role:other' },
      {
        ...roleRecord(1, 'helper', 'human'),
        role: { id: 'helper', kind: 'human', delegate: false },
      },
      { ...roleRecord(1, 'helper', 'automated'), remote: true },
    ]) {
      writeRegistry(home, [bad])
      writeCredentialFile(home, 1)
      const r = await openTokenStore(home)
      expect(r).toMatchObject({ ok: false, error: { code: 'invalid_hub_tokens' } })
      // 拒绝打开时不做启动清理。
      expect(existsSync(credentialFilePath(home, credId(1)))).toBe(true)
    }
  })
})

describe('类别依据（D2）', () => {
  test('签发过（含已撤销的记录）：删掉后同名重建换类别 role_kind_immutable，同类别可以', async () => {
    const home = await roleHome(roots)
    writePrincipal(home, 'helper')
    writeRegistry(home, [roleRecord(1, 'helper', 'human', { revoked: true })])
    const { svc } = await service(home)
    expect(svc.kindEvidence('helper')).toBe('human')
    must(await svc.remove('helper'))
    const add = (kind: string) =>
      svc.add({ id: 'helper', name: '助手', kind: kind as 'human', workspaces: ['ws/demo'] })
    expect(await add('automated')).toMatchObject({
      ok: false,
      error: { code: 'role_kind_immutable' },
    })
    expect(existsSync(principalPath(home, 'helper'))).toBe(false)
    must(await add('human'))
    // 改类别同样被拒。
    expect(await svc.edit('helper', { kind: 'automated' })).toMatchObject({
      ok: false,
      error: { code: 'role_kind_immutable' },
    })
  })

  test('账本里用角色凭据写过：依据来自账本快照', async () => {
    const home = await roleHome(roots)
    const store = await ledgerStore()
    createDelivery(store, 't_c')
    write(store, [claim('t_c', 1, 'bot', ROLE_CRED(1, 'bot', 'automated'))], ['role:bot'])
    const { svc } = await service(home, store)
    expect(svc.kindEvidence('bot')).toBe('automated')
    expect(
      await svc.add({ id: 'bot', name: '评审', kind: 'human', workspaces: ['ws/demo'] }),
    ).toMatchObject({ ok: false, error: { code: 'role_kind_immutable' } })
  })

  test('只被指派过（空凭据换手）：没有依据，删掉后换类别重建可以', async () => {
    const home = await roleHome(roots)
    const store = await ledgerStore()
    createDelivery(store, 't_h')
    write(
      store,
      [ev('t_h', 'task.claimed', deliveryDrafts('t_h')['task.claimed'].payload)],
      ['user'],
    )
    write(
      store,
      [
        ev('t_h', 'task.handed_off', {
          mode: 'reassign',
          from_claim_id: claimIdOf(1),
          previous_claim_id: claimIdOf(1),
          previous_claimant: 'user',
          stop_confirmed_claim_id: null,
          to_claim: { claim_id: claimIdOf(2), claimant: 'role:helper', due_at: DUE },
        }),
      ],
      ['user'],
    )
    expect(store.activeClaim('t_h')).toMatchObject({ claimant: 'role:helper', credential: null })
    writePrincipal(home, 'helper')
    const { svc } = await service(home, store)
    expect(svc.kindEvidence('helper')).toBeNull()
    must(await svc.remove('helper'))
    must(await svc.add({ id: 'helper', name: '助手', kind: 'automated', workspaces: ['ws/demo'] }))
  })

  test('从没签发过：没有依据，类别可以改；手改类别后首次签发（真实签发）按新类别出凭据，之后类别固定', async () => {
    const home = await roleHome(roots)
    writePrincipal(home, 'fresh')
    const { svc, tokens } = await service(home)
    expect(svc.kindEvidence('fresh')).toBeNull()
    // 签发之前：没有依据，经服务改类别可以。
    must(await svc.edit('fresh', { kind: 'automated' }))
    must(await svc.edit('fresh', { kind: 'human' }))
    // 手改文件把类别改成自动化，再首次签发：不被拒，出的是角色凭据（不是代交凭据）。
    writePrincipal(home, 'fresh', { kind: 'automated' })
    const issued = must(await svc.issueCredential('fresh', {}))
    expect(issued.credential).toMatchObject({ kind: 'automated', delegate: false })
    expect(tokens.authenticate(issued.secret)?.role).toEqual({
      id: 'fresh',
      kind: 'automated',
      delegate: false,
    })
    // 类别已固定：改类别、手改后再签发都 role_kind_immutable；重启后依据仍在。
    expect(svc.kindEvidence('fresh')).toBe('automated')
    expect(await svc.edit('fresh', { kind: 'human' })).toMatchObject({
      ok: false,
      error: { code: 'role_kind_immutable' },
    })
    writePrincipal(home, 'fresh', { kind: 'human' })
    expect(await svc.issueCredential('fresh', {})).toMatchObject({
      ok: false,
      error: { code: 'role_kind_immutable' },
    })
    expect(tokens.roleCredentials('fresh')).toHaveLength(1)
    await tokens.close()
    // 重开登记表：身份快照不变，依据仍在；文件类别改回 automated 后再改成 human 仍被拒。
    const { svc: svc2, tokens: reopened } = await service(home)
    expect(reopened.authenticate(issued.secret)?.role).toEqual({
      id: 'fresh',
      kind: 'automated',
      delegate: false,
    })
    expect(svc2.kindEvidence('fresh')).toBe('automated')
    writePrincipal(home, 'fresh', { kind: 'automated' })
    expect(await svc2.edit('fresh', { kind: 'human' })).toMatchObject({
      ok: false,
      error: { code: 'role_kind_immutable' },
    })
  })
})

describe('受影响任务按组列出（D2、D16）', () => {
  /** helper 手里：领取中、卡住、待验收、到期、指给它的各一个；另有一个试单（不列）和别人的任务。 */
  async function held(creds: number[] = [1]) {
    const home = await roleHome(roots)
    writePrincipal(home, 'helper', { workspaces: ['ws/demo', 'ws/demo-other'] })
    writeRegistry(
      home,
      creds.map((n) => roleRecord(n, 'helper', 'human')),
    )
    for (const n of creds) writeCredentialFile(home, n)
    const store = await ledgerStore()
    const cred = ROLE_CRED(1, 'helper', 'human')
    const RA = 'role:helper'
    for (const id of ['t_run', 't_blk', 't_ver', 't_exp', 't_other']) createDelivery(store, id)
    write(store, [claim('t_run', 1, 'helper', cred)], [RA])
    write(store, [claim('t_blk', 2, 'helper', cred)], [RA])
    write(store, [deliveryDrafts('t_blk')['task.blocked:other'] as EventInput], [RA])
    write(store, [claim('t_ver', 3, 'helper', cred)], [RA])
    const sub = deliveryDrafts('t_ver', { claim: claimIdOf(3), submission: submissionIdOf(1) })
    write(
      store,
      [
        {
          ...sub['task.submitted'],
          payload: { ...sub['task.submitted'].payload, credential: cred, on_behalf_of: 'user' },
        } as EventInput,
        sub['task.checked'] as EventInput,
      ],
      [RA, 'hub'],
    )
    write(store, [claim('t_exp', 4, 'helper', cred)], [RA])
    write(
      store,
      [ev('t_exp', 'task.claim_expired', { claim_id: claimIdOf(4), due_at: DUE })],
      ['hub'],
      Date.parse(DUE),
    )
    write(store, [claim('t_other', 5, 'bot', ROLE_CRED(9, 'bot', 'automated'))], ['role:bot'])
    write(
      store,
      [
        {
          type: 'task.created',
          task_id: 't_asg',
          workspace: WS,
          payload: {
            contract: deliveryContractOf({ assignee: 'helper' }),
            deliverable: pinnedGeneral,
            knowledge: UNAVAILABLE_KNOWLEDGE,
          },
        } as EventInput,
      ],
      ['user'],
    )
    write(
      store,
      [
        {
          type: 'task.created',
          task_id: 't_trial',
          workspace: WS,
          payload: {
            contract: trialMainContract({
              workspace: WS,
              roleId: 'helper',
              runId: 'tr-0123456789ab',
              code: 'Ab12Cd',
              decoyId: 't_decoy',
            }),
            deliverable: TRIAL_DELIVERABLE,
          },
        } as EventInput,
        {
          type: 'task.created',
          task_id: 't_decoy',
          workspace: WS,
          payload: {
            contract: trialDecoyContract({ workspace: WS, runId: 'tr-0123456789ab' }),
            deliverable: TRIAL_DELIVERABLE,
          },
        } as EventInput,
      ],
      ['user', 'user'],
    )
    const { svc, tokens } = await service(home, store)
    return { home, store, svc, tokens }
  }

  const expected = [
    { group: 'running', actions: ['takeover', 'reassign'], ids: ['t_run'] },
    { group: 'blocked', actions: ['takeover', 'reassign'], ids: ['t_blk'] },
    { group: 'verifying', actions: ['takeover', 'reassign'], ids: ['t_ver'] },
    { group: 'expired', actions: ['takeover', 'reassign'], ids: ['t_exp'] },
    { group: 'assigned', actions: ['change_assignee'], ids: ['t_asg'] },
  ]
  const shape = (affected: { group: string; actions: string[]; tasks: { id: string }[] }[]) =>
    affected.map((g) => ({ group: g.group, actions: g.actions, ids: g.tasks.map((t) => t.id) }))

  test('删除角色：五组都列出，不列试单与别人的任务，任务本身不变', async () => {
    const { svc, store } = await held()
    // 第 6 节起删除角色按取代规则结束它的试单（D13）：试单两张任务之外的投影逐行不变。
    const TRIAL = ['t_trial', 't_decoy']
    const withoutTrial = (snap: ReturnType<LedgerStore['snapshot']>) =>
      Object.fromEntries(
        Object.entries(snap).map(([table, rows]) => [
          table,
          rows.filter((r) => !TRIAL.includes(String(r.task_id ?? r.id))),
        ]),
      )
    const before = store.snapshot()
    const r = must(await svc.remove('helper'))
    expect(shape(r.affected)).toEqual(expected)
    expect(r.affected[3]?.tasks[0]?.due_at).toBe(DUE)
    expect(withoutTrial(store.snapshot())).toEqual(withoutTrial(before))
    expect(TRIAL.map((id) => store.getTask(id)?.status)).toEqual(['cancelled', 'cancelled'])
  })

  // 两个撤销入口：role credential revoke（revokeCredential）与 hub token revoke（revokeToken，路由直接用它的结果）。
  const viaEntry = {
    'role credential revoke': async (svc: Awaited<ReturnType<typeof held>>['svc'], id: string) =>
      must(await svc.revokeCredential(id)).affected,
    'hub token revoke': async (svc: Awaited<ReturnType<typeof held>>['svc'], id: string) =>
      must(await svc.revokeToken(id)).affected,
  }
  for (const [entry, revoke] of Object.entries(viaEntry)) {
    test(`${entry}：撤销最后一份有效凭据才列出；还有别的有效凭据时、重复撤销时为空`, async () => {
      const { svc } = await held([1, 3])
      expect(await revoke(svc, credId(1))).toEqual([])
      const last = await revoke(svc, credId(3))
      expect(shape(last ?? [])).toEqual(expected)
      expect(await revoke(svc, credId(3))).toEqual([])
    })
  }

  test('同时撤两份凭据：只有一次响应列出受影响任务', async () => {
    const { svc } = await held([1, 3])
    const [a, b] = await Promise.all([svc.revokeToken(credId(1)), svc.revokeCredential(credId(3))])
    expect([must(a).affected?.length ?? 0, must(b).affected.length]).toEqual([0, 5])
  })

  test('两个入口撤最后一份时结果一致；普通令牌的撤销结果没有受影响任务', async () => {
    const a = await held([1])
    const b = await held([1])
    const viaRole = must(await a.svc.revokeCredential(credId(1)))
    const viaToken = must(await b.svc.revokeToken(credId(1)))
    expect(viaToken.affected).toEqual(viaRole.affected)
    expect(viaToken.credential_file).toEqual({
      path: credentialFilePath(b.home, credId(1)),
      removed: true,
    })
    const issued = must(await b.tokens.issue({ actor: 'node:n1' }))
    const plain = must(await b.svc.revokeToken(issued.token.id))
    expect(Object.keys(plain).sort()).toEqual(['token'])
  })

  test('缩小项目范围：只列移出项目里的任务；没有任务的组不出现', async () => {
    const { svc } = await held()
    const narrowed = must(await svc.edit('helper', { workspaces: ['ws/demo'] }))
    expect(narrowed.affected).toEqual([])
    const r = must(await svc.edit('helper', { workspaces: ['ws/demo-other'] }))
    expect(shape(r.affected)).toEqual(expected)
  })
})

describe('只有角色的签发入口能产生角色记录（第 9B 节起；第 2 节的保证改为"只有这一条入口"）', () => {
  /** 响应里带明文凭据的接口：普通令牌、角色凭据与接入密钥的签发。 */
  const issuing = Object.entries(ENDPOINTS)
    .filter(([, d]) =>
      /"secret":/.test(JSON.stringify(z.toJSONSchema(d.response, { unrepresentable: 'any' }))),
    )
    .map(([name]) => name)

  test('遍历接口与操作：会返回明文凭据的只有三个接口，签发角色凭据的操作只有 role_credential_issue', () => {
    expect(issuing).toEqual(['hub-tokens-issue', 'role-credentials-issue', 'source-keys-issue'])
    // 接入密钥的签发（add-observations-and-triage D4）只产生绑定数据源的记录，请求体只收备注，不能带角色。
    expect(operations.filter((op) => /\bissue\b/.test(op.cli)).map((op) => op.name)).toEqual([
      'role_credential_issue',
      'source_key_issue',
    ])
    expect(Object.keys(ENDPOINTS['source-keys-issue'].request.shape)).toEqual(['note'])
    // 它是本人专用、只调这一个接口（user-only-guard.test.ts 实测命中）。
    expect(operations.find((op) => op.name === 'role_credential_issue')?.userOnly).toBe(true)
    expect(ENDPOINTS['role-credentials-issue']).toMatchObject({ role: 'deny', userOnly: true })
  })

  test('实际调用签发入口与角色管理接口：普通签发对 role: 身份、带 role 字段都拒绝；角色签发不收类别等字段；重启后角色记录只有角色签发出的那一条', async () => {
    const home = await roleHome(roots)
    writePrincipal(home, 'helper')
    commitPrincipals(home)
    const { call } = await startHub(home)
    const role = { id: 'helper', kind: 'human', delegate: true }
    const plain = issuing.filter(
      (name) => name !== 'role-credentials-issue' && name !== 'source-keys-issue',
    )
    expect(plain).toEqual(['hub-tokens-issue'])
    for (const name of plain) {
      const def = ENDPOINTS[name as keyof typeof ENDPOINTS]
      for (const body of [
        { actor: 'role:helper' },
        { actor: 'ROLE:helper', remote: true },
        { actor: 'role:helper', role },
        { actor: 'node:n1', role },
        { actor: 'grok', remote: true, role },
      ]) {
        const r = await call(def.path, { body })
        expect([name, r.status, r.body.error?.code]).toEqual([name, 400, 'invalid_arguments'])
      }
    }
    // 角色管理接口也不收凭据字段。
    for (const body of [
      { id: 'helper', name: '助手', kind: 'human', workspaces: ['ws/demo'], credential: role },
      { id: 'helper', name: '助手', kind: 'human', workspaces: ['ws/demo'], secret: 'x' },
    ]) {
      expect((await call('/v1/roles', { body })).status).toBe(400)
    }
    // 角色签发只收备注：类别、代交标记、身份、remote 都不能由请求指定。
    for (const body of [
      { kind: 'automated' },
      { delegate: false },
      { role: { ...role, kind: 'automated', delegate: false } },
      { actor: 'role:bot' },
      { remote: true },
      { secret: 'x' },
    ]) {
      const r = await call('/v1/roles/helper/credentials', { body })
      expect([JSON.stringify(body), r.status, r.body.error?.code]).toEqual([
        JSON.stringify(body),
        400,
        'invalid_arguments',
      ])
    }
    expect(existsSync(credentialsDir(home))).toBe(false)
    // 正常签发照旧；角色签发按角色文件的类别出代交凭据。
    const ok = await call('/v1/hub/tokens', { body: { actor: 'node:n1' } })
    expect(ok.status).toBe(201)
    const issued = await call('/v1/roles/helper/credentials', { body: { note: '给 claude 用' } })
    expect(issued.status).toBe(201)
    const cred = (issued.body.data as { credential: { id: string } }).credential.id
    await hub?.stop()
    hub = undefined
    const reopened = must(await openTokenStore(home))
    cleanups.push(() => void reopened.close())
    expect(
      reopened
        .list()
        .filter((t) => t.role || t.actor.toLowerCase().startsWith('role:'))
        .map((t) => [t.id, t.actor, t.role]),
    ).toEqual([[cred, 'role:helper', { id: 'helper', kind: 'human', delegate: true }]])
    expect(readdirSync(credentialsDir(home))).toEqual([`${cred}.token`])
  })
})

describe('与执行配置同名并存（D2）', () => {
  test('执行配置 dev 与角色 dev 同时存在：托管任务从建到节点跑完，结果与没有角色文件时相同', async () => {
    const home = await roleHome(roots)
    const { call } = await startHub(home)
    const contract = { goal: '测试', workspace: 'ws/demo', role: 'dev', executor: 'fake' }
    const reg = await call('/v1/nodes', {
      body: { node_id: 'n1', hostname: 'h', version: '0', capabilities: ['executor:fake'] },
    })
    expect(reg.status).toBe(200)
    /** 建一张托管任务，由节点领取并跑完；返回去掉编号、时间后的任务与租约。 */
    const run = async (key: string) => {
      const created = await call('/v1/tasks', { body: { ...contract, idempotency_key: key } })
      expect(created.status).toBe(201)
      const id = (created.body.data as { task: { id: string } }).task.id
      const leased = await call('/v1/leases', {
        body: { node_id: 'n1', capabilities: ['executor:fake'], wait_s: 0 },
      })
      const lease = (leased.body.data as { lease: Record<string, unknown> }).lease
      expect(lease.task_id).toBe(id)
      const done = await call(`/v1/leases/${lease.lease_id}/complete`, {
        body: {
          lease_token: lease.lease_token,
          outcome: 'done',
          result: { summary: '完成', executor: 'fake', node_id: 'n1' },
        },
      })
      expect(done.status).toBe(200)
      const task = (await call(`/v1/tasks/${id}`)).body.data as {
        task: Record<string, unknown>
        events: { type: string; actor: string }[]
      }
      const strip = (o: Record<string, unknown>) =>
        Object.fromEntries(
          Object.entries(o).filter(
            ([k]) =>
              !/(^id$|_at$|^seq$|^lease_id$|^lease_token$|^dispatch_token$|^task_id$|_seq$)/.test(
                k,
              ),
          ),
        )
      const { idempotency_key: _k, ...c } = task.task.contract as Record<string, unknown>
      return {
        task: { ...strip(task.task), contract: c },
        lease: { ...strip(lease), contract: undefined },
        // 事件类型与身份的序列（建、领、开始、完成……）。
        events: task.events.map((e) => `${e.type} ${e.actor}`),
      }
    }
    const without = await run('a')
    writePrincipal(home, 'dev', { kind: 'automated' })
    const withRole = await run('b')
    expect(withRole).toEqual(without)
    expect((without.task as Record<string, unknown>).status).toBe('done')
    expect(without.events.length).toBeGreaterThan(2)
    expect(without.events[0]).toBe('task.created user')
    expect(without.events).toContain('task.attempt_ended node:n1')
    // 两边的文件都在：执行配置 config/roles/dev.yaml 与角色 config/principals/dev.yaml。
    expect(existsSync(principalPath(home, 'dev'))).toBe(true)
    expect(
      readdirSync(join(raindownPaths(home).config, 'roles')).filter((f) => f === 'dev.yaml'),
    ).toEqual(['dev.yaml'])
  })
})

describe('并发与改动（D2、D16）', () => {
  test('两个新建同时到达：都成功，config 仓库里两次提交', async () => {
    const home = await roleHome(roots)
    const { call } = await startHub(home)
    const add = (id: string) =>
      call('/v1/roles', { body: { id, name: id, kind: 'automated', workspaces: ['ws/demo'] } })
    const [a, b] = await Promise.all([add('bot-a'), add('bot-b')])
    expect([a.status, b.status]).toEqual([201, 201])
    const log = execFileSync(
      'git',
      ['-C', raindownPaths(home).config, 'log', '--format=%s', '--', 'principals'],
      { encoding: 'utf8' },
    )
      .trim()
      .split('\n')
    expect(log).toHaveLength(2)
    expect(log.sort()).toEqual(['role: 新建角色 bot-a', 'role: 新建角色 bot-b'])
    const status = execFileSync(
      'git',
      ['-C', raindownPaths(home).config, 'status', '--porcelain', '--', 'principals'],
      { encoding: 'utf8' },
    )
    expect(status).toBe('')
  })

  test('建、改、列出、删：非本人 403 user_only；保留标识、不存在的项目照规则拒绝', async () => {
    const home = await roleHome(roots)
    const { call } = await startHub(home)
    const body = { id: 'bot-a', name: '评审', kind: 'automated', workspaces: ['ws/demo'] }
    const added = await call('/v1/roles', { body })
    expect(added.status).toBe(201)
    expect(added.body.data).toMatchObject({ role: { id: 'bot-a', owner: 'user' } })
    expect((await call('/v1/roles', { body })).body.error?.code).toBe('role_exists')
    expect((await call('/v1/roles', { body: { ...body, id: 'user' } })).body.error?.code).toBe(
      'invalid_role',
    )
    expect(
      (await call('/v1/roles', { body: { ...body, id: 'bot-b', workspaces: ['ws/nope'] } })).body
        .error?.code,
    ).toBe('unknown_workspace')
    const edited = await call('/v1/roles/bot-a', { body: { name: '新名字' } })
    expect(edited.body.data).toMatchObject({ role: { name: '新名字' }, affected: [] })
    expect((await call('/v1/roles/bot-a', { body: {} })).status).toBe(400)
    // 降级身份：使用者令牌声明 claude。
    const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
    const res = await fetch(`${hub?.url}/v1/roles`, {
      headers: { Authorization: `Bearer ${userToken}`, 'X-Raindown-Actor': 'claude' },
    })
    expect(res.status).toBe(403)
    expect(((await res.json()) as Reply['body']).error?.code).toBe('user_only')
    expect((await call('/v1/roles/bot-a/remove', { body: {} })).status).toBe(200)
    expect((await call('/v1/roles/bot-a/remove', { body: {} })).body.error?.code).toBe(
      'role_not_found',
    )
  })
})

describe('callerFrom（D5）', () => {
  const principal = {
    id: 'helper',
    name: '写作助手',
    kind: 'human',
    owner: 'user',
    workspaces: ['ws/demo'],
    can: [],
    reads_external: false,
    claim_minutes: 120,
  } as Principal
  const credential = { id: credId(1), kind: 'human' as const, delegate: true }

  test('只有使用者令牌且身份为 user 才是本人；角色给出角色与凭据；其他一律 other', () => {
    expect(callerFrom({ kind: 'user' }, 'user')).toEqual({ kind: 'user' })
    expect(callerFrom({ kind: 'user' }, 'claude')).toEqual({ kind: 'other', actor: 'claude' })
    expect(callerFrom({ kind: 'role', principal, credential }, 'role:helper')).toEqual({
      kind: 'role',
      principal,
      credential,
    })
    expect(callerFrom({ kind: 'bound', token_id: credId(2) }, 'user')).toEqual({
      kind: 'other',
      actor: 'user',
    })
    expect(callerFrom({ kind: 'none' }, 'user')).toEqual({ kind: 'other', actor: 'user' })
    // 返回的凭据是副本。
    const caller = callerFrom({ kind: 'role', principal, credential }, 'role:helper')
    if (caller.kind === 'role') expect(caller.credential).not.toBe(credential)
  })
})
