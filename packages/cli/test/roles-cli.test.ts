import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Result, raindownPaths } from '@raindown/core'
import { type RunningHub, runHub } from '@raindown/hub'
import {
  commitPrincipals,
  credId,
  principalPath,
  roleRecord,
  roleSecret,
  writeCredentialFile,
  writePrincipal,
  writeRegistry,
} from '../../hub/test/roles-fixtures.ts'
import { initTempHome } from '../../mcp/test/helpers.ts'
import { hubTokenRevokeCommand } from '../src/commands/hub.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

/**
 * `raindown role list|show|add|edit|remove|credential revoke` 与 `raindown hub token revoke`
 * （add-role-claims 2.7、2.8）：真实中枢（随机端口）、临时 RAINDOWN_HOME；角色凭据由夹具写进登记表。
 */

useIsolatedEnv({ home: true })
let hub: RunningHub | undefined
const homes: string[] = []
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  for (const h of homes.splice(0)) rmSync(join(h, '..'), { recursive: true, force: true })
})

function data<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  return r.data
}
const cli = async (...argv: string[]) => {
  const r = await runCli([...argv, '--json'], commands)
  return { code: r.exitCode, doc: JSON.parse(r.stdout || r.stderr) }
}

/** 角色 helper（human，凭据 1、3）与 bot（automated，凭据 2）；起中枢并让命令行连上它。 */
async function setup() {
  const home = await initTempHome('raindown-roles-cli-')
  homes.push(home)
  writePrincipal(home, 'helper', { workspaces: ['ws/product-res'] })
  writePrincipal(home, 'bot', {
    name: '自动评审',
    kind: 'automated',
    workspaces: ['ws/product-res'],
  })
  commitPrincipals(home)
  writeRegistry(home, [
    roleRecord(1, 'helper', 'human'),
    roleRecord(2, 'bot', 'automated'),
    roleRecord(3, 'helper', 'human'),
  ])
  for (const n of [1, 2, 3]) writeCredentialFile(home, n)
  process.env.RAINDOWN_HOME = home
  hub = data(
    await runHub({ home, port: 0, logger: { info() {}, warn() {} }, secrets: { watch: false } }),
  )
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  const url = `http://127.0.0.1:${hub.port}`
  /** 这份角色凭据直连中枢还认不认（会话绑定接口）。 */
  const status = async (n: number) =>
    (await fetch(`${url}/v1/binding`, { headers: { Authorization: `Bearer ${roleSecret(n)}` } }))
      .status === 200
  return { home, status }
}

const registry = (home: string) =>
  (
    JSON.parse(readFileSync(join(raindownPaths(home).state, 'hub-tokens.json'), 'utf8')) as {
      tokens: { id: string; revoked_at: string | null }[]
    }
  ).tokens

