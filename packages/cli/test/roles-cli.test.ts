import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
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
async function setup(o: { logs?: unknown[][] } = {}) {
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
  const keep = (...args: unknown[]) => void o.logs?.push(args)
  hub = data(
    await runHub({ home, port: 0, logger: { info: keep, warn: keep }, secrets: { watch: false } }),
  )
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  const url = `http://127.0.0.1:${hub.port}`
  /** 这份角色凭据直连中枢还认不认（会话绑定接口）。 */
  const status = async (n: number) =>
    (await fetch(`${url}/v1/binding`, { headers: { Authorization: `Bearer ${roleSecret(n)}` } }))
      .status === 200
  return { home, status, url }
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
    // 签发已不接受 --remote（add-bot-access D5），这里只验身份本身被拒。
    for (const actor of ['role:helper', 'ROLE:helper']) {
      const r = await cli('hub', 'token', 'issue', actor)
      expect(r.doc).toMatchObject({ ok: false, error: { code: 'invalid_arguments' } })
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

  test('role add --reads-external 写进文件；role edit --reads-external false 与加"建任务"都是 invalid_role，文件不变', async () => {
    const { home } = await setup()
    const added = await cli(
      'role',
      'add',
      'feed-reader',
      '--name',
      '读源',
      '--kind',
      'automated',
      '--workspace',
      'ws/product-res',
      '--reads-external',
    )
    expect([added.code, added.doc.data?.role?.reads_external]).toEqual([0, true])
    const p = principalPath(home, 'feed-reader')
    const original = readFileSync(p, 'utf8')
    expect(original.includes('reads_external: true')).toBe(true)
    const flip = await cli('role', 'edit', 'feed-reader', '--reads-external', 'false')
    expect([flip.code, flip.doc.error?.code]).toEqual([1, 'invalid_role'])
    expect(JSON.stringify(flip.doc.error).includes('要换就新建一个角色')).toBe(true)
    const act = await cli('role', 'edit', 'feed-reader', '--can', 'task_create')
    expect([act.code, act.doc.error?.code]).toEqual([1, 'invalid_role'])
    expect(readFileSync(p, 'utf8')).toBe(original)
    // 普通角色的查看结果里没有这一项为真。
    expect((await cli('role', 'show', 'helper')).doc.data.role.role.reads_external).toBe(false)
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

describe('命令清单', () => {
  // 第 6 节加了试单的两个命令；第 9B 节加了签发与生成配置；add-bot-access 3B-1 加了试一次叫醒。
  test('角色与令牌相关的命令只有这十四个；签发角色凭据的只有 role credential issue，签发接入密钥的只有 source key issue', () => {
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
        'role config',
        'role credential issue',
        'role credential revoke',
        'role edit',
        'role list',
        'role remove',
        'role show',
        'role trial show',
        'role trial start',
        'role wake',
      ].sort(),
    )
    expect(
      commands
        .map((c) => c.name)
        .filter((n) => /\bissue\b/.test(n))
        .sort(),
    ).toEqual(['hub token issue', 'role credential issue', 'source key issue'])
    // 全部命令里名字带 trial 的恰好是试单这两个，没有别的入口。
    expect(
      commands
        .map((c) => c.name)
        .filter((n) => /trial/.test(n))
        .sort(),
    ).toEqual(['role trial show', 'role trial start'])
  })
})

// ---------------------------------------------------------------------------
// 签发与生成配置（add-role-claims 第 9B 节）
// ---------------------------------------------------------------------------

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const human = async (...argv: string[]) => {
  const r = await runCli(argv, commands)
  return { code: r.exitCode, text: `${r.stdout}${r.stderr}` }
}

/** 目录下全部文件的路径与内容（看生成配置时有没有写文件）。 */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else out[p] = readFileSync(p, 'utf8')
    }
  }
  walk(root)
  return out
}

