import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import {
  open as fsOpen,
  rename as fsRename,
  unlink as fsUnlink,
  writeFile as fsWrite,
} from 'node:fs/promises'
import { join } from 'node:path'
import { raindownPaths, registerKnownSecrets } from '@raindown/core'
import {
  createPrincipalService,
  credentialFilePath,
  credentialsDir,
  hubTokensPath,
  openTokenStore,
  type RunningHub,
  runHub,
  type TokenFs,
} from '../src/index.ts'
import { must, tempLedger } from './ledger-helpers.ts'
import {
  cleanRoots,
  commitPrincipals,
  credId,
  roleHome,
  roleRecord,
  roleSecret,
  writeCredentialFile,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'

/**
 * 角色凭据的签发（add-role-claims 9B.1；D3 的五步次序；role-identity "角色凭据"的签发相关场景）：
 * 真实签发流程、每一步失败、两种停机后的重启、明文与摘要不外漏。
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

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const mode = (p: string) => statSync(p).mode & 0o777
const registryText = (home: string) =>
  existsSync(hubTokensPath(home)) ? readFileSync(hubTokensPath(home), 'utf8') : ''
const registryRecords = (home: string) =>
  registryText(home)
    ? (JSON.parse(registryText(home)) as { tokens: Record<string, unknown>[] }).tokens
    : []
const credFiles = (home: string) =>
  existsSync(credentialsDir(home)) ? readdirSync(credentialsDir(home)).sort() : []

/** 角色 helper（human）与 bot（automated）。 */
async function seeded() {
  const home = await roleHome(roots)
  writePrincipal(home, 'helper')
  writePrincipal(home, 'bot', { name: '自动评审', kind: 'automated' })
  commitPrincipals(home)
  return home
}

/** 直接用登记表与角色服务（不起中枢）；`fs` 是测试替身。 */
async function service(home: string, fs?: Partial<TokenFs>) {
  const tokens = must(await openTokenStore(home, fs ? { fs } : {}))
  const t = await tempLedger()
  cleanups.push(t.cleanup)
  return { tokens, svc: createPrincipalService({ home, tokens, ledger: t.store }) }
}

/** 一个永远不结束的操作：模拟中枢在这一步停机（之后不再关闭这个实例，直接"重启"）。 */
const hang = () => new Promise<never>(() => {})
const isCredTmp = (p: unknown) => /\/credentials\/\.tok_[0-9a-f]{12}\.tmp$/.test(String(p))
const isRegistryTmp = (home: string) => (p: unknown) =>
  String(p).startsWith(`${hubTokensPath(home)}.`)

/** 独占打开临时文件后，写了一半出错（临时文件已经在了）。 */
const halfWrite = (async (p: string, ...rest: unknown[]) => {
  const handle = await (fsOpen as (...a: unknown[]) => Promise<Awaited<ReturnType<typeof fsOpen>>>)(
    p,
    ...rest,
  )
  if (!isCredTmp(p)) return handle
  return Object.assign(Object.create(handle), {
    writeFile: async () => {
      await handle.writeFile('half')
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
    },
    close: () => handle.close(),
  })
}) as TokenFs['open']

/** 删凭据目录里的文件一律失败（模拟目录暂时不能删文件）；返回被拒绝删除的路径。 */
function stuckUnlink() {
  const refused: string[] = []
  const unlink = (async (p: string) => {
    if (String(p).includes('/credentials/')) {
      refused.push(String(p))
      throw Object.assign(new Error('EACCES: permission denied, unlink'), { code: 'EACCES' })
    }
    return fsUnlink(p)
  }) as TokenFs['unlink']
  return { refused, unlink }
}

/** 等到条件成立（队列里的异步步骤推进到某一步）。 */
async function until(pred: () => boolean) {
  for (let i = 0; i < 500 && !pred(); i++) await new Promise((r) => setTimeout(r, 2))
  expect(pred()).toBe(true)
}

describe('签发（D3）', () => {
  test('经接口签发：201、只这一次带明文；文件 0600、目录 0700；登记表有编号、身份、类别、代交标记、时间与摘要，没有明文；明文能认证', async () => {
    const home = await seeded()
    hub = must(
      await runHub({ home, port: 0, logger: { info() {}, warn() {} }, secrets: { watch: false } }),
    )
    const user = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
    const post = (path: string, body: unknown = {}) =>
      fetch(`${hub?.url}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    const res = await post('/v1/roles/helper/credentials', { note: '给 claude 用' })
    expect(res.status).toBe(201)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const data = (
      (await res.json()) as {
        data: {
          role: string
          credential: { id: string; file: string; kind: string; delegate: boolean }
          secret: string
        }
      }
    ).data
    expect(data.secret).toMatch(/^fhr_[A-Za-z0-9_-]{43}$/)
    expect(data.role).toBe('helper')
    expect(data.credential).toMatchObject({
      kind: 'human',
      delegate: true,
      note: '给 claude 用',
      last_used_at: null,
      revoked_at: null,
      file: credentialFilePath(home, data.credential.id),
    })
    expect(mode(credentialsDir(home))).toBe(0o700)
    expect(mode(data.credential.file)).toBe(0o600)
    expect(readFileSync(data.credential.file, 'utf8')).toBe(`${data.secret}\n`)
    expect(credFiles(home)).toEqual([`${data.credential.id}.token`])
    const [record] = registryRecords(home)
    expect(record).toEqual({
      id: data.credential.id,
      actor: 'role:helper',
      sha256: sha(data.secret),
      issued_at: expect.any(String),
      note: '给 claude 用',
      last_used_at: null,
      revoked_at: null,
      role: { id: 'helper', kind: 'human', delegate: true },
    })
    expect(registryText(home)).not.toContain(data.secret)
    // 明文能直接认证；自动化角色出的是角色凭据（不代交）。
    const binding = await fetch(`${hub.url}/v1/binding`, {
      headers: { Authorization: `Bearer ${data.secret}` },
    })
    expect(((await binding.json()) as { data: unknown }).data).toMatchObject({
      kind: 'role',
      role: { id: 'helper' },
      credential: { id: data.credential.id, delegate: true },
    })
    const bot = (await (await post('/v1/roles/bot/credentials')).json()) as {
      data: { credential: { kind: string; delegate: boolean } }
    }
    expect(bot.data.credential).toMatchObject({ kind: 'automated', delegate: false })
  })

  test('第 1 步：没有角色 404 role_not_found；文件不合法 422 invalid_role；类别与签发记录不符 role_kind_immutable；都不留文件、不加记录', async () => {
    const home = await seeded()
    writeRegistry(home, [roleRecord(1, 'helper', 'human', { revoked: true })])
    writePrincipal(home, 'broken', { kind: 'robot' })
    const { svc, tokens } = await service(home)
    expect(await svc.issueCredential('ghost', {})).toMatchObject({
      ok: false,
      error: { code: 'role_not_found' },
    })
    expect(await svc.issueCredential('broken', {})).toMatchObject({
      ok: false,
      error: { code: 'invalid_role', details: { problems: [{ path: 'kind' }] } },
    })
    // helper 签发过（已撤销的记录也算依据）人参与的凭据，手改成自动化后不能再签发。
    writePrincipal(home, 'helper', { kind: 'automated' })
    const r = await svc.issueCredential('helper', {})
    expect(r).toMatchObject({ ok: false, error: { code: 'role_kind_immutable' } })
    if (!r.ok) expect(r.error.message).toContain('凭据未签发')
    expect(tokens.list().map((t) => t.id)).toEqual([credId(1)])
    expect(credFiles(home)).toEqual([])
    // 改回原类别就能签发。
    writePrincipal(home, 'helper')
    expect(must(await svc.issueCredential('helper', {})).credential.delegate).toBe(true)
  })

  test('第 2 步失败（凭据目录建不出来：数据目录的 state 不可写，真实权限）：凭据未签发，登记表与内存都没有这条', async () => {
    const home = await seeded()
    const { svc, tokens } = await service(home)
    const state = raindownPaths(home).state
    chmodSync(state, 0o500)
    cleanups.push(() => chmodSync(state, 0o700))
    const r = await svc.issueCredential('helper', {})
    chmodSync(state, 0o700)
    expect(r).toMatchObject({ ok: false, error: { code: 'credential_not_issued' } })
    if (!r.ok) expect(r.error.message).toStartWith('凭据未签发')
    expect(tokens.list()).toEqual([])
    expect(registryRecords(home)).toEqual([])
    expect(existsSync(credentialsDir(home))).toBe(false)
  })

  test('第 2 步失败（测试替身：写临时文件出错）：凭据未签发，删掉本次的临时文件，没有记录', async () => {
    const home = await seeded()
    const { svc, tokens } = await service(home, { open: halfWrite })
    const r = await svc.issueCredential('helper', {})
    expect(r).toMatchObject({ ok: false, error: { code: 'credential_not_issued' } })
    if (!r.ok) expect(r.error.message).toContain('没有留下任何记录，可以直接重试')
    expect(tokens.list()).toEqual([])
    expect(registryRecords(home)).toEqual([])
    expect(credFiles(home)).toEqual([])
  })

  test('第 2 步独占创建失败（同名临时文件已经在了）：凭据未签发，那个文件不是这次创建的，原样保留', async () => {
    const home = await seeded()
    let taken = ''
    const { svc, tokens } = await service(home, {
      open: (async (p: string, ...rest: unknown[]) => {
        if (isCredTmp(p)) {
          // 别人先放了一个同名文件。
          taken = p
          writeFileSync(p, '占位')
        }
        return (fsOpen as (...a: unknown[]) => Promise<unknown>)(p, ...rest)
      }) as TokenFs['open'],
    })
    const r = await svc.issueCredential('helper', {})
    expect(r).toMatchObject({ ok: false, error: { code: 'credential_not_issued' } })
    expect(taken).not.toBe('')
    expect(readFileSync(taken, 'utf8')).toBe('占位')
    expect(tokens.list()).toEqual([])
    expect(registryRecords(home)).toEqual([])
  })

  test('第 3 步失败（测试替身：改名出错）：凭据未签发，删掉临时文件，没有正式文件、没有记录', async () => {
    const home = await seeded()
    let renamed = 0
    const { svc, tokens } = await service(home, {
      rename: (async (from: string, to: string) => {
        if (isCredTmp(from)) {
          renamed++
          expect(existsSync(from)).toBe(true)
          throw Object.assign(new Error('EIO'), { code: 'EIO' })
        }
        return fsRename(from, to)
      }) as typeof fsRename,
    })
    const r = await svc.issueCredential('helper', {})
    expect(renamed).toBe(1)
    expect(r).toMatchObject({ ok: false, error: { code: 'credential_not_issued' } })
    if (!r.ok) expect(r.error.message).toStartWith('凭据未签发')
    expect(tokens.list()).toEqual([])
    expect(registryRecords(home)).toEqual([])
    expect(credFiles(home)).toEqual([])
  })

  test('第 4 步失败（测试替身：登记表落盘出错）：凭据未签发，删掉已改名的正式文件，登记表与内存都没有这条', async () => {
    const home = await seeded()
    writeRegistry(home, [roleRecord(1, 'helper', 'human')])
    writeCredentialFile(home, 1)
    const before = registryText(home)
    let sawFinal = false
    const { svc, tokens } = await service(home, {
      writeFile: (async (p: string, ...rest: unknown[]) => {
        if (isRegistryTmp(home)(p)) {
          // 落盘这一刻正式文件已经在了。
          sawFinal = credFiles(home).filter((f) => f.endsWith('.token')).length === 2
          throw Object.assign(new Error('EROFS'), { code: 'EROFS' })
        }
        return (fsWrite as (...a: unknown[]) => Promise<void>)(p, ...rest)
      }) as typeof fsWrite,
    })
    const r = await svc.issueCredential('helper', {})
    expect(sawFinal).toBe(true)
    expect(r).toMatchObject({ ok: false, error: { code: 'credential_not_issued' } })
    if (!r.ok) expect(r.error.message).toContain('没能写进登记表')
    expect(tokens.list().map((t) => t.id)).toEqual([credId(1)])
    expect(registryText(home)).toBe(before)
    expect(credFiles(home)).toEqual([`${credId(1)}.token`])
    expect(tokens.authenticate(roleSecret(1))).not.toBeNull()
  })

  test('登记表改名落盘之后收紧权限出错：算已落盘，凭据签发成功、文件保留（不会出现登记表有效而文件被删）', async () => {
    const home = await seeded()
    const { svc, tokens } = await service(home, {
      chmod: (async (p: string, m: number) => {
        if (p === hubTokensPath(home)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
        return (await import('node:fs/promises')).chmod(p, m)
      }) as TokenFs['chmod'],
    })
    const issued = must(await svc.issueCredential('helper', {}))
    expect(registryRecords(home).map((r) => r.id)).toEqual([issued.credential.id])
    expect(readFileSync(credentialFilePath(home, issued.credential.id), 'utf8').trim()).toBe(
      issued.secret,
    )
    expect(tokens.authenticate(issued.secret)).not.toBeNull()
  })

  test('落盘成功后才放进可认证集合：登记表写盘进行中时，内存里还没有这条记录', async () => {
    const home = await seeded()
    let release: () => void = () => {}
    let writing = false
    const { svc, tokens } = await service(home, {
      writeFile: (async (p: string, ...rest: unknown[]) => {
        if (isRegistryTmp(home)(p)) {
          writing = true
          await new Promise<void>((r) => {
            release = r
          })
        }
        return (fsWrite as (...a: unknown[]) => Promise<void>)(p, ...rest)
      }) as typeof fsWrite,
    })
    const pending = svc.issueCredential('helper', {})
    await until(() => writing)
    const token = credFiles(home).find((f) => f.endsWith('.token')) as string
    const secret = readFileSync(join(credentialsDir(home), token), 'utf8').trim()
    // 正式文件已经在了，但登记表还没落盘：认不出、列表里也没有。
    expect(tokens.authenticate(secret)).toBeNull()
    expect(tokens.list()).toEqual([])
    expect(tokens.roleCredentials('helper')).toEqual([])
    release()
    const issued = must(await pending)
    expect(issued.secret).toBe(secret)
    expect(tokens.authenticate(secret)?.role).toMatchObject({ id: 'helper' })
  })
})

describe('签发中途停机后重启（D3）', () => {
  /** 凭据目录里预先放好的无关内容：重启清理不能碰它们。 */
  function bystanders(home: string) {
    writeRegistry(home, [roleRecord(1, 'helper', 'human')])
    const kept = writeCredentialFile(home, 1)
    const dir = credentialsDir(home)
    const others = [
      join(dir, 'notes.txt'),
      join(dir, 'tok_bad.token'),
      join(dir, `${credId(5)}.token.bak`),
    ]
    for (const f of others) writeFileSync(f, 'x')
    return [kept, ...others]
  }

  test('正式文件已发布、登记表还没落盘时停机：重启后没有这条记录，遗留的正式文件被清掉，目录里其他文件不动', async () => {
    const home = await seeded()
    const keep = bystanders(home)
    const registryBefore = registryText(home)
    let stopped = false
    const { svc } = await service(home, {
      writeFile: (async (p: string, ...rest: unknown[]) => {
        if (isRegistryTmp(home)(p)) {
          stopped = true
          return hang()
        }
        return (fsWrite as (...a: unknown[]) => Promise<void>)(p, ...rest)
      }) as typeof fsWrite,
    })
    void svc.issueCredential('helper', {})
    await until(() => stopped)
    const leftover = credFiles(home).find(
      (f) => /^tok_[0-9a-f]{12}\.token$/.test(f) && f !== `${credId(1)}.token`,
    ) as string
    expect(leftover).toBeDefined()
    const secret = readFileSync(join(credentialsDir(home), leftover), 'utf8').trim()
    // 重启（原实例停在第 4 步，不再关闭）。
    const { tokens: restarted, svc: svc2 } = await service(home)
    expect(registryText(home)).toBe(registryBefore)
    expect(existsSync(join(credentialsDir(home), leftover))).toBe(false)
    for (const f of keep) expect([f, existsSync(f)]).toEqual([f, true])
    expect(restarted.authenticate(secret)).toBeNull()
    expect(restarted.list().map((t) => t.id)).toEqual([credId(1)])
    expect(must(await svc2.show('helper')).credentials.map((c) => c.id)).toEqual([credId(1)])
  })

  test('登记表落盘之后、响应返回之前停机：重启后凭据有效，列表里有编号、文件路径和撤销入口，明文不再显示', async () => {
    const home = await seeded()
    bystanders(home)
    let stopped = false
    const { svc } = await service(home, {
      chmod: (async (p: string, m: number) => {
        // 登记表改名落盘之后的最后一步：此时登记表已经写好。
        if (p === hubTokensPath(home)) {
          stopped = true
          return hang()
        }
        return (await import('node:fs/promises')).chmod(p, m)
      }) as TokenFs['chmod'],
    })
    void svc.issueCredential('helper', {})
    await until(() => stopped)
    const onDisk = registryRecords(home).filter((r) => r.id !== credId(1))
    expect(onDisk).toHaveLength(1)
    const id = onDisk[0]?.id as string
    const file = credentialFilePath(home, id)
    const secret = readFileSync(file, 'utf8').trim()
    // 重启。
    const { tokens: restarted, svc: svc2 } = await service(home)
    expect(existsSync(file)).toBe(true)
    expect(restarted.authenticate(secret)?.role).toEqual({
      id: 'helper',
      kind: 'human',
      delegate: true,
    })
    const shown = must(await svc2.show('helper'))
    const listed = shown.credentials.find((c) => c.id === id)
    expect(listed).toMatchObject({ id, revoked_at: null, file })
    expect(JSON.stringify(shown)).not.toContain(secret)
    expect(JSON.stringify(shown)).not.toContain(sha(secret))
    // 撤销入口可用：撤销后旧值认不出、文件删掉。
    must(await svc2.revokeCredential(id))
    expect(restarted.authenticate(secret)).toBeNull()
    expect(existsSync(file)).toBe(false)
  })
})

describe('签发失败后删不掉本次的文件（D3）', () => {
  const cases: {
    name: string
    fs: (home: string) => Partial<TokenFs>
    left: (home: string) => RegExp
  }[] = [
    {
      name: '临时文件写了一半',
      fs: () => ({ open: halfWrite }),
      left: () => /\/credentials\/\.tok_[0-9a-f]{12}\.tmp$/,
    },
    {
      name: '改名出错',
      fs: () => ({
        rename: (async (from: string, to: string) => {
          if (isCredTmp(from)) throw Object.assign(new Error('EIO'), { code: 'EIO' })
          return fsRename(from, to)
        }) as typeof fsRename,
      }),
      left: () => /\/credentials\/\.tok_[0-9a-f]{12}\.tmp$/,
    },
    {
      name: '登记表写入出错',
      fs: (home) => ({
        writeFile: (async (p: string, ...rest: unknown[]) => {
          if (isRegistryTmp(home)(p)) throw Object.assign(new Error('EROFS'), { code: 'EROFS' })
          return (fsWrite as (...a: unknown[]) => Promise<void>)(p, ...rest)
        }) as typeof fsWrite,
      }),
      left: () => /\/credentials\/tok_[0-9a-f]{12}\.token$/,
    },
  ]
  for (const c of cases) {
    test(`${c.name}且删不掉：仍是 credential_not_issued，写明没删掉的准确路径、不带系统错误原文；恢复后重启清理干净`, async () => {
      const home = await seeded()
      const stuck = stuckUnlink()
      const { svc, tokens } = await service(home, { ...c.fs(home), unlink: stuck.unlink })
      const r = await svc.issueCredential('helper', {})
      expect(stuck.refused).toHaveLength(1)
      const path = stuck.refused[0] as string
      expect(path).toMatch(c.left(home))
      expect(r).toMatchObject({
        ok: false,
        error: { code: 'credential_not_issued', details: { files_not_removed: [path] } },
      })
      if (!r.ok) {
        expect(r.error.message).toStartWith('凭据未签发')
        expect(r.error.message).toContain(
          `登记表没有新增记录。以下文件没能删除，请先手动删除，再重试。\n${path}`,
        )
        expect(r.error.message).not.toContain('可以直接重试')
        expect(r.error.message).not.toContain('EACCES')
        expect(r.error.message).not.toContain('permission denied')
      }
      expect(existsSync(path)).toBe(true)
      expect(tokens.list()).toEqual([])
      expect(registryRecords(home)).toEqual([])
      // 遗留文件认不出；恢复后重启，启动清理把它删掉。
      const secret = readFileSync(path, 'utf8').trim()
      if (secret.startsWith('fhr_')) expect(tokens.authenticate(secret)).toBeNull()
      const { tokens: restarted } = await service(home)
      expect(credFiles(home)).toEqual([])
      expect(restarted.list()).toEqual([])
    })
  }
})

describe('登记表与角色接口的自由文本（D3）', () => {
  /** 带占位文字的备注：注册一个把"周报工具标记"换成"占位"的已知值替换。 */
  function withPlaceholder() {
    cleanups.push(registerKnownSecrets((t) => t.replaceAll('周报工具标记', '占位')))
  }
  const fakeRoleSecret = () => ['fhr', 'Q'.repeat(43)].join('_')

  test('角色凭据：带占位文字与形如凭据的备注在登记表文件、签发结果、再次列出、重启后都是遮蔽后的值；普通备注原样', async () => {
    withPlaceholder()
    const home = await seeded()
    const leaked = fakeRoleSecret()
    const { svc } = await service(home)
    const a = must(await svc.issueCredential('helper', { note: '给周报工具标记用' }))
    const b = must(await svc.issueCredential('helper', { note: `误贴 ${leaked} 了` }))
    const c = must(await svc.issueCredential('helper', { note: '给 claude 用' }))
    expect(a.credential.note).toBe('给占位用')
    expect(b.credential.note).toBe('误贴 [REDACTED:raindown-role-credential] 了')
    expect(c.credential.note).toBe('给 claude 用')
    const expected = ['给占位用', '误贴 [REDACTED:raindown-role-credential] 了', '给 claude 用']
    expect(registryRecords(home).map((r) => r.note)).toEqual(expected)
    expect(must(await svc.show('helper')).credentials.map((x) => x.note)).toEqual(expected)
    const { svc: svc2, tokens: restarted } = await service(home)
    expect(must(await svc2.show('helper')).credentials.map((x) => x.note)).toEqual(expected)
    expect(restarted.list().map((x) => x.note)).toEqual(expected)
    for (const text of [
      registryText(home),
      JSON.stringify([a, b, c]),
      JSON.stringify(must(await svc2.show('helper'))),
    ]) {
      expect(text).not.toContain(leaked)
      expect(text).not.toContain('周报工具标记')
    }
  })

  test('角色显示名（新建、修改）同样处理：角色文件与列出都是遮蔽后的值，普通名字原样', async () => {
    withPlaceholder()
    const home = await seeded()
    const { svc } = await service(home)
    const added = must(
      await svc.add({
        id: 'weekly',
        name: '周报工具标记',
        kind: 'automated',
        workspaces: ['ws/demo'],
      }),
    )
    expect(added.role.name).toBe('占位')
    const file = join(raindownPaths(home).config, 'principals', 'weekly.yaml')
    expect(readFileSync(file, 'utf8')).toContain('name: 占位')
    must(await svc.edit('weekly', { name: '周报工具标记二号' }))
    expect(must(await svc.show('weekly')).role.role?.name).toBe('占位二号')
    expect(readFileSync(file, 'utf8')).not.toContain('周报工具标记')
    must(await svc.edit('weekly', { name: '周报机器人' }))
    expect(must(await svc.show('weekly')).role.role?.name).toBe('周报机器人')
  })

  test('手写的角色文件经中枢只改领取时长：合并后的显示名也遮蔽，修改结果、工作区文件、提交内容、再次查看都是替换后的值', async () => {
    withPlaceholder()
    const home = await seeded()
    // 手写、还没提交的角色文件。
    writePrincipal(home, 'scribe', { name: '周报工具标记', kind: 'automated' })
    const { svc } = await service(home)
    const edited = must(await svc.edit('scribe', { claim_minutes: 60 }))
    expect(edited.role).toMatchObject({ name: '占位', claim_minutes: 60 })
    const config = raindownPaths(home).config
    const file = join(config, 'principals', 'scribe.yaml')
    const committed = execFileSync('git', ['show', 'HEAD:principals/scribe.yaml'], {
      cwd: config,
      encoding: 'utf8',
    })
    for (const text of [readFileSync(file, 'utf8'), committed]) {
      expect(text).toContain('name: 占位')
      expect(text).not.toContain('周报工具标记')
    }
    expect(must(await svc.show('scribe')).role.role?.name).toBe('占位')
  })

  test('错误文字里回显的角色标识按展示文本遮蔽：查看、签发、新建三次错误都是替换后的内容', async () => {
    withPlaceholder()
    const home = await seeded()
    const { svc } = await service(home)
    const errors = [
      await svc.show('周报工具标记'),
      await svc.issueCredential('周报工具标记', {}),
      await svc.add({ id: '周报工具标记', name: '助手', kind: 'human', workspaces: ['ws/demo'] }),
    ]
    expect(errors.map((r) => (r.ok ? 'ok' : r.error.code))).toEqual([
      'role_not_found',
      'role_not_found',
      'invalid_role',
    ])
    for (const r of errors) {
      if (r.ok) continue
      expect(r.error.message).toContain('占位')
      expect(r.error.message).not.toContain('周报工具标记')
    }
  })

  test('显示名遮蔽后长度不合格：说明是遮蔽造成的、不附原名；本来就超长的名字沿用原提示', async () => {
    // 把"标记"换成很长的替换文字，使 4 个字的名字遮蔽后超过 40 个字。
    cleanups.push(registerKnownSecrets((t) => t.replaceAll('标记', '替'.repeat(60))))
    const home = await seeded()
    const { svc } = await service(home)
    const r = await svc.add({
      id: 'long',
      name: '周报标记',
      kind: 'human',
      workspaces: ['ws/demo'],
    })
    expect(r).toMatchObject({ ok: false, error: { code: 'invalid_role' } })
    if (!r.ok) {
      expect(r.error.message).toContain(
        '显示名中疑似密钥的部分已被遮蔽，处理后须为 1–40 个字。请换一个不含密钥的名字。',
      )
      expect(r.error.message).not.toContain('周报标记')
    }
    const plain = await svc.add({
      id: 'long',
      name: '长'.repeat(41),
      kind: 'human',
      workspaces: ['ws/demo'],
    })
    expect(plain).toMatchObject({ ok: false, error: { code: 'invalid_role' } })
    if (!plain.ok) {
      expect(plain.error.message).toContain('显示名要 1–40 个字')
      expect(plain.error.message).not.toContain('已被遮蔽')
    }
  })

  test('普通令牌（hub token issue）的备注同样处理', async () => {
    withPlaceholder()
    const home = await seeded()
    const leaked = fakeRoleSecret()
    const { tokens } = await service(home)
    const a = must(await tokens.issue({ actor: 'node:mini', note: '周报工具标记' }))
    const b = must(await tokens.issue({ actor: 'node:mini', note: leaked }))
    const c = must(await tokens.issue({ actor: 'node:mini', note: '机房那台' }))
    const expected = ['占位', '[REDACTED:raindown-role-credential]', '机房那台']
    expect([a, b, c].map((x) => x.token.note)).toEqual(expected)
    expect(registryRecords(home).map((r) => r.note)).toEqual(expected)
    expect(tokens.list().map((x) => x.note)).toEqual(expected)
    const { tokens: restarted } = await service(home)
    expect(restarted.list().map((x) => x.note)).toEqual(expected)
    expect(registryText(home)).not.toContain(leaked)
  })
})

describe('签发与类别依据共用同一条写入队列（D2、D3）', () => {
  test('同时签发两份、同时改类别：不会出现两种类别的签发记录', async () => {
    const home = await seeded()
    const { svc, tokens } = await service(home)
    const results = await Promise.all([
      svc.issueCredential('bot', {}),
      svc.edit('bot', { kind: 'human' }),
      svc.issueCredential('bot', {}),
    ])
    const kinds = new Set(tokens.roleCredentials('bot').map((c) => c.role?.kind))
    expect(kinds.size).toBe(1)
    // 第一份按 automated 签发后，改类别被拒，第二份照常 automated。
    expect(results.map((r) => r.ok)).toEqual([true, false, true])
    expect([...kinds]).toEqual(['automated'])
  })
})