describe('raindown role', () => {
  test('建、列出、查看、修改、删除', async () => {
    const { home } = await setup()
    const added = await cli(
      'role',
      'add',
      'writer',
      '--name',
      '写手',
      '--kind',
      'automated',
      '--workspace',
      'ws/product-res',
      '--workspace',
      'ws/xuanxue-saas',
    )
    expect(added.code).toBe(0)
    expect(added.doc.data.role).toMatchObject({
      id: 'writer',
      kind: 'automated',
      owner: 'user',
      workspaces: ['ws/product-res', 'ws/xuanxue-saas'],
    })
    expect(existsSync(principalPath(home, 'writer'))).toBe(true)

    const listed = await cli('role', 'list')
    expect(listed.doc.data.roles.map((r: { id: string }) => r.id).sort()).toEqual([
      'bot',
      'helper',
      'writer',
    ])
    const helper = listed.doc.data.roles.find((r: { id: string }) => r.id === 'helper')
    expect(helper.active_credentials).toBe(2)
    // 列表与详情都不含明文。
    expect(JSON.stringify(listed.doc)).not.toContain(roleSecret(1))

    const shown = await cli('role', 'show', 'helper')
    expect(shown.doc.data.credentials.map((c: { id: string }) => c.id)).toEqual([
      credId(1),
      credId(3),
    ])
    expect(JSON.stringify(shown.doc)).not.toContain(roleSecret(1))

    const edited = await cli('role', 'edit', 'writer', '--workspace', 'ws/product-res')
    expect(edited.code).toBe(0)
    expect(edited.doc.data).toMatchObject({
      role: { workspaces: ['ws/product-res'] },
      affected: [],
    })

    const human = await runCli(['role', 'show', 'helper'], commands)
    expect(human.exitCode).toBe(0)
    expect(human.stdout).toContain('helper')
    expect(human.stdout).not.toContain(roleSecret(1))

    const removed = await cli('role', 'remove', 'writer')
    expect(removed.code).toBe(0)
    expect(existsSync(principalPath(home, 'writer'))).toBe(false)
    expect((await cli('role', 'show', 'writer')).doc.error.code).toBe('role_not_found')
  }, 30_000)

  test('保留标识 invalid_role；不存在的项目 unknown_workspace；改成空 400', async () => {
    await setup()
    for (const id of ['user', 'supervisor', 'hub', 'scheduler', 'credential', 'trial', 'show']) {
      const r = await cli(
        'role',
        'add',
        id,
        '--name',
        'x',
        '--kind',
        'human',
        '--workspace',
        'ws/product-res',
      )
      expect([id, r.code, r.doc.error?.code]).toEqual([id, 1, 'invalid_role'])
    }
    const ws = await cli(
      'role',
      'add',
      'bot-x',
      '--name',
      'x',
      '--kind',
      'human',
      '--workspace',
      'ws/nope',
    )
    expect(ws.doc.error.code).toBe('unknown_workspace')
    const empty = await cli('role', 'edit', 'helper')
    expect(empty.code).not.toBe(0)
  }, 30_000)

  test('降级的身份：user_only，不发请求、不改文件', async () => {
    const { home } = await setup()
    const before = readFileSync(principalPath(home, 'helper'), 'utf8')
    for (const argv of [
      ['role', 'list'],
      ['role', 'show', 'helper'],
      ['role', 'edit', 'helper', '--name', '改名'],
      ['role', 'remove', 'helper'],
      ['role', 'credential', 'revoke', credId(1)],
    ]) {
      const r = await cli(...argv, '--actor', 'claude')
      expect([argv.join(' '), r.code, r.doc.error?.code]).toEqual([argv.join(' '), 1, 'user_only'])
    }
    expect(readFileSync(principalPath(home, 'helper'), 'utf8')).toBe(before)
    expect(registry(home).every((t) => t.revoked_at === null)).toBe(true)
  }, 30_000)
})

describe('撤销：命令行三个入口结果相同（D3）', () => {
  const entries: [string, string[]][] = [
    ['role credential revoke', ['role', 'credential', 'revoke', credId(1)]],
    ['hub token revoke', ['hub', 'token', 'revoke', credId(1)]],
  ]
  for (const [name, argv] of entries) {
    test(`${name}：登记表撤销、文件删掉、有效凭据少一份、直连 401`, async () => {
      const { home, status } = await setup()
      expect(await status(1)).toBe(true)
      const r = await cli(...argv)
      expect(r.code).toBe(0)
      expect(registry(home).find((t) => t.id === credId(1))?.revoked_at).not.toBeNull()
      expect(existsSync(join(raindownPaths(home).state, 'credentials', `${credId(1)}.token`))).toBe(
        false,
      )
      const shown = await cli('role', 'show', 'helper')
      expect(shown.doc.data.role.active_credentials).toBe(1)
      expect(
        shown.doc.data.credentials.find((c: { id: string }) => c.id === credId(1)),
      ).toMatchObject({ file: null })
      expect(await status(1)).toBe(false)
      expect(await status(3)).toBe(true)
    }, 30_000)
  }

  test('role remove：全部凭据撤销、文件删掉、角色文件删掉；别的角色照常', async () => {
    const { home, status } = await setup()
    const r = await cli('role', 'remove', 'helper')
    expect(r.code).toBe(0)
    expect(r.doc.data.revoked).toEqual([credId(1), credId(3)])
    for (const n of [1, 3]) {
      expect(registry(home).find((t) => t.id === credId(n))?.revoked_at).not.toBeNull()
      expect(await status(n)).toBe(false)
    }
    expect(existsSync(principalPath(home, 'helper'))).toBe(false)
    expect(await status(2)).toBe(true)
  }, 30_000)

  test('hub token issue 不能签发 role:* 身份', async () => {
    const { home } = await setup()
    const before = registry(home).length
    for (const actor of ['role:helper', 'ROLE:helper']) {
      for (const extra of [[], ['--remote']]) {
        const r = await cli('hub', 'token', 'issue', actor, ...extra)
        expect(r.doc).toMatchObject({ ok: false, error: { code: 'invalid_arguments' } })
      }
    }
    expect(registry(home)).toHaveLength(before)
  }, 30_000)
})