describe('raindown role credential issue（D3）', () => {
  test('输出编号与文件路径，不显示明文；文件 0600；role show 标明代交凭据、列出路径；登记表身份 role:helper、类别 human、代交为真', async () => {
    const { home, url } = await setup()
    const text = await human('role', 'credential', 'issue', 'helper', '--note', '给 claude 用')
    expect(text.code).toBe(0)
    const issued = registry(home).at(-1) as unknown as {
      id: string
      actor: string
      sha256: string
      role: unknown
      note: string
    }
    expect(issued).toMatchObject({
      actor: 'role:helper',
      note: '给 claude 用',
      role: { id: 'helper', kind: 'human', delegate: true },
    })
    const file = join(raindownPaths(home).state, 'credentials', `${issued.id}.token`)
    const secret = readFileSync(file, 'utf8').trim()
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(text.text).toContain(issued.id)
    expect(text.text).toContain(file)
    expect(text.text).toContain('代交凭据')
    const json = await cli('role', 'credential', 'issue', 'bot')
    expect(json.code).toBe(0)
    expect(Object.keys(json.doc.data).sort()).toEqual(['credential', 'role'])
    expect(json.doc.data.credential).toMatchObject({ kind: 'automated', delegate: false })
    const shown = await human('role', 'show', 'helper')
    expect(shown.text).toContain(`${issued.id}  代交凭据  有效`)
    expect(shown.text).toContain(`文件 ${file}`)
    for (const out of [text.text, JSON.stringify(json.doc), shown.text]) {
      expect(out).not.toContain(secret)
      expect(out).not.toContain(issued.sha256)
    }
    // 明文确实是这份凭据。
    const res = await fetch(`${url}/v1/binding`, { headers: { Authorization: `Bearer ${secret}` } })
    expect(res.status).toBe(200)
  }, 30_000)

  test('用这次签发的实际明文和实际摘要去搜：命令行输出、中枢日志、失败响应、结构化返回、账本都搜不到；明文只在接口的那一次响应和凭据文件里', async () => {
    const logs: unknown[][] = []
    const { home, url } = await setup({ logs })
    const user = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
    const outputs: Record<string, string> = {}
    const call = async (label: string, path: string, token: string, body?: unknown) => {
      const res = await fetch(`${url}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      outputs[label] = `${res.status} ${await res.text()}`
      return JSON.parse(outputs[label].slice(4))
    }
    // 1) 经命令行签发（人读与 JSON 两种输出）。
    outputs.cliIssue = (await human('role', 'credential', 'issue', 'helper')).text
    const viaCli = registry(home).at(-1) as unknown as { id: string; sha256: string }
    const cliSecret = readFileSync(
      join(raindownPaths(home).state, 'credentials', `${viaCli.id}.token`),
      'utf8',
    ).trim()
    outputs.cliIssueJson = JSON.stringify((await cli('role', 'credential', 'issue', 'bot')).doc)
    const viaJson = registry(home).at(-1) as unknown as { id: string; sha256: string }
    const jsonSecret = readFileSync(
      join(raindownPaths(home).state, 'credentials', `${viaJson.id}.token`),
      'utf8',
    ).trim()
    expect([viaJson.sha256, sha256(jsonSecret)]).toEqual([sha256(jsonSecret), viaJson.sha256])
    expect(outputs.cliIssueJson).toContain(viaJson.id)
    // 2) 经接口签发：这一次响应里有明文。
    const issued = await call('issue', '/v1/roles/helper/credentials', user, { note: '接口' })
    const secret = issued.data.secret as string
    const id = issued.data.credential.id as string
    const digest = sha256(secret)
    expect(registry(home).find((t) => t.id === id)).toBeDefined()
    // 3) 用这份凭据干活、出错：领取一张任务、调一个不给角色的接口、声明别的身份。
    const task = await call('newTask', '/v1/delivery-tasks', user, {
      goal: '整理周报',
      workspace: 'ws/product-res',
    })
    const taskId = task.data.task.id as string
    await call('claim', `/v1/tasks/${taskId}/claim`, secret, {})
    await call('denied', '/v1/hub/tokens', secret)
    const mismatch = await fetch(`${url}/v1/tasks`, {
      headers: { Authorization: `Bearer ${secret}`, 'X-Raindown-Actor': 'user' },
    })
    outputs.mismatch = `${mismatch.status} ${await mismatch.text()}`
    // 签发失败的三种报错：类别不符、角色文件有问题、写盘失败（state 目录不可写，登记表写不进去）。
    const botFile = readFileSync(principalPath(home, 'bot'), 'utf8')
    writeFileSync(principalPath(home, 'bot'), botFile.replace('kind: automated', 'kind: human'))
    outputs.kindMismatch = (await human('role', 'credential', 'issue', 'bot')).text
    writeFileSync(principalPath(home, 'bot'), 'name: x\nkind: robot\n')
    outputs.badRole = (await human('role', 'credential', 'issue', 'bot')).text
    const state = raindownPaths(home).state
    chmodSync(state, 0o500)
    try {
      outputs.writeFail = (await human('role', 'credential', 'issue', 'helper')).text
    } finally {
      chmodSync(state, 0o700)
    }
    // 4) 各种列出与查看。
    outputs.show = (await human('role', 'show', 'helper')).text
    outputs.showJson = JSON.stringify((await cli('role', 'show', 'helper')).doc)
    outputs.list = (await human('role', 'list')).text
    outputs.listJson = JSON.stringify((await cli('role', 'list')).doc)
    outputs.tokens = (await human('hub', 'token', 'list')).text
    outputs.tokensJson = JSON.stringify((await cli('hub', 'token', 'list')).doc)
    outputs.taskShow = JSON.stringify((await cli('task', 'show', taskId)).doc)
    await call('detail', `/v1/tasks/${taskId}`, user)
    await call('roleShow', '/v1/roles/helper', user)
    await call('binding', '/v1/binding', secret)
    // 5) 撤销后再用旧值。
    outputs.revoke = (await human('role', 'credential', 'revoke', id)).text
    await call('revoked', '/v1/tasks', secret)
    expect(outputs.revoked).toStartWith('401 ')
    await hub?.stop()
    hub = undefined
    outputs.logs = JSON.stringify(logs)
    const ledger = readFileSync(raindownPaths(home).ledgerDb).toString('latin1')
    // 明文只在签发那一次的响应里；摘要不出现在任何对外输出里。
    for (const [label, out] of Object.entries(outputs)) {
      expect([label, out.includes(secret)]).toEqual([label, label === 'issue'])
      expect([label, out.includes(digest)]).toEqual([label, false])
      for (const [s, d] of [
        [cliSecret, viaCli.sha256],
        [jsonSecret, viaJson.sha256],
      ] as const) {
        expect([label, out.includes(s), out.includes(d)]).toEqual([label, false, false])
      }
    }
    for (const s of [secret, digest, cliSecret, viaCli.sha256, jsonSecret, viaJson.sha256])
      expect(ledger.includes(s)).toBe(false)
    // 中枢确实收到并处理了这些请求（不是因为没调用才搜不到）。
    expect(outputs.claim).toStartWith('200 ')
    expect(outputs.denied).toStartWith('403 ')
    expect(outputs.mismatch).toStartWith('403 ')
    expect(outputs.detail).toContain(id)
    expect(outputs.kindMismatch).toContain('role_kind_immutable')
    expect(outputs.badRole).toContain('invalid_role')
    expect(outputs.writeFail).toContain('credential_not_issued')
    expect(outputs.writeFail).toContain('没能写进登记表')
  }, 60_000)
})

describe('命令行解析（第 9B 节）', () => {
  test('角色标识与子命令名相同：新建被拒，签发、生成配置、跑试单都找不到这个角色，不留文件', async () => {
    const { home } = await setup()
    const before = registry(home).length
    for (const id of ['credential', 'trial', 'show', 'config', 'issue']) {
      if (id !== 'issue') {
        const add = await cli(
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
        expect([id, add.code, add.doc.error?.code]).toEqual([id, 1, 'invalid_role'])
      }
      for (const argv of [
        ['role', 'credential', 'issue', id],
        ['role', 'config', id, '--tool', 'claude', '--credential-file', '/tmp/x.token'],
        ['role', 'trial', 'start', id],
        ['role', 'show', id],
      ]) {
        const r = await cli(...argv)
        expect([argv.join(' '), r.code, r.doc.error?.code]).toEqual([
          argv.join(' '),
          1,
          'role_not_found',
        ])
      }
    }
    expect(registry(home)).toHaveLength(before)
    expect(existsSync(principalPath(home, 'credential'))).toBe(false)
  }, 60_000)

  test('role trial show <id> <run> 不被当成 role show：取到的是这一轮试单', async () => {
    await setup()
    const started = await cli('role', 'trial', 'start', 'helper')
    expect(started.code).toBe(0)
    const run = started.doc.data.run_id as string
    const shown = await cli('role', 'trial', 'show', 'helper', run)
    expect(shown.code).toBe(0)
    expect(shown.doc.data).toMatchObject({ role: 'helper', run_id: run })
    // 角色标识恰好是 trial 时也不会走到 role show（trial 不是合法标识，说明找不到角色）。
    const odd = await cli('role', 'trial', 'show', 'trial', run)
    expect(odd.doc.error?.code).toBe('not_found')
  }, 30_000)

  test('重复的项目参数：新建、修改都按 invalid_role 拒绝，角色文件不变', async () => {
    const { home } = await setup()
    const dup = await cli(
      'role',
      'add',
      'dup-ws',
      '--name',
      'x',
      '--kind',
      'human',
      '--workspace',
      'ws/product-res',
      '--workspace',
      'ws/product-res',
    )
    expect([dup.code, dup.doc.error?.code]).toEqual([1, 'invalid_role'])
    expect(JSON.stringify(dup.doc.error.details)).toContain('workspaces')
    expect(existsSync(principalPath(home, 'dup-ws'))).toBe(false)
    const before = readFileSync(principalPath(home, 'helper'), 'utf8')
    const edit = await cli(
      'role',
      'edit',
      'helper',
      '--workspace',
      'ws/xuanxue-saas',
      '--workspace',
      'ws/xuanxue-saas',
    )
    expect([edit.code, edit.doc.error?.code]).toEqual([1, 'invalid_role'])
    expect(readFileSync(principalPath(home, 'helper'), 'utf8')).toBe(before)
  }, 30_000)

  test('凭据文件路径带空格与引号：生成的三种配置里原样出现、各自正确转义；相对路径按当前目录补全', async () => {
    await setup()
    const path = `/tmp/raindown dir/it's "q".token`
    const claude = await cli(
      'role',
      'config',
      'helper',
      '--tool',
      'claude',
      '--credential-file',
      path,
    )
    expect(claude.code).toBe(0)
    const mcp = JSON.parse(claude.doc.data.blocks[0].text)
    expect(mcp.mcpServers.raindown.env.RAINDOWN_HUB_TOKEN_FILE).toBe(path)
    const agy = await cli('role', 'config', 'helper', '--tool', 'agy', '--credential-file', path)
    expect(
      JSON.parse(agy.doc.data.blocks[0].text).mcpServers.raindown.env.RAINDOWN_HUB_TOKEN_FILE,
    ).toBe(path)
    const codex = await cli(
      'role',
      'config',
      'helper',
      '--tool',
      'codex',
      '--credential-file',
      path,
    )
    const blocks = codex.doc.data.blocks as { language: string; text: string }[]
    expect(blocks.find((b) => b.language === 'toml')?.text).toContain(
      `RAINDOWN_HUB_TOKEN_FILE = "/tmp/raindown dir/it's \\"q\\".token"`,
    )
    expect(blocks.find((b) => b.language === 'sh')?.text).toContain(
      `RAINDOWN_HUB_TOKEN_FILE="/tmp/raindown dir/it'\\''s \\"q\\".token"`,
    )
    const relative = await cli(
      'role',
      'config',
      'helper',
      '--tool',
      'claude',
      '--credential-file',
      'a b.token',
    )
    expect(
      JSON.parse(relative.doc.data.blocks[0].text).mcpServers.raindown.env.RAINDOWN_HUB_TOKEN_FILE,
    ).toBe(join(process.cwd(), 'a b.token'))
  }, 30_000)
})

describe('raindown role config（D14）', () => {
  test('三种工具：按角色开了的能力列工具（六个 / 七个），以 mcp --role 启动；在只读目录里运行，不写任何文件', async () => {
    const { home } = await setup()
    expect((await cli('role', 'edit', 'bot', '--can', 'task_create')).code).toBe(0)
    const ro = mkdtempSync(join(tmpdir(), 'raindown-role-config-ro-'))
    homes.push(join(ro, 'x'))
    const fakeHome = join(ro, 'home')
    mkdirSync(fakeHome)
    const cwd = process.cwd()
    const savedHome = process.env.HOME
    chmodSync(fakeHome, 0o500)
    chmodSync(ro, 0o500)
    const before = { ro: tree(ro), data: tree(home) }
    try {
      process.chdir(ro)
      process.env.HOME = fakeHome
      for (const tool of ['claude', 'codex', 'agy']) {
        for (const [id, count] of [
          ['helper', 6],
          ['bot', 7],
        ] as const) {
          const r = await cli(
            'role',
            'config',
            id,
            '--tool',
            tool,
            '--credential-file',
            '/tmp/c.token',
          )
          expect([tool, id, r.code]).toEqual([tool, id, 0])
          expect([tool, id, r.doc.data.tools.length]).toEqual([tool, id, count])
          expect(r.doc.data.blocks[0].text).toContain('"--role"')
          const text = await human(
            'role',
            'config',
            id,
            '--tool',
            tool,
            '--credential-file',
            '/tmp/c.token',
          )
          expect(text.text).toContain(`--role`)
        }
      }
      const claude = await cli(
        'role',
        'config',
        'bot',
        '--tool',
        'claude',
        '--credential-file',
        '/tmp/c.token',
      )
      const allow = JSON.parse(claude.doc.data.blocks[1].text).permissions.allow as string[]
      expect(allow).toHaveLength(7)
      expect(allow.at(-1)).toBe('mcp__raindown__task_create')
      const args = JSON.parse(claude.doc.data.blocks[0].text).mcpServers.raindown.args as string[]
      expect(args.slice(-3)).toEqual(['mcp', '--role', 'bot'])
      expect(args[0]).toEndWith(join('packages', 'cli', 'src', 'main.ts'))
      expect(existsSync(args[0] as string)).toBe(true)
    } finally {
      process.chdir(cwd)
      process.env.HOME = savedHome
      chmodSync(ro, 0o700)
      chmodSync(fakeHome, 0o700)
    }
    expect(tree(ro)).toEqual(before.ro)
    // 数据目录里只有中枢自己的运行文件可能变化：配置、凭据目录不变。
    const keyed = (t: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(t).filter(([p]) => p.includes('/config/') || p.includes('/credentials/')),
      )
    expect(keyed(tree(home))).toEqual(keyed(before.data))
  }, 60_000)

  test('服务名不合规：用法错误，不生成配置；非本人 user_only；角色文件有问题 invalid_role', async () => {
    const { home } = await setup()
    const bad = await cli(
      'role',
      'config',
      'helper',
      '--tool',
      'claude',
      '--service',
      'raindown-helper.v2',
      '--credential-file',
      '/tmp/c.token',
    )
    expect([bad.code, bad.doc.error?.code]).toEqual([2, 'invalid_arguments'])
    expect(bad.doc.error.message).toBe(
      '服务名只能用小写字母、数字和下划线，以字母开头，不超过 16 个字符',
    )
    const other = await cli(
      'role',
      'config',
      'helper',
      '--tool',
      'codex',
      '--credential-file',
      '/tmp/c.token',
      '--actor',
      'claude',
    )
    expect([other.code, other.doc.error?.code]).toEqual([1, 'user_only'])
    writeFileSync(principalPath(home, 'bot'), 'name: x\nkind: robot\n')
    const broken = await cli(
      'role',
      'config',
      'bot',
      '--tool',
      'agy',
      '--credential-file',
      '/tmp/c.token',
    )
    expect(broken.doc.error?.code).toBe('invalid_role')
    const unknownTool = await cli(
      'role',
      'config',
      'helper',
      '--tool',
      'cursor',
      '--credential-file',
      '/tmp/c.token',
    )
    expect(unknownTool.code).toBe(2)
  }, 30_000)
})

describe('raindown ws create（add-workspace-create）', () => {
  test('本人建好后 role add 能用它；写错逐项说明；AI 身份被拒；role add 指向新命令', async () => {
    const { home } = await setup()
    const repo = join(home, '..', 'shop')
    mkdirSync(repo)
    const nowhere = await cli(
      ...['role', 'add', 'clerk', '--name', '店员', '--kind', 'human', '--workspace', 'ws/shop'],
    )
    expect(nowhere.doc.error.code).toBe('unknown_workspace')
    expect(nowhere.doc.error.message).toContain('raindown ws create')
    const args = ['ws', 'create', 'shop', '--name', '小店', '--description', '卖东西']
    const file = join(raindownPaths(home).workspaces, 'shop.yaml')
    const bad = await cli(...args, '--repo', 'work/shop')
    expect([bad.code, bad.doc.error.code]).toEqual([1, 'invalid_workspace'])
    expect(bad.doc.error.message).toContain('仓库路径：“work/shop” 不是完整路径')
    const agent = await cli(...args, '--repo', repo, '--actor', 'codex')
    expect([agent.code, agent.doc.error.code]).toEqual([1, 'user_only'])
    expect(existsSync(file)).toBe(false)
    const human = await runCli([...args, '--repo', repo], commands)
    expect(human.exitCode).toBe(0)
    expect(human.stdout).toContain('已建好项目：小店（ws/shop）')
    expect(human.stdout).not.toContain('supervisor')
    expect(existsSync(file)).toBe(true)
    const added = await cli(
      ...['role', 'add', 'clerk', '--name', '店员', '--kind', 'human', '--workspace', 'ws/shop'],
    )
    expect(added.code).toBe(0)
    // 中枢没开时与 role add 一样：说明连不上，不写文件。
    await hub?.stop()
    hub = undefined
    const off = await cli(
      'ws',
      'create',
      'later',
      '--name',
      '以后',
      '--description',
      'x',
      '--kind',
      'function',
    )
    expect(off.doc.error.code).toBe('hub_unavailable')
    expect(existsSync(join(raindownPaths(home).workspaces, 'later.yaml'))).toBe(false)
  }, 30_000)
})