describe('收回能力与输出（D2、D3）', () => {
  test('role edit --clear-can 把能力清空；省略 --can 时保持不变；和 --can 一起用是用法错误', async () => {
    await setup()
    const granted = await cli('role', 'edit', 'helper', '--can', 'task_create')
    expect(granted.doc.data.role.can).toEqual(['task_create'])
    const renamed = await cli('role', 'edit', 'helper', '--name', '只改名字')
    expect(renamed.doc.data.role).toMatchObject({ name: '只改名字', can: ['task_create'] })
    const cleared = await cli('role', 'edit', 'helper', '--clear-can')
    expect(cleared.code).toBe(0)
    expect(cleared.doc.data.role.can).toEqual([])
    const both = await cli('role', 'edit', 'helper', '--clear-can', '--can', 'task_create')
    expect([both.code, both.doc.error?.code]).toEqual([2, 'invalid_arguments'])
    expect((await cli('role', 'show', 'helper')).doc.data.role.role.can).toEqual([])
  }, 30_000)

  test('角色手改增加能力后 --clear-can 恢复已提交的版本', async () => {
    const { home } = await setup()
    expect((await cli('role', 'edit', 'helper', '--name', '已提交')).code).toBe(0)
    const p = principalPath(home, 'helper')
    const original = readFileSync(p, 'utf8')
    writeFileSync(p, original.replace('can: []', 'can: [task_create]'))
    expect((await cli('role', 'show', 'helper')).doc.data.role.role.can).toEqual(['task_create'])
    const r = await cli('role', 'edit', 'helper', '--clear-can')
    expect([r.code, r.doc.error?.code]).toEqual([0, undefined])
    expect(readFileSync(p, 'utf8')).toBe(original)
    expect((await cli('role', 'show', 'helper')).doc.data.role.role.can).toEqual([])
  }, 30_000)

  test('role remove 有凭据文件删不掉时，命令行列出这些文件', async () => {
    const { home } = await setup()
    const stuck = join(raindownPaths(home).state, 'credentials', `${credId(3)}.token`)
    rmSync(stuck)
    mkdirSync(join(stuck, 'x'), { recursive: true })
    const r = await runCli(['role', 'remove', 'helper'], commands)
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('凭据已全部撤销。以下凭据文件没能删除，请手动删除它们。')
    expect(r.stdout).toContain(stuck)
    const json = await cli('role', 'remove', 'bot')
    expect(json.doc.data.files_not_removed).toEqual([])
  }, 30_000)

  test('hub token revoke 撤角色凭据时带 affected，撤普通令牌时输出不变', async () => {
    await setup()
    const role = await cli('hub', 'token', 'revoke', credId(2))
    expect(role.doc.data.affected).toEqual([])
    const text = hubTokenRevokeCommand.human?.({
      ...role.doc.data,
      affected: [
        {
          group: 'assigned',
          actions: ['change_assignee'],
          tasks: [{ id: 't_asg', goal: '写周报', status: 'queued', due_at: null }],
        },
      ],
    })
    expect(text).toContain('指给它的待领（可以改派）')
    expect(text).toContain('t_asg 写周报')
    const issued = await cli('hub', 'token', 'issue', 'node:n1')
    const plain = await cli('hub', 'token', 'revoke', issued.doc.data.token.id)
    expect(Object.keys(plain.doc.data)).toEqual(['token'])
  }, 30_000)
})

describe('命令清单（本节没有签发命令）', () => {
  // 第 6 节加了试单的两个命令；签发命令仍然没有（9B 才加）。
  test('角色与令牌相关的命令只有这十一个', () => {
    const names = commands
      .map((c) => c.name)
      .filter((n) => /^(role|hub token)\b/.test(n))
      .sort()
    expect(names).toEqual(
      [
        'hub token issue',
        'hub token list',
        'hub token revoke',
        'role add',
        'role credential revoke',
        'role edit',
        'role list',
        'role remove',
        'role show',
        'role trial show',
        'role trial start',
      ].sort(),
    )
    expect(commands.map((c) => c.name).filter((n) => /credential issue/.test(n))).toEqual([])
    // 全部命令里名字带 trial 的恰好是试单这两个，没有别的入口。
    expect(
      commands
        .map((c) => c.name)
        .filter((n) => /trial/.test(n))
        .sort(),
    ).toEqual(['role trial show', 'role trial start'])
  })
})
